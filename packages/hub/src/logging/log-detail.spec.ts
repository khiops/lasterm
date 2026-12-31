import fs, {
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { Host, ProtocolMessage } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlatformDirs } from "../platform-dirs.fixture.js";
import { deployAgentIfNeeded } from "../session/agent-deployer.js";
import { HubLogger } from "./hub-logger.js";
import {
	type AgentOptions,
	advance,
	type FakeAgent,
	HubHome,
	localDaemon,
	pause,
	type SshHost,
	setClock,
	sshHost,
	type TestHub,
	until,
} from "./log-detail.fixture.js";

/** The level each local agent would be launched with. */
const launchLevels = vi.hoisted((): string[] => []);

// The remote host already has its agent.
vi.mock("../session/agent-deployer.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../session/agent-deployer.js")>()),
	deployAgentIfNeeded: vi.fn().mockResolvedValue({
		deployed: false,
		remoteMatchesHubVersionCache: false,
		remotePath: "lasterm-agent",
		os: null,
		arch: null,
	}),
}));
// The hub wants its agent's executable to exist even when a daemon answers.
vi.mock("../session/agent-launcher.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../session/agent-launcher.js")>();
	return {
		...actual,
		connectOrLaunch: ((socket, config, _path, ...rest) => {
			launchLevels.push(config.logLevel);
			return actual.connectOrLaunch(socket, config, process.execPath, ...rest);
		}) as typeof actual.connectOrLaunch,
	};
});

const ON_AT = "2026-12-23T04:11:20.000Z";
/** 24 hours after `ON_AT`, rounded up to a whole minute. */
const ENDS_AT = "2026-12-24T04:12:00.000Z";
const HOUR = 3_600_000;

const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => {
	for (const method of ["error", "warn", "log"] as const) {
		vi.spyOn(console, method).mockImplementation(() => {});
	}
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function daemon(options?: AgentOptions) {
	const end = await localDaemon(options);
	cleanups.push(() => end.close());
	return end;
}
async function remote(options?: AgentOptions): Promise<SshHost> {
	const end = await sshHost(options);
	cleanups.push(() => end.close());
	return end;
}
function homeWith(config = ""): HubHome {
	const home = new HubHome(config);
	cleanups.push(() => home.close());
	return home;
}
const byHand = (level: string) => `# mine\n[logging]\nlevel = "${level}" # why\nformat = "jsonl"\n`;

/** A hub, a remote host that is connected, and its agent. */
async function connected(
	config = "",
): Promise<{ home: HubHome; hub: TestHub; host: Host; box: SshHost; agent: FakeAgent }> {
	const box = await remote();
	const home = homeWith(config);
	const hub = await home.start();
	const host = await hub.addHost("box", box.port);
	return { home, hub, host, box, agent: await hub.connect(host, box) };
}

/** Nothing that would be sent is still on its way: the agent was reached by a later message. */
async function settle(): Promise<void> {
	await pause(120);
}

/** Make storing any detail state fail until the function returned is called. */
function failStoring(home: HubHome, when = "1"): () => void {
	home.dbs.meta.exec(`
		CREATE TRIGGER spec_no_insert BEFORE INSERT ON log_detail_machines WHEN ${when}
			BEGIN SELECT RAISE(ABORT, 'spec: disk full'); END;
		CREATE TRIGGER spec_no_update BEFORE UPDATE ON log_detail_machines WHEN ${when}
			BEGIN SELECT RAISE(ABORT, 'spec: disk full'); END;
		CREATE TRIGGER spec_no_delete BEFORE DELETE ON log_detail_machines WHEN ${when}
			BEGIN SELECT RAISE(ABORT, 'spec: disk full'); END;`);
	return () =>
		home.dbs.meta.exec(
			"DROP TRIGGER spec_no_insert; DROP TRIGGER spec_no_update; DROP TRIGGER spec_no_delete;",
		);
}

const rows = (home: HubHome) =>
	home.dbs.meta.prepare("SELECT * FROM log_detail_machines ORDER BY machine_id").all();

// ─── Whose line ───────────────────────────────────────────────────────────────

describe("a line belongs to its machine", () => {
	async function three(on: "local" | "box") {
		const local = await daemon();
		const box = await remote();
		const other = await remote();
		const home = homeWith(`[agent]\nsocket_path = '${local.path}'\n`);
		const hub = await home.start();
		const boxHost = await hub.addHost("box", box.port);
		const otherHost = await hub.addHost("other", other.port);
		await hub.turn(on === "local" ? "local" : boxHost.id, true);
		await hub.connect(boxHost, box);
		await hub.connect(otherHost, other);
		const window = await hub.window();
		const ids = {
			box: await window.spawn(boxHost.id),
			other: await window.spawn(otherHost.id),
			local: await window.spawn(home.localHostId),
		};
		return { hub, boxHost, ids, lines: await hub.lines(6) };
	}

	it("a remote host's alone while it alone is on, from started to adopted", async () => {
		// The first host to connect gets its agent now.
		vi.mocked(deployAgentIfNeeded).mockResolvedValueOnce({
			deployed: true,
			remoteMatchesHubVersionCache: true,
			remotePath: "lasterm-agent",
			os: "linux",
			arch: "x64",
		} as never);
		const { boxHost, ids, lines } = await three("box");

		expect(lines.filter(({ hostId }) => hostId !== boxHost.id)).toEqual([]);
		expect(lines.flatMap(({ msg, step }) => (msg === "connection step" ? [step] : []))).toEqual([
			"started",
			"ssh_ready",
			"agent_deployed",
			"agent_started",
			"hello",
			"adopted",
		]);
		const messages = lines
			.filter(({ msg }) => msg.startsWith("message "))
			.map(({ msg, type }) => `${msg.slice(8)} ${type}`);
		expect(messages).toEqual(
			expect.arrayContaining([
				"received HELLO",
				"sent LOG_DETAIL",
				"sent SPAWN",
				"received SPAWN_OK",
			]),
		);
		expect(lines.some(({ channelId }) => channelId === ids.box)).toBe(true);
		expect(JSON.stringify(lines)).not.toContain(ids.local);
		expect(JSON.stringify(lines)).not.toContain(ids.other);
	});

	it("this computer's alone while it alone is on", async () => {
		const { ids, lines } = await three("local");

		expect(lines.filter((line) => "hostId" in line)).toEqual([]);
		expect(lines.flatMap(({ msg, step }) => (msg === "connection step" ? [step] : []))).toEqual([
			"started",
			"hello",
			"adopted",
		]);
		expect(lines.some(({ channelId }) => channelId === ids.local)).toBe(true);
		expect(JSON.stringify(lines)).not.toContain(ids.box);
		expect(JSON.stringify(lines)).not.toContain(ids.other);
	});

	it("a host that refuses the connection: started, then failed with a category and no text", async () => {
		const box = await remote();
		box.refusesSignIn = true;
		const home = homeWith();
		const hub = await home.start();
		const host = await hub.addHost("box", box.port);
		await hub.turn(host.id, true);
		await hub.request("POST", `/api/hosts/${host.id}/connect`);
		const failed = () => home.lines().find(({ step }) => step === "failed");
		await until("the failure", () => failed() !== undefined);

		expect(failed()).toEqual({
			ts: expect.any(String),
			lvl: "warn",
			msg: "connection step",
			hostId: host.id,
			connection: 1,
			step: "failed",
			category: "authentication",
		});
		expect(home.lines().flatMap(({ step }) => (step ? [step] : []))).toEqual(["started", "failed"]);
		expect(home.text()).not.toContain("methods failed");
	});

	it("a host whose way through another is refused: started, then failed", async () => {
		const home = homeWith();
		const hub = await home.start();
		const host = await hub.addHost("box");
		const way = { ssh_proxy_host_id: home.localHostId };
		expect((await hub.request("PUT", `/api/hosts/${host.id}`, way)).statusCode).toBe(200);
		await hub.turn(host.id, true);
		await hub.request("POST", `/api/hosts/${host.id}/connect`);
		const steps = () => home.lines().filter(({ step }) => step !== undefined);
		await until("the failure", () => steps().length === 2);
		expect(steps()).toEqual([
			expect.objectContaining({ hostId: host.id, step: "started" }),
			expect.objectContaining({ hostId: host.id, step: "failed", category: "jump_host" }),
		]);
	});
});

// ─── The end ──────────────────────────────────────────────────────────────────

describe("when it ends (A9)", () => {
	beforeEach(() => setClock(ON_AT));

	it("after 24 hours, rounded up to a whole minute", async () => {
		const hub = await homeWith().start();
		const { machines } = await hub.turn("local", true);
		expect(machines).toEqual([
			{
				id: "local",
				on: true,
				state: "until",
				date: ENDS_AT,
				agentConnected: false,
				logsDir: expect.any(String),
			},
		]);
	});

	it("stays on, with the same end, over a restart", async () => {
		const home = homeWith();
		const first = await home.start();
		await first.turn("local", true);
		await first.stop();
		vi.setSystemTime("2026-12-23T20:00:00.000Z");
		const second = await home.start();
		expect(await second.machine("local")).toMatchObject({ on: true, date: ENDS_AT });
	});

	it("is off at the start after an end that passed with the hub stopped", async () => {
		const home = homeWith();
		const first = await home.start();
		await first.turn("local", true);
		await first.stop();
		vi.setSystemTime("2026-12-24T09:00:00.000Z");
		const second = await home.start();
		// Before anybody asks.
		expect(rows(home)).toEqual([
			{ machine_id: "local", ends_at: null, ended_at: Date.parse(ENDS_AT), excepted: 0 },
		]);
		expect(await second.machine("local")).toMatchObject({
			on: false,
			state: "ended",
			date: ENDS_AT,
		});
	});

	it("while running: the last counts, then nothing, and the agent is told by itself", async () => {
		const { home, hub, host, agent } = await connected();
		const window = await hub.window();
		const channelId = await window.spawn(host.id);
		await hub.turn(host.id, true);
		await until("the wish", () => agent.wishes().length === 2);
		vi.setSystemTime("2026-12-24T04:11:58.000Z");
		agent.output(channelId, "12345");
		await until("the output", () => window.heard.some(({ type }) => type === "OUTPUT"));

		vi.setSystemTime("2026-12-24T04:12:01.000Z");
		agent.output(channelId, "678");
		await until("more", () => window.heard.filter(({ type }) => type === "OUTPUT").length === 2);
		await until("the count", () => home.lines().some(({ type }) => type === "OUTPUT"));

		const output = home.lines().filter(({ type }) => type === "OUTPUT");
		expect(output).toEqual([
			expect.objectContaining({ msg: "messages received", channelId, count: 1, bytes: 5 }),
		]);
		expect(home.lines().at(-1)).toEqual(output[0]);
		await until("off", () => agent.wishes().at(-1)?.level === "off");
		expect(await hub.machine(host.id)).toMatchObject({ on: false, state: "ended", date: ENDS_AT });
		// Stopping writes what is still queued: no other count comes.
		await hub.stop();
		expect(home.lines().filter(({ type }) => type === "OUTPUT")).toEqual(output);
	});

	it("while running and silent: found at the next look, within a minute", async () => {
		const { hub, host, agent } = await connected();
		await hub.turn(host.id, true);
		await until("the wish", () => agent.wishes().length === 2);
		vi.setSystemTime("2026-12-24T04:12:00.000Z");
		await advance(60_000);
		await until("off", () => agent.wishes().at(-1)?.level === "off");
	});

	it("a clock set back 3 days, 20 hours in: 24 hours from then, and kept", async () => {
		const hub = await homeWith().start();
		await hub.turn("local", true);
		vi.setSystemTime("2026-12-24T00:11:20.000Z");
		expect((await hub.machine("local")).date).toBe(ENDS_AT);
		vi.setSystemTime("2026-12-21T04:11:20.000Z");
		expect(await hub.machine("local")).toMatchObject({
			on: true,
			date: "2026-12-22T04:12:00.000Z",
		});
		await advance(60_000);
		expect((await hub.machine("local")).date).toBe("2026-12-22T04:12:00.000Z");
	});

	it("a clock set back after the end: still off, ended then", async () => {
		const hub = await homeWith().start();
		await hub.turn("local", true);
		vi.setSystemTime("2026-12-24T05:11:20.000Z");
		expect((await hub.machine("local")).on).toBe(false);
		vi.setSystemTime("2026-12-24T04:11:20.000Z");
		expect(await hub.machine("local")).toMatchObject({
			on: false,
			state: "ended",
			date: "2026-12-24T04:11:00.000Z",
		});
	});

	it("an end found by a line alone holds after a clock set back", async () => {
		const { home, hub, host, agent } = await connected();
		await hub.turn(host.id, true);
		const window = await hub.window();
		const channelId = await window.spawn(host.id);
		const before = (await hub.lines()).length;
		vi.setSystemTime("2026-12-24T04:12:01.000Z");
		agent.output(channelId, "x");
		await until("the output", () => window.heard.some(({ type }) => type === "OUTPUT"));
		// Kept at once: a hub that dies now does not start again with it on.
		expect(rows(home)).toEqual([
			expect.objectContaining({ ends_at: null, ended_at: Date.parse(ENDS_AT) }),
		]);
		vi.setSystemTime("2026-12-24T03:00:00.000Z");
		expect((await hub.machine(host.id)).on).toBe(false);
		expect((await hub.lines()).length).toBe(before);
	});

	it("turned on again keeps the end it had, alone or with every machine", async () => {
		const hub = await homeWith().start();
		const host = await hub.addHost("box");
		await hub.turn("local", true);
		vi.setSystemTime("2026-12-23T06:30:30.000Z");
		expect((await hub.turn("local", true)).machines[0]?.date).toBe(ENDS_AT);
		expect((await hub.turn(null, true)).machines).toEqual([
			expect.objectContaining({ id: "local", on: true, date: ENDS_AT }),
			expect.objectContaining({ id: host.id, on: true, date: "2026-12-24T06:31:00.000Z" }),
		]);
	});

	it("on everywhere gives every machine one end, whatever the time it takes", async () => {
		const hub = await homeWith().start();
		for (const label of ["a", "b", "c", "d"]) await hub.addHost(label);
		let now = Date.parse(ON_AT);
		vi.spyOn(Date, "now").mockImplementation(() => {
			now += 20_000;
			return now;
		});
		const { machines } = await hub.turn(null, true);
		expect(machines).toHaveLength(5);
		expect(new Set(machines.map(({ date }) => date)).size).toBe(1);
	});

	it("everywhere off turns every machine off", async () => {
		const hub = await homeWith().start();
		await hub.addHost("box");
		await hub.turn(null, true);
		const { machines } = await hub.turn(null, false);
		expect(machines.map(({ on, state, date }) => ({ on, state, date }))).toEqual([
			{ on: false, state: null, date: null },
			{ on: false, state: null, date: null },
		]);
	});

	it("turned off by a switch leaves no date, one of an earlier end included", async () => {
		const hub = await homeWith().start();
		await hub.turn("local", true);
		expect((await hub.turn("local", false)).machines[0]).toMatchObject({ state: null, date: null });
		await hub.turn("local", true);
		vi.setSystemTime("2026-12-24T05:00:00.000Z");
		expect((await hub.machine("local")).state).toBe("ended");
		expect((await hub.turn("local", false)).machines[0]).toMatchObject({ state: null, date: null });
	});
});

// ─── Hosts that go, or change kind ────────────────────────────────────────────

describe("a host that is deleted, converted or duplicated (A9g)", () => {
	const wishesAfter = async (hub: TestHub, agent: FakeAgent, from: number) => {
		await hub.state();
		await settle();
		return agent.wishes().slice(from);
	};

	it("deleted: its state goes, and nothing more is sent to its agent", async () => {
		const { home, hub, host, agent } = await connected();
		await hub.turn(host.id, true);
		await until("the wish", () => agent.wishes().length === 2);
		expect((await hub.request("DELETE", `/api/hosts/${host.id}`)).statusCode).toBe(204);

		expect(rows(home)).toEqual([]);
		await until("its connection closed", () => agent.closed);
		expect((await hub.state()).machines.map(({ id }) => id)).toEqual(["local"]);
		expect(await wishesAfter(hub, agent, 2)).toEqual([]);
	});

	it("a deletion refused for a live terminal, or a change refused, leaves it on", async () => {
		const { home, hub, host, agent } = await connected();
		await hub.turn(host.id, true);
		await until("the wish", () => agent.wishes().length === 2);
		await (await hub.window()).spawn(host.id);
		const before = rows(home);
		expect(before).toHaveLength(1);
		expect((await hub.request("DELETE", `/api/hosts/${host.id}`)).statusCode).toBe(409);
		expect(
			(await hub.request("PUT", `/api/hosts/${host.id}`, { type: "local", label: "" })).statusCode,
		).toBe(400);
		expect((await hub.machine(host.id)).on).toBe(true);
		expect(rows(home)).toEqual(before);
		expect(await wishesAfter(hub, agent, 2)).toEqual([]);
	});

	it("changed into a local one: no state, no request, and no line of what it still carries", async () => {
		const { home, hub, host, agent } = await connected();
		await hub.turn(null, true);
		const window = await hub.window();
		const channelId = await window.spawn(host.id);
		await until("the wish", () => agent.wishes().length === 2);
		const change = await hub.request("PUT", `/api/hosts/${host.id}`, { type: "local" });
		expect(change.statusCode).toBe(200);
		const before = (await hub.lines()).length;

		// One that is listed, and one that is counted until This computer is off.
		agent.send({
			type: "LOG",
			channelId,
			level: "info",
			msg: "still here",
		} as unknown as ProtocolMessage);
		agent.output(channelId, "still here");
		await until("its output", () => window.heard.some(({ type }) => type === "OUTPUT"));
		await hub.turn("local", false);
		expect((await hub.lines()).slice(before)).toEqual([]);
		await settle();
		expect(rows(home).map((row) => (row as { machine_id: string }).machine_id)).toEqual(["local"]);
		expect(agent.wishes()).toHaveLength(2);
		expect(agent.closed).toBe(false);

		const back = await hub.request("PUT", `/api/hosts/${host.id}`, {
			type: "ssh",
			ssh_host: "127.0.0.1",
			ssh_auth: "key",
		});
		expect(back.statusCode).toBe(200);
		expect((await hub.machine(host.id)).on).toBe(false);
	});

	it("given another address: still on, and the agent there is told", async () => {
		const { hub, host } = await connected();
		const { date } = (await hub.turn(host.id, true)).machines[1] ?? {};
		const elsewhere = await remote();
		const moved = await hub.request("PUT", `/api/hosts/${host.id}`, { ssh_port: elsewhere.port });
		expect(moved.statusCode).toBe(200);
		await hub.request("POST", `/api/hosts/${host.id}/disconnect`);
		const agent = await hub.connect(hub.trust(host.id), elsewhere);
		await until("told", () => agent.wishes().length === 1);
		expect(agent.wishes()).toEqual([{ level: "debug", remainingMs: expect.any(Number) }]);
		expect(await hub.machine(host.id)).toMatchObject({ on: true, state: "until", date });
	});

	it("duplicated while on: the duplicate is off", async () => {
		const hub = await homeWith().start();
		const host = await hub.addHost("box");
		await hub.turn(host.id, true);
		const copy = (await hub.request("POST", `/api/hosts/${host.id}/duplicate`)).json().id;
		expect((await hub.machine(copy)).on).toBe(false);
		expect((await hub.machine(host.id)).on).toBe(true);
	});
});

// ─── A state that cannot be stored ────────────────────────────────────────────

describe("a state that cannot be stored (A9h)", () => {
	it("one machine: an error, and nothing changed or sent", async () => {
		const { home, hub, host, agent } = await connected();
		await until("off, at first", () => agent.wishes().length === 1);
		const before = await hub.state();
		failStoring(home);
		const refused = await hub.request("PUT", `/api/logging/machines/${host.id}`, { on: true });
		expect(refused.statusCode).toBe(500);
		expect(refused.json().error.code).toBe("LOGGING_NOT_CHANGED");
		expect(await hub.state()).toEqual(before);
		await settle();
		expect(agent.wishes()).toEqual([{ level: "off" }]);
		expect(home.files()).toEqual([]);
	});

	it("everywhere: none is changed when the second cannot be", async () => {
		const { home, hub, agent } = await connected();
		await until("off, at first", () => agent.wishes().length === 1);
		const second = "(SELECT count(*) FROM log_detail_machines) = 1";
		const heal = failStoring(home, second);
		expect((await hub.request("PUT", "/api/logging", { on: true })).statusCode).toBe(500);
		expect((await hub.state()).machines.map(({ on }) => on)).toEqual([false, false]);
		expect(rows(home)).toEqual([]);
		heal();

		await hub.turn(null, true);
		await until("the wish", () => agent.wishes().length === 2);
		const stored = rows(home);
		failStoring(home, "(SELECT count(*) FROM log_detail_machines WHERE ends_at IS NULL) = 1");
		expect((await hub.request("PUT", "/api/logging", { on: false })).statusCode).toBe(500);
		expect((await hub.state()).machines.map(({ on }) => on)).toEqual([true, true]);
		expect(rows(home)).toEqual(stored);
		await settle();
		expect(agent.wishes()).toHaveLength(2);
	});

	it("an end: off all the same, and stored once it can be", async () => {
		setClock(ON_AT);
		const { home, hub, host, agent } = await connected();
		const window = await hub.window();
		const channelId = await window.spawn(host.id);
		await hub.turn(host.id, true);
		await until("the wish", () => agent.wishes().length === 2);
		const before = (await hub.lines()).length;
		const heal = failStoring(home);
		vi.setSystemTime("2026-12-24T05:00:00.000Z");
		agent.output(channelId, "after its end");
		await until("the output", () => window.heard.some(({ type }) => type === "OUTPUT"));
		await until("off", () => agent.wishes().at(-1)?.level === "off");
		expect(await hub.lines()).toHaveLength(before);
		expect(await hub.machine(host.id)).toMatchObject({ on: false, state: "ended", date: ENDS_AT });
		expect(rows(home)).toEqual([expect.objectContaining({ ends_at: Date.parse(ENDS_AT) })]);
		heal();
		await advance(60_000);
		expect(rows(home)).toEqual([
			{ machine_id: host.id, ends_at: null, ended_at: Date.parse(ENDS_AT), excepted: 0 },
		]);
	});

	it("turned on again before its end is stored: it stays on", async () => {
		setClock(ON_AT);
		const home = homeWith();
		const hub = await home.start();
		await hub.turn("local", true);
		const heal = failStoring(home);
		vi.setSystemTime("2026-12-24T05:00:00.000Z");
		expect((await hub.machine("local")).on).toBe(false);
		// Only what the switch itself stores works again: no look comes in between.
		heal();
		await hub.turn("local", true);
		await advance(60_000);
		expect(await hub.machine("local")).toMatchObject({
			on: true,
			date: "2026-12-25T05:00:00.000Z",
		});
		expect(rows(home)).toEqual([
			expect.objectContaining({ ends_at: Date.parse("2026-12-25T05:00:00.000Z") }),
		]);
	});
});

// ─── By hand ──────────────────────────────────────────────────────────────────

describe("config.toml asks for detail (A11)", () => {
	const quiet = `# mine\n[logging]\nlevel = "info" # why\nformat = "jsonl"\n`;

	it("every machine is on without end, a duplicated host too, and its agent is asked again every minute", async () => {
		setClock(ON_AT);
		const { home, hub, host, agent } = await connected(byHand("trace"));
		await until("the wish", () => agent.wishes().length === 1);
		expect(agent.wishes()).toEqual([{ level: "trace", remainingMs: 86_400_000 }]);
		await advance(60_000);
		await until("again", () => agent.wishes().length >= 2);
		const asked = agent.wishes().length;
		await advance(60_000);
		await until("and again", () => agent.wishes().length > asked);
		expect(agent.wishes().at(-1)).toEqual({ level: "trace", remainingMs: 86_400_000 });

		const early = (await hub.request("POST", `/api/hosts/${host.id}/duplicate`)).json().id;
		expect(await hub.machine(early)).toMatchObject({
			on: true,
			state: "not_connected",
			date: null,
		});

		await hub.turn(host.id, false);
		const window = await hub.window();
		const ofIt = () => home.lines().filter(({ hostId }) => hostId === host.id);
		await until("off", () => agent.wishes().at(-1)?.level === "off");
		await until("its lines", () => ofIt().length > 0);
		const unrecorded = await window.spawn(host.id);
		agent.output(unrecorded, "not recorded");
		await until("the output", () => window.heard.some(({ type }) => type === "OUTPUT"));
		const copy = (await hub.request("POST", `/api/hosts/${host.id}/duplicate`)).json().id;
		const { byHand: level, machines } = await hub.state();
		expect(level).toBe("trace");
		expect(machines.map(({ id, on, state, date }) => ({ id, on, state, date }))).toEqual(
			expect.arrayContaining([
				{ id: "local", on: true, state: "no_end", date: null },
				{ id: host.id, on: false, state: "exception", date: null },
				{ id: copy, on: true, state: "not_connected", date: null },
			]),
		);
		// Stopping writes what is still queued, within the hub's own bound.
		await hub.stop();
		expect(home.lines().filter(({ channelId }) => channelId === unrecorded)).toEqual([]);
	});

	it("one turned off is an exception, kept over a restart, and config.toml keeps its bytes", async () => {
		const home = homeWith(byHand("trace"));
		const first = await home.start();
		await first.turn("local", false);
		expect(home.config()).toBe(byHand("trace"));
		await first.stop();
		const second = await home.start();
		expect(await second.machine("local")).toMatchObject({ on: false, state: "exception" });
		expect((await second.turn("local", true)).machines[0]).toMatchObject({
			on: true,
			state: "no_end",
			date: null,
		});
		await second.stop();
		const third = await home.start();
		expect(await third.machine("local")).toMatchObject({ on: true, state: "no_end" });
	});

	it.each([
		["with machines on", false],
		["with every machine an exception", true],
	])("everywhere off, %s: the file says info and all are off", async (_what, exceptions) => {
		setClock(ON_AT);
		const home = homeWith();
		const before = await home.start();
		await before.addHost("box");
		await before.turn(null, true);
		await before.stop();
		vi.setSystemTime("2026-12-24T09:00:00.000Z");
		const ended = await home.start();
		expect((await ended.state()).machines.map(({ state }) => state)).toEqual(["ended", "ended"]);
		await ended.stop();
		writeFileSync(home.configFile, byHand("trace"));
		const hub = await home.start();
		if (exceptions) {
			for (const { id } of (await hub.state()).machines) await hub.turn(id, false);
		}
		expect(await hub.turn(null, false)).toEqual({
			byHand: null,
			machines: [
				expect.objectContaining({ on: false, state: null, date: null }),
				expect.objectContaining({ on: false, state: null, date: null }),
			],
		});
		expect(home.config()).toBe(quiet);
		await hub.stop();

		writeFileSync(home.configFile, byHand("trace"));
		const again = await home.start();
		expect((await again.state()).machines.map(({ on }) => on)).toEqual([true, true]);
	});

	it("a file with Windows line ends keeps them", async () => {
		const windows = (text: string) => text.replaceAll("\n", "\r\n");
		const home = homeWith(windows(byHand("trace")));
		const hub = await home.start();
		expect((await hub.state()).byHand).toBe("trace");
		expect((await hub.turn(null, false)).byHand).toBe(null);
		expect(home.config()).toBe(windows(quiet));
	});

	it.each([
		["LF", "\n"],
		["CRLF", "\r\n"],
	])("a file with %s whose last line has no end keeps it so", async (_what, end) => {
		const text = (level: string) =>
			["# mine", "[logging]", `level = "${level}"`, 'format = "jsonl"'].join(end);
		const home = homeWith(text("trace"));
		const hub = await home.start();
		expect((await hub.turn(null, false)).byHand).toBe(null);
		expect(home.config()).toBe(text("info"));
	});

	it("a file with both kinds of line ends keeps each", async () => {
		const mixed = (level: string) =>
			`# mine\r\n[ui]\nkey_hints = false\r\n\n[logging]\nlevel = "${level}"\r\n# last\nformat = "jsonl"\r\n`;
		const home = homeWith(mixed("trace"));
		const hub = await home.start();
		expect((await hub.turn(null, false)).byHand).toBe(null);
		expect(home.config()).toBe(mixed("info"));
	});

	it("keeps each machine's own end and exception under it", async () => {
		setClock(ON_AT);
		const home = homeWith();
		const restart = async (config: string): Promise<TestHub> => {
			writeFileSync(home.configFile, config);
			return home.start();
		};
		let hub = await home.start();
		const m = (await hub.addHost("m")).id;
		const n = (await hub.addHost("n")).id;
		const p = (await hub.addHost("p")).id;
		await hub.stop();
		hub = await restart(byHand("trace"));
		await hub.turn(p, false);
		await hub.stop();
		hub = await restart(quiet);
		await hub.turn(m, true);
		await hub.turn(n, true);
		await hub.stop();
		vi.setSystemTime("2026-12-23T08:00:00.000Z");

		hub = await restart(byHand("trace"));
		expect(await hub.machine(m)).toMatchObject({ on: true, date: null });
		expect(await hub.machine(n)).toMatchObject({ on: true, date: null });
		expect((await hub.machine(p)).on).toBe(false);
		await hub.turn(n, false);
		await hub.stop();

		hub = await restart(quiet);
		expect(await hub.machine(m)).toMatchObject({ on: true, date: ENDS_AT });
		expect(await hub.machine(n)).toMatchObject({ on: false, state: null });
		expect(await hub.machine(p)).toMatchObject({ on: false, state: null });
		await hub.stop();

		hub = await restart(byHand("trace"));
		expect(await hub.machine(p)).toMatchObject({ on: false, state: "exception" });
		vi.setSystemTime("2026-12-24T09:00:00.000Z");
		await advance(60_000);
		expect((await hub.machine(m)).on).toBe(true);
		await hub.stop();

		hub = await restart(quiet);
		expect(await hub.machine(m)).toMatchObject({ on: false, state: "ended", date: ENDS_AT });
	});

	describe("a file that cannot be used: an error, and nothing changed (A11e)", () => {
		async function refused(home: HubHome, spoil: () => void): Promise<string> {
			const hub = await home.start();
			await hub.addHost("box");
			const before = await hub.state();
			expect(before.byHand).toBe("trace");
			spoil();
			const answer = await hub.request("PUT", "/api/logging", { on: false });
			expect(answer.statusCode).toBe(500);
			expect(await hub.state()).toEqual(before);
			expect(rows(home)).toEqual([]);
			return answer.json().error.message;
		}

		it("not writable", async () => {
			const home = homeWith(byHand("trace"));
			// The writer goes through this name; a folder there refuses it.
			await refused(home, () => mkdirSync(`${home.configFile}.tmp`));
			expect(home.config()).toBe(byHand("trace"));
		});

		it("not readable", async () => {
			const home = homeWith(byHand("trace"));
			await refused(home, () => {
				rmSync(home.configFile);
				mkdirSync(home.configFile);
			});
			expect(statSync(home.configFile).isDirectory()).toBe(true);
		});

		it("invalid TOML, saying where and never what", async () => {
			const home = homeWith(byHand("trace"));
			const broken = `${byHand("trace")}[terminal.env]\nTOKEN = secret-4242\n`;
			const message = await refused(home, () => writeFileSync(home.configFile, broken));
			expect(message).toContain("line 6");
			expect(message).not.toContain("secret-4242");
			expect(home.config()).toBe(broken);
		});
	});

	describe("on the dev channel, from the release's file", () => {
		/** The release's configuration folder, read under the dev one. */
		function release(home: HubHome, text: string): string {
			vi.stubEnv("LASTERM_CHANNEL", "dev");
			const root = join(home.dir, "release");
			const restore = usePlatformDirs({ config: root, state: join(home.dir, "local") });
			cleanups.push(() => {
				restore();
				vi.unstubAllEnvs();
			});
			const file = join(root, "lasterm", "config.toml");
			mkdirSync(join(root, "lasterm"), { recursive: true });
			writeFileSync(file, text);
			return file;
		}

		it("info goes to the dev file, and the release's stays as it is", async () => {
			const home = homeWith("");
			const file = release(home, byHand("trace"));
			const hub = await home.start();
			expect((await hub.state()).byHand).toBe("trace");
			expect((await hub.turn(null, false)).byHand).toBe(null);
			expect(home.config()).toBe('[logging]\nlevel = "info"\n');
			expect(readFileSync(file, "utf8")).toBe(byHand("trace"));
		});

		it.each([
			["the release's", "", byHand("trace")],
			["the dev one", byHand("trace"), ""],
		])("reads %s with Windows line ends", async (_what, own, inherited) => {
			const windows = (text: string) => text.replaceAll("\n", "\r\n");
			const home = homeWith(windows(own));
			release(home, windows(inherited));
			const hub = await home.start();
			expect((await hub.state()).byHand).toBe("trace");
		});

		it("an error when the release's can no longer be read", async () => {
			const home = homeWith("");
			const file = release(home, byHand("trace"));
			const hub = await home.start();
			const before = await hub.state();
			rmSync(file);
			mkdirSync(file);
			expect((await hub.request("PUT", "/api/logging", { on: false })).statusCode).toBe(500);
			expect(await hub.state()).toEqual(before);
			expect(statSync(file).isDirectory()).toBe(true);
			expect(home.config()).toBe("");
		});

		it("a level saved as warn between a first reading and the edit is kept", async () => {
			const home = homeWith(byHand("trace"));
			release(home, "");
			const hub = await home.start();
			let readings = 0;
			beforeReading(
				home.configFile,
				() => ++readings === 2,
				() => writeFileSync(home.configFile, byHand("warn")),
			);
			const { byHand: level, machines } = await hub.turn(null, false);
			expect(level).toBe(null);
			expect(machines.map(({ on }) => on)).toEqual([false]);
			// It was saved in between, and not before the first reading.
			expect(readings).toBeGreaterThanOrEqual(2);
			expect(home.config()).toBe(byHand("warn"));
		});

		it.each([
			["invalid", (file: string) => writeFileSync(file, "= broken"), "TOML syntax error"],
			[
				"not readable",
				(file: string) => {
					rmSync(file);
					mkdirSync(file);
				},
				"",
			],
		])(
			"an error when the release's becomes %s once the dev file was written",
			async (_what, spoil, why) => {
				const home = homeWith("");
				const file = release(home, byHand("trace"));
				const hub = await home.start();
				const before = await hub.state();
				beforeReading(
					file,
					() => home.config() !== "",
					() => spoil(file),
				);
				const answer = await hub.request("PUT", "/api/logging", { on: false });
				expect(answer.statusCode).toBe(500);
				expect(answer.json().error.message).toContain(`${file} is unavailable: ${why}`);
				expect(await hub.state()).toEqual(before);
				rmSync(file, { recursive: true });
				writeFileSync(file, byHand("trace"));
				expect((await hub.turn(null, false)).byHand).toBe(null);
				expect(home.config()).toBe('[logging]\nlevel = "info"\n');
				expect(readFileSync(file, "utf8")).toBe(byHand("trace"));
			},
		);
	});

	it.each(["warn", "loud"])(
		"a level edited to %s meanwhile is kept, and all are off",
		async (level) => {
			const home = homeWith();
			const before = await home.start();
			await before.turn("local", true);
			await before.stop();
			writeFileSync(home.configFile, byHand("trace"));
			const hub = await home.start();
			writeFileSync(home.configFile, byHand(level));
			const saved = new Date("2026-01-01T00:00:00.000Z");
			fs.utimesSync(home.configFile, saved, saved);
			expect((await hub.turn(null, false)).byHand).toBe(null);
			expect(home.config()).toBe(byHand(level));
			// Not written again, even alike; and no end is left of before.
			expect(statSync(home.configFile).mtimeMs).toBe(saved.getTime());
			expect(rows(home)).toEqual([]);
		},
	);

	/** Do something right before the hub reads this file, the first time `when` says so. */
	function beforeReading(file: string, when: () => boolean, act: () => void): void {
		const read = fs.readFileSync;
		let armed = true;
		fs.readFileSync = ((...args: Parameters<typeof read>) => {
			if (armed && args[0] === file) {
				armed = false;
				if (when()) act();
				else armed = true;
			}
			return read(...args);
		}) as typeof read;
		syncBuiltinESMExports();
		cleanups.push(() => {
			fs.readFileSync = read;
			syncBuiltinESMExports();
		});
	}

	it.each([
		["invalid", (file: string) => writeFileSync(file, "= broken")],
		[
			"not readable",
			(file: string) => {
				rmSync(file);
				mkdirSync(file);
			},
		],
	])(
		"the file %s once it was written: an error, and asking again completes it",
		async (_what, spoil) => {
			const home = homeWith(byHand("trace"));
			const hub = await home.start();
			const before = await hub.state();
			beforeReading(
				home.configFile,
				() => home.config() === quiet,
				() => spoil(home.configFile),
			);
			expect((await hub.request("PUT", "/api/logging", { on: false })).statusCode).toBe(500);
			expect(await hub.state()).toEqual(before);
			rmSync(home.configFile, { recursive: true });
			writeFileSync(home.configFile, quiet);
			expect((await hub.turn(null, false)).machines[0]?.on).toBe(false);
			expect(home.config()).toBe(quiet);
		},
	);

	it("the state not stored after the file was written: an error, and asking again completes it", async () => {
		const home = homeWith(byHand("trace"));
		const hub = await home.start();
		await hub.turn("local", false);
		await hub.turn("local", true);
		const heal = failStoring(home);
		expect((await hub.request("PUT", "/api/logging", { on: false })).statusCode).toBe(500);
		expect(home.config()).toBe(quiet);
		expect((await hub.state()).byHand).toBe("trace");
		expect((await hub.machine("local")).on).toBe(true);

		writeFileSync(home.configFile, `${quiet}# edited since\n`);
		heal();
		expect((await hub.turn(null, false)).machines[0]?.on).toBe(false);
		expect(home.config()).toBe(`${quiet}# edited since\n`);
	});

	it("a file that asks for it again once it was written: an error, then the file says info", async () => {
		const home = homeWith(byHand("trace"));
		const hub = await home.start();
		const before = await hub.state();
		beforeReading(
			home.configFile,
			() => home.config() === quiet,
			() => writeFileSync(home.configFile, byHand("trace")),
		);
		expect((await hub.request("PUT", "/api/logging", { on: false })).statusCode).toBe(500);
		expect(await hub.state()).toEqual(before);
		expect(home.config()).toBe(byHand("trace"));
		expect((await hub.turn(null, false)).byHand).toBe(null);
		expect(home.config()).toBe(quiet);
	});

	it("gone after the file was written: the next start follows the file", async () => {
		const home = homeWith(byHand("trace"));
		const hub = await home.start();
		await hub.turn("local", false);
		const heal = failStoring(home);
		await hub.request("PUT", "/api/logging", { on: false });
		// As one that was killed, it closes nothing before the next one starts.
		heal();
		const next = await home.start();
		expect(await next.state()).toMatchObject({ byHand: null, machines: [{ on: false }] });
	});
});

// ─── The agents ───────────────────────────────────────────────────────────────

describe("the folder of the hub's own logs", () => {
	it("is where they really are, before anything was logged there and after (D7)", async () => {
		const home = homeWith();
		const real = join(home.dir, "package");
		mkdirSync(real);
		// As Windows shows a Store app its own folders: under another path than the real one.
		symlinkSync(real, join(home.dir, "usual"), "junction");
		const usual = join(home.dir, "usual", "logs");
		const expected = join(realpathSync.native(real), "logs");
		const hub = await home.start({ logsDir: usual });
		// As with `output = "stderr"`, when no file was ever written there.
		rmSync(usual, { recursive: true, force: true });
		expect((await hub.machine("local")).logsDir).toBe(expected);
		mkdirSync(join(real, "logs"), { recursive: true });
		expect((await hub.machine("local")).logsDir).toBe(expected);
	});
});

describe("what a connected agent changes in the answer", () => {
	it("gives the folder of the agent connected now, as text", async () => {
		const box = await remote({ logsDir: "/var/<b>logs</b>" });
		const hub = await homeWith().start();
		const host = await hub.addHost("box", box.port);
		expect((await hub.machine(host.id)).logsDir).toBe(null);
		await hub.connect(host, box);
		expect((await hub.machine(host.id)).logsDir).toBe("/var/<b>logs</b>");
		box.options = { logsDir: "bad\nfolder" };
		box.drop();
		await until("another agent", () => box.agents.length === 2);
		await until("adopted", async () => (await hub.machine(host.id)).agentConnected);
		expect((await hub.machine(host.id)).logsDir).toBe(null);
	});

	it("an older agent is sent nothing, and the answer says so", async () => {
		const box = await remote({ capabilities: ["multiplex", "resize", "snapshot"] });
		const hub = await homeWith().start();
		const host = await hub.addHost("box", box.port);
		const agent = await hub.connect(host, box);
		await hub.turn(host.id, true);
		await settle();
		expect(agent.wishes()).toEqual([]);
		expect(await hub.machine(host.id)).toMatchObject({ on: true, state: "older_agent" });
		await expect((await hub.window()).spawn(host.id)).resolves.toEqual(expect.any(String));
	});

	it("tells every window of a switch, an end, and a host that connects or leaves", async () => {
		const box = await remote();
		const hub = await homeWith().start();
		const host = await hub.addHost("box", box.port);
		const windows = [await hub.window(), await hub.window()];
		/** How many times each window was told. */
		const told = () =>
			windows.map(
				({ heard }) =>
					heard.filter((m) => m.type === "CONFIG_CHANGED" && m.scope === "logging").length,
			);
		const more = async (what: string, act: () => unknown) => {
			await settle();
			const before = told();
			await act();
			await until(what, () => told().every((times, i) => times > (before[i] as number)));
		};
		await more("a switch", () => hub.turn(host.id, true));
		await more("a host that connects", () => hub.connect(host, box));
		await more("a host that leaves", () => box.drop());
		const other = await hub.addHost("other");
		const gone = await hub.addHost("gone");
		await more("a host added", () => hub.addHost("new"));
		await more("a host duplicated", () => hub.request("POST", `/api/hosts/${other.id}/duplicate`));
		await more("a host changed into a local one", () =>
			hub.request("PUT", `/api/hosts/${other.id}`, { type: "local" }),
		);
		await more("a host deleted", () => hub.request("DELETE", `/api/hosts/${gone.id}`));
		await more("an end", async () => {
			setClock(new Date(Date.now() + 25 * HOUR).toISOString());
			await hub.state();
		});
	});
});

describe("the level agents are launched with (A11f)", () => {
	it.each([
		["trace", "info"],
		["debug", "info"],
		["warn", "warn"],
		["error", "error"],
	])("with the hub at %s: %s", async (level, launched) => {
		vi.mocked(deployAgentIfNeeded).mockResolvedValueOnce({
			deployed: true,
			remoteMatchesHubVersionCache: true,
			remotePath: "lasterm-agent",
			os: "linux",
			arch: "x64",
		} as never);
		const local = await daemon();
		const box = await remote();
		const hub = await homeWith(
			`[logging]\nlevel = "${level}"\n[agent]\nsocket_path = '${local.path}'\n`,
		).start();
		await hub.connect(await hub.addHost("box", box.port), box);
		expect(box.commands.filter((command) => command.includes("--stdio"))).toEqual([
			expect.stringMatching(new RegExp(`--stdio --log-level '?${launched}'?( |$)`)),
		]);
		launchLevels.length = 0;
		const { machines } = await hub.state();
		expect(machines[0]?.id).toBe("local");
		await (await hub.window()).spawn(hub.localHostId);
		expect(launchLevels).toEqual([launched]);
	});

	it("an agent already there is given no level", async () => {
		const { box } = await connected(byHand("trace"));
		const commands = box.commands.filter((command) => command.includes("--stdio"));
		expect(commands).toHaveLength(1);
		expect(commands[0]).not.toContain("--log-level");
	});
});

describe("the usual log at warn or error (A11k)", () => {
	it.each(["warn", "error"] as const)(
		"%s: DEBUG lines in the detail, none in hub.jsonl",
		async (level) => {
			const box = await remote();
			const home = homeWith(`[logging]\nlevel = "${level}"\n`);
			const hubLogger = new HubLogger(home.logsDir, {
				level,
				format: "jsonl",
				output: "file",
				maxAgeDays: 30,
				maxSizeMb: 50,
			});
			const hub = await home.start({ hubLogger });
			const host = await hub.addHost("box", box.port);
			await hub.turn(host.id, true);
			await hub.connect(host, box);
			expect((await hub.lines(4)).filter(({ lvl }) => lvl === "debug").length).toBeGreaterThan(3);
			hubLogger.log("error", "witness");
			const usual = readFileSync(join(home.logsDir, "hub.jsonl"), "utf8").trim().split("\n");
			expect(usual.map((line) => JSON.parse(line).lvl)).not.toContain("debug");
		},
	);

	it("lines that cannot be written are said once on the hub's own output, at error", async () => {
		const home = homeWith(`[logging]\nlevel = "error"\n`);
		// A file where the folder should be.
		writeFileSync(home.logsDir, "");
		const hub = await home.start();
		await hub.turn("local", true);
		const said = () =>
			vi
				.mocked(console.error)
				.mock.calls.filter(([text]) => String(text).includes("are being lost"));
		await until("it is said", () => said().length > 0);
		await hub.addHost("box");
		await hub.turn(null, true);
		await settle();
		expect(said()).toHaveLength(1);
	});
});

// ─── The API ──────────────────────────────────────────────────────────────────

describe("refuses", () => {
	const ROUTES = [
		["GET", "/api/logging"],
		["PUT", "/api/logging"],
		["PUT", "/api/logging/machines/local"],
	] as const;

	it("every route without a token", async () => {
		const home = homeWith();
		const hub = await home.start();
		for (const [method, url] of ROUTES) {
			const answer = await hub.server.inject({ method, url, payload: { on: true } });
			expect(answer.statusCode).toBe(401);
		}
		expect(rows(home)).toEqual([]);
		expect((await hub.machine("local")).on).toBe(false);
	});

	it.each([
		["a text", '{"on":"false"}'],
		["an extra field", '{"on":true,"x":1}'],
		["an empty object", "{}"],
		["null", "null"],
		["an empty body", ""],
		["no JSON", "{on"],
		["no body", undefined],
	])("%s on both PUT routes", async (_what, payload) => {
		const home = homeWith();
		const hub = await home.start();
		const box = await hub.addHost("box");
		await hub.turn("local", true);
		const before = await hub.state();
		const stored = rows(home);
		for (const url of ["/api/logging", `/api/logging/machines/${box.id}`]) {
			const answer = await hub.server.inject({
				method: "PUT",
				url,
				headers: {
					authorization: `Bearer ${"a".repeat(64)}`,
					...(payload !== undefined && { "content-type": "application/json" }),
				},
				...(payload !== undefined && { payload }),
			});
			expect(answer.statusCode).toBe(400);
			expect(answer.json().error.code).toBe("VALIDATION_ERROR");
		}
		expect(await hub.state()).toEqual(before);
		expect(rows(home)).toEqual(stored);
	});

	it("an unknown machine, and the id of a local host's entry", async () => {
		const home = homeWith();
		const hub = await home.start();
		for (const id of ["01K832F5000000000000000001", home.localHostId, "LOCAL"]) {
			const answer = await hub.request("PUT", `/api/logging/machines/${id}`, { on: true });
			expect(answer.statusCode).toBe(404);
			expect(answer.json().error.code).toBe("NOT_FOUND");
		}
		expect((await hub.state()).machines.map(({ on }) => on)).toEqual([false]);
		expect(rows(home)).toEqual([]);
	});
});
