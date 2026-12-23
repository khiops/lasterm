import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Host, LogConfig, ProtocolMessage } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import type { ServerChannel } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToken, revokeToken } from "../auth.js";
import { HUB_VERSION } from "../build-version.js";
import {
	connected,
	contentUrl,
	download,
	exportOf,
	hexLines,
	LogHost,
	type LogHostOptions,
	readZip,
	ticketUrl,
} from "../log-download/log-host.fixture.js";
import { ZIP_LIMITS } from "../log-download/zip-stream.js";
import { HubLogger } from "../logging/hub-logger.js";
import {
	advance,
	HubHome,
	pause,
	setClock,
	type TestHub,
	TOKEN,
	until,
	type Window,
} from "../logging/log-detail.fixture.js";
import { usePlatformDirs } from "../platform-dirs.fixture.js";
import { SshAgent } from "../session/ssh-agent.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { registerLogRoutes } from "./logs.js";
import { parsePagination } from "./pagination.js";

/** Where the hub deployed the agent, as its deployer answers. */
const deployed = vi.hoisted(() => ({ path: "" }));
vi.mock("../session/agent-deployer.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../session/agent-deployer.js")>()),
	deployAgentIfNeeded: vi.fn(async () => ({
		deployed: false,
		remoteMatchesHubVersionCache: true,
		remotePath: deployed.path,
		os: process.platform === "win32" ? "windows" : "linux",
		arch: "x64",
	})),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

function writeChannelLog(logsDir: string, channelId: string, lines: object[]): void {
	const dir = path.join(logsDir, "channels");
	fs.mkdirSync(dir, { recursive: true });
	const content = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
	fs.writeFileSync(path.join(dir, `${channelId}.jsonl`), content);
}

function writeHubLog(logsDir: string, lines: object[]): void {
	fs.mkdirSync(logsDir, { recursive: true });
	const content = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
	fs.writeFileSync(path.join(logsDir, "hub.jsonl"), content);
}

/**
 * The body a log route answers under 400 for `query`, as the shared parser
 * words it. Its rules are unit-tested in pagination.spec.ts; each log route
 * keeps one test proving it consults them.
 */
function refusalFor(query: { limit?: string; offset?: string }): unknown {
	const page = parsePagination(query);
	if (page.ok) throw new Error(`parsePagination accepts ${JSON.stringify(query)}`);
	return { error: page.error };
}

function makeLogConfig(overrides: Partial<LogConfig> = {}): LogConfig {
	return {
		level: "info",
		format: "jsonl",
		output: "file",
		maxAgeDays: 30,
		maxSizeMb: 50,
		...overrides,
	};
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

// A valid 26-char alphanumeric channel ID (ULID-shaped)
const CHANNEL_ID = "01JQKZ2ABCDEFGHJKMNPQRSTUV";

const CHANNEL_ENTRIES = [
	{ t: 0, src: "hub", lvl: "info", msg: "channel opened" },
	{ t: 100, src: "agent", lvl: "debug", msg: "pty created" },
	{ t: 200, src: "hub", lvl: "warn", msg: "backpressure detected" },
	{ t: 300, src: "hub", lvl: "error", msg: "write failed" },
];

const HUB_ENTRIES = [
	{ ts: "2026-03-21T10:00:00.000Z", lvl: "info", msg: "hub started" },
	{ ts: "2026-03-21T10:01:00.000Z", lvl: "debug", msg: "session created" },
	{ ts: "2026-03-21T10:02:00.000Z", lvl: "warn", msg: "reconnect attempt" },
	{ ts: "2026-03-21T10:03:00.000Z", lvl: "error", msg: "agent disconnected" },
];

// ─── Test setup ───────────────────────────────────────────────────────────────

let tmpDir: string;
let logsDir: string;
let app: FastifyInstance;

beforeEach(async () => {
	tmpDir = makeTempDir("lasterm-logs-test-");
	logsDir = path.join(tmpDir, "logs");
	app = Fastify({ logger: false });
	await registerLogRoutes(app, logsDir);
	await app.ready();
});

afterEach(async () => {
	await app.close();
	await removeTempDir(tmpDir);
});

// ─── GET /api/logs/channels/:channelId ────────────────────────────────────────

describe("GET /api/logs/channels/:channelId", () => {
	it("returns empty entries when file does not exist", async () => {
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.entries).toEqual([]);
		expect(body.total).toBe(0);
	});

	it("parses JSONL and returns all entries", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.total).toBe(4);
		expect(body.entries).toHaveLength(4);
	});

	it("skips malformed JSONL lines", async () => {
		const dir = path.join(logsDir, "channels");
		fs.mkdirSync(dir, { recursive: true });
		const content = [
			JSON.stringify({ t: 0, src: "hub", lvl: "info", msg: "ok" }),
			"NOT VALID JSON{{{{",
			"",
			JSON.stringify({ t: 1, src: "hub", lvl: "info", msg: "also ok" }),
		].join("\n");
		fs.writeFileSync(path.join(dir, `${CHANNEL_ID}.jsonl`), content);

		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.total).toBe(2);
		expect(body.entries).toHaveLength(2);
	});

	it("filters by level — warn returns warn and error only", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}?level=warn`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ lvl: string }>; total: number }>();
		expect(body.total).toBe(2);
		expect(body.entries.map((e) => e.lvl)).toEqual(["warn", "error"]);
	});

	it("filters by level — error returns error only", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}?level=error`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ lvl: string }>; total: number }>();
		expect(body.total).toBe(1);
		expect(body.entries[0]?.lvl).toBe("error");
	});

	it("filters by search (case-insensitive)", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}?search=BACKPRESSURE`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ msg: string }>; total: number }>();
		expect(body.total).toBe(1);
		expect(body.entries[0]?.msg).toBe("backpressure detected");
	});

	it("filters by from_t / to_t (ms offset range)", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}?from_t=100&to_t=200`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ t: number }>; total: number }>();
		expect(body.total).toBe(2);
		expect(body.entries.map((e) => e.t)).toEqual([100, 200]);
	});

	it("applies limit and offset for pagination", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}?limit=2&offset=1`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ t: number }>; total: number }>();
		expect(body.total).toBe(4); // total before pagination
		expect(body.entries).toHaveLength(2);
		expect(body.entries[0]?.t).toBe(100); // second entry (offset=1)
		expect(body.entries[1]?.t).toBe(200);
	});

	it("blocks path traversal via channelId (returns 400)", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/api/logs/channels/../../../etc/passwd",
		});
		// Fastify may return 400 (param validation) or 404 (route not matched)
		// — either is safe. We just assert it's not 200.
		expect(res.statusCode).not.toBe(200);
	});

	it("blocks short channelId (returns 400)", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/api/logs/channels/short",
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("INVALID_CHANNEL_ID");
	});

	it("answers a query parsePagination refuses with 400 and its error", async () => {
		writeChannelLog(logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const url = `/api/logs/channels/${CHANNEL_ID}`;

		const refused = await app.inject({ method: "GET", url: `${url}?limit=9999` });
		expect(refused.statusCode).toBe(400);
		expect(refused.json()).toEqual(refusalFor({ limit: "9999" }));

		const accepted = await app.inject({ method: "GET", url: `${url}?limit=1000&offset=1` });
		expect(accepted.statusCode).toBe(200);
		expect(accepted.json<{ entries: unknown[] }>().entries).toHaveLength(3);
	});
});

// ─── GET /api/logs/hub ────────────────────────────────────────────────────────

describe("GET /api/logs/hub", () => {
	it("returns empty entries when file does not exist", async () => {
		const res = await app.inject({ method: "GET", url: "/api/logs/hub" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.entries).toEqual([]);
		expect(body.total).toBe(0);
	});

	it("parses hub JSONL and returns all entries", async () => {
		writeHubLog(logsDir, HUB_ENTRIES);
		const res = await app.inject({ method: "GET", url: "/api/logs/hub" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.total).toBe(4);
		expect(body.entries).toHaveLength(4);
	});

	it("returns hub entries written with text format because the file remains JSONL", async () => {
		const logger = new HubLogger(logsDir, makeLogConfig({ format: "text", output: "file" }));
		logger.log("info", "hub started", { port: 4100 });
		logger.log("warn", "agent reconnect failed", { host: "prod-web" });

		const rawLines = fs.readFileSync(path.join(logsDir, "hub.jsonl"), "utf8").trim().split("\n");
		expect(rawLines).toHaveLength(2);
		expect(rawLines.map((line) => JSON.parse(line) as Record<string, unknown>)).toMatchObject([
			{ lvl: "info", msg: "hub started", port: 4100 },
			{ lvl: "warn", msg: "agent reconnect failed", host: "prod-web" },
		]);

		const res = await app.inject({ method: "GET", url: "/api/logs/hub" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ lvl: string; msg: string }>; total: number }>();
		expect(body.total).toBe(2);
		expect(body.entries.map((entry) => entry.msg)).toEqual([
			"hub started",
			"agent reconnect failed",
		]);
	});

	it("skips malformed JSONL lines", async () => {
		fs.mkdirSync(logsDir, { recursive: true });
		const content = [
			JSON.stringify({ ts: "2026-03-21T10:00:00.000Z", lvl: "info", msg: "good" }),
			"INVALID_JSON",
			JSON.stringify({ ts: "2026-03-21T10:01:00.000Z", lvl: "info", msg: "also good" }),
		].join("\n");
		fs.writeFileSync(path.join(logsDir, "hub.jsonl"), content);

		const res = await app.inject({ method: "GET", url: "/api/logs/hub" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.total).toBe(2);
	});

	it("filters by level — warn returns warn and error", async () => {
		writeHubLog(logsDir, HUB_ENTRIES);
		const res = await app.inject({ method: "GET", url: "/api/logs/hub?level=warn" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ lvl: string }>; total: number }>();
		expect(body.total).toBe(2);
		expect(body.entries.map((e) => e.lvl)).toEqual(["warn", "error"]);
	});

	it("filters by search (case-insensitive)", async () => {
		writeHubLog(logsDir, HUB_ENTRIES);
		const res = await app.inject({ method: "GET", url: "/api/logs/hub?search=RECONNECT" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ msg: string }>; total: number }>();
		expect(body.total).toBe(1);
		expect(body.entries[0]?.msg).toBe("reconnect attempt");
	});

	it("filters by from_t / to_t (ISO date range)", async () => {
		writeHubLog(logsDir, HUB_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: "/api/logs/hub?from_t=2026-03-21T10:01:00.000Z&to_t=2026-03-21T10:02:00.000Z",
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ lvl: string }>; total: number }>();
		expect(body.total).toBe(2);
		expect(body.entries.map((e) => e.lvl)).toEqual(["debug", "warn"]);
	});

	it("applies limit and offset for pagination", async () => {
		writeHubLog(logsDir, HUB_ENTRIES);
		const res = await app.inject({
			method: "GET",
			url: "/api/logs/hub?limit=2&offset=2",
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ lvl: string }>; total: number }>();
		expect(body.total).toBe(4);
		expect(body.entries).toHaveLength(2);
		expect(body.entries[0]?.lvl).toBe("warn");
		expect(body.entries[1]?.lvl).toBe("error");
	});

	it("answers a query parsePagination refuses with 400 and its error", async () => {
		writeHubLog(logsDir, HUB_ENTRIES);

		const refused = await app.inject({ method: "GET", url: "/api/logs/hub?offset=-5" });
		expect(refused.statusCode).toBe(400);
		expect(refused.json()).toEqual(refusalFor({ offset: "-5" }));

		const accepted = await app.inject({ method: "GET", url: "/api/logs/hub?limit=1000&offset=1" });
		expect(accepted.statusCode).toBe(200);
		expect(accepted.json<{ entries: unknown[] }>().entries).toHaveLength(3);
	});
});

// ─── Streaming correctness (readline path) ────────────────────────────────────
//
// These tests exercise the streaming read path directly via the HTTP routes to
// ensure the readline implementation is faithful to the old readFileSync slurp:
//   - Blank lines are skipped (not counted as malformed or real entries)
//   - Malformed lines are silently skipped
//   - No trailing newline at EOF: the last entry is still returned
//   - Mutation caught: a streaming impl that drops the last line when there is
//     no trailing newline, or miscounts entries due to blank-line handling.

describe("streaming correctness — readline vs slurp parity", () => {
	it("returns last entry when file has no trailing newline", async () => {
		// Write JSONL WITHOUT a trailing newline — a common readline pitfall where
		// the final line is silently dropped if the impl only emits on "\n".
		const dir = path.join(logsDir, "channels");
		fs.mkdirSync(dir, { recursive: true });
		const lines = [
			JSON.stringify({ t: 0, src: "hub", lvl: "info", msg: "first" }),
			JSON.stringify({ t: 1, src: "hub", lvl: "info", msg: "last" }),
		];
		// Deliberately NO trailing "\n"
		fs.writeFileSync(path.join(dir, `${CHANNEL_ID}.jsonl`), lines.join("\n"));

		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ msg: string }>; total: number }>();
		// Both entries must be present — the last one must not be dropped
		expect(body.total).toBe(2);
		expect(body.entries[1]?.msg).toBe("last");
	});

	it("blank lines and malformed line do not affect valid entry count", async () => {
		// Mixed fixture: valid, blank, malformed, blank, valid — no trailing newline
		const dir = path.join(logsDir, "channels");
		fs.mkdirSync(dir, { recursive: true });
		const content = [
			JSON.stringify({ t: 0, src: "hub", lvl: "info", msg: "entry-a" }),
			"",
			"NOT_JSON{{{{",
			"",
			JSON.stringify({ t: 1, src: "hub", lvl: "warn", msg: "entry-b" }),
		].join("\n"); // no trailing newline
		fs.writeFileSync(path.join(dir, `${CHANNEL_ID}.jsonl`), content);

		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ msg: string }>; total: number }>();
		// Only the two valid objects should be returned
		expect(body.total).toBe(2);
		expect(body.entries[0]?.msg).toBe("entry-a");
		expect(body.entries[1]?.msg).toBe("entry-b");
	});

	it("returns [] for a missing file (ENOENT) without throwing", async () => {
		// No file written — ENOENT must be handled gracefully, returning empty result
		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: unknown[]; total: number }>();
		expect(body.entries).toEqual([]);
		expect(body.total).toBe(0);
	});

	it("filters apply correctly after streaming read (level + search combined)", async () => {
		// Ensure downstream filter chain works identically after the async read
		const dir = path.join(logsDir, "channels");
		fs.mkdirSync(dir, { recursive: true });
		const content = `${[
			JSON.stringify({ t: 0, src: "hub", lvl: "info", msg: "noise" }),
			JSON.stringify({ t: 1, src: "hub", lvl: "warn", msg: "important warning" }),
			JSON.stringify({ t: 2, src: "hub", lvl: "error", msg: "important error" }),
			JSON.stringify({ t: 3, src: "hub", lvl: "warn", msg: "other warn" }),
		].join("\n")}\n`;
		fs.writeFileSync(path.join(dir, `${CHANNEL_ID}.jsonl`), content);

		const res = await app.inject({
			method: "GET",
			url: `/api/logs/channels/${CHANNEL_ID}?level=warn&search=important`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ entries: Array<{ msg: string }>; total: number }>();
		// warn+error filtered, then "important" search: 2 entries remain
		expect(body.total).toBe(2);
		expect(body.entries[0]?.msg).toBe("important warning");
		expect(body.entries[1]?.msg).toBe("important error");
	});
});

// ─── GET /api/logs/machines/:machineId/content, and its ticket (#1339) ────────

describe("the logs of a machine as one archive", { timeout: 60_000 }, () => {
	const windows = process.platform === "win32";
	const DAILY = "agent-daemon.2026-12-20.jsonl";
	const DAILY_2 = "agent-daemon.2026-12-21.jsonl";
	const DETAIL = "agent-detail.20261221T101112131Z.42.1.jsonl";
	const DETAIL_2 = "agent-detail.20261221T111112131Z.42.2.jsonl";
	const HUB_DETAIL = "hub-detail.20261221T101112131Z.77.1.jsonl";
	/** Past what the connections between a host and a stopped client hold. */
	const MUCH = 48_000_000;

	let home: HubHome;
	let hosts: LogHost[];

	beforeEach(() => {
		home = new HubHome();
		hosts = [];
	});
	afterEach(async () => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await home.close();
		for (const host of hosts) await host.close();
	});

	async function newHost(options: LogHostOptions = {}): Promise<LogHost> {
		const host = await LogHost.start(options);
		hosts.push(host);
		deployed.path = host.program;
		return host;
	}

	/** A hub connected to one host. */
	async function hubWithHost(
		options: LogHostOptions = {},
	): Promise<{ hub: TestHub; host: LogHost; entry: Host }> {
		const host = await newHost(options);
		const hub = await home.start();
		return { hub, host, entry: await connected(hub, "pi", host) };
	}

	/** Files of the hub's own folder. */
	function hubFiles(files: Record<string, string | Buffer>): void {
		fs.mkdirSync(home.logsDir, { recursive: true });
		for (const [name, bytes] of Object.entries(files)) {
			fs.writeFileSync(path.join(home.logsDir, name), bytes);
		}
	}

	async function archive(hub: TestHub, machine: string): Promise<Record<string, string>> {
		const response = await hub.request("GET", contentUrl(machine));
		expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
		return readZip(response.rawPayload);
	}

	/** Nobody can read `target`, until what is returned is called. */
	function refuseReading(target: string): () => void {
		if (windows) {
			// Everyone, whatever this account and its domain are called.
			const who = "*S-1-1-0";
			execFileSync("icacls", [target, "/deny", `${who}:(RD)`], { windowsHide: true });
			return () => {
				execFileSync("icacls", [target, "/remove:d", who], { windowsHide: true });
			};
		}
		// A folder that can be entered and not listed: its files are there by name.
		fs.chmodSync(target, fs.statSync(target).isDirectory() ? 0o300 : 0o000);
		return () => fs.chmodSync(target, 0o700);
	}

	/** A link, or false where this account may not make one, outside CI. */
	function linked(target: string, at: string): boolean {
		try {
			fs.symlinkSync(target, at);
			return true;
		} catch (error) {
			if (process.env.CI !== undefined) throw error;
			return false;
		}
	}

	/** A terminal on `entry`: a key typed there reaches its agent, and what it prints comes back. */
	async function terminal(hub: TestHub, host: LogHost, entry: Host) {
		const window: Window = await hub.window();
		const channelId = await window.spawn(entry.id);
		const agent = host.agents.at(-1);
		return async (text: string): Promise<void> => {
			window.send({ type: "INPUT", channelId, data: new TextEncoder().encode(text) });
			await until(`the key ${text}`, () =>
				(agent?.got ?? []).some(
					(message) => message.type === "INPUT" && new TextDecoder().decode(message.data) === text,
				),
			);
			agent?.output(channelId, text);
			await until(`the terminal's ${text}`, () =>
				window.heard.some(
					(message) =>
						message.type === "OUTPUT" &&
						new TextDecoder().decode((message as { data: Uint8Array }).data).includes(text),
				),
			);
		};
	}

	const code = (response: { json(): unknown }): unknown =>
		(response.json() as { error: { code: string } }).error.code;

	it("a_host_archive_holds_its_files_and_its_lines", async () => {
		const host = await newHost();
		const other = await newHost();
		deployed.path = host.program;
		const files = {
			[DAILY]: '{"n":1}\n',
			[DAILY_2]: '{"n":2}\r\n{"é":3}\n',
			[DETAIL]: '{"n":4}\n',
			[DETAIL_2]: '{"n":5}\n',
		};
		host.write({ ...files, "hub.jsonl": "not the agent's\n" });
		// Three runs of a hub, so three files; the second never hears of the host.
		let hub = await home.start();
		const entry = await hub.addHost("pi", host.server.port);
		const elsewhere = await hub.addHost("other", other.server.port);
		await hub.turn(null, true);
		await hub.connect(entry, host);
		await hub.connect(elsewhere, other);
		await hub.lines(4);
		await hub.turn(entry.id, false);
		await hub.stop();
		await pause(20);
		hub = await home.start();
		await hub.connect(elsewhere, other);
		await hub.lines();
		await hub.stop();
		await pause(20);
		hub = await home.start();
		await hub.turn(entry.id, true);
		await hub.connect(elsewhere, other);
		await hub.connect(entry, host);
		await hub.lines();

		const written = home.files().map((name) => {
			const lines = fs.readFileSync(path.join(home.logsDir, name), "utf8").split(/(?<=\n)/);
			return { name, lines, mine: lines.filter((line) => line.includes(`"hostId":"${entry.id}"`)) };
		});
		expect(written.map(({ mine }) => mine.length > 0)).toEqual([true, false, true]);
		for (const { lines, mine } of written) expect(lines.length).toBeGreaterThan(mine.length);
		expect(await archive(hub, entry.id)).toEqual({
			...Object.fromEntries(
				Object.entries(files).map(([name, text]) => [name, Buffer.from(text).toString("latin1")]),
			),
			...Object.fromEntries(
				written
					.filter(({ mine }) => mine.length > 0)
					.map(({ name, mine }) => [name, mine.join("")]),
			),
		});
	});

	it("a host with nothing of its own has an archive of the hub's lines", async () => {
		const { hub, entry } = await hubWithHost();
		const other = "01JQKZ2ABCDEFGHJKMNPQRSTUV";
		const mine = [
			`{"msg":"one","hostId":"${entry.id}"}\r\n`,
			`{"hostId" : "${entry.id}", "msg":"${"x".repeat(200_000)}"}\n`,
		];
		hubFiles({
			[HUB_DETAIL]: [
				`{"msg":"local"}\n${mine[0]}`,
				`{"hostId":"${other}","about":{"hostId":"${entry.id}"}}\n`,
				`${entry.id}\n"${entry.id}"\nnull\n${mine[1]}`,
				`{"hostId":"${entry.id}"}`,
			].join(""),
			"hub-detail.20261221T101112131Z.77.2.jsonl": `{"hostId":"${other}"}\n`,
		});
		// This computer's day, which is not the one in UTC east or west of it.
		vi.setSystemTime(
			new Date(2026, 2, 4, new Date(2026, 2, 4).getTimezoneOffset() > 0 ? 23 : 0, 30),
		);
		const response = await hub.request("GET", contentUrl(entry.id));
		vi.useRealTimers();
		expect(readZip(response.rawPayload)).toEqual({ [HUB_DETAIL]: mine.join("") });
		expect(response.headers["content-disposition"]).toContain('"lasterm-logs-pi-2026-03-04.zip"');
		expect(response.headers["content-type"]).toBe("application/zip");
	});

	it("this_computer_archive", async () => {
		const hub = await home.start();
		const files = {
			[DAILY]: "daily\n",
			[DETAIL]: "detail\n",
			"hub.jsonl.old": "old\n",
			"hub.jsonl": "now\n",
			[HUB_DETAIL]: '{"hostId":"01JQKZ2ABCDEFGHJKMNPQRSTUV"}\n{"msg":"local"}\n',
		};
		hubFiles({
			...files,
			"hub-daemon.log": "printed\n",
			"hub.log": "printed\n",
			"hub.jsonl.older": "no\n",
			"xhub.jsonl": "no\n",
			"agent-daemon.2026-12-2.jsonl": "no\n",
			"hub-detail.20261221T101112131Z.77.x.jsonl": "no\n",
			"agent-detail.20261221T101112131Z.42.1.jsonl.tmp": "no\n",
		});
		writeChannelLog(home.logsDir, CHANNEL_ID, CHANNEL_ENTRIES);
		const response = await hub.request("GET", contentUrl("local"));
		expect(readZip(response.rawPayload)).toEqual(files);
		expect(response.headers["content-disposition"]).toMatch(
			/"lasterm-logs-this-computer-\d{4}-\d\d-\d\d\.zip"/,
		);
	});

	it("the hub's folder: missing, or with something it cannot read", async () => {
		const hub = await home.start();
		fs.rmSync(home.logsDir, { recursive: true, force: true });
		expect(code(await hub.request("GET", contentUrl("local")))).toBe("NO_LOGS");
		expect(fs.existsSync(home.logsDir)).toBe(false);

		hubFiles({ "hub.jsonl": "now\n", [DAILY]: "daily\n" });
		for (const target of [path.join(home.logsDir, DAILY), home.logsDir]) {
			const allow = refuseReading(target);
			try {
				const response = await hub.request("GET", contentUrl("local"));
				expect(response.statusCode, target).toBe(502);
				expect(code(response), target).toBe("LOGS_UNREADABLE");
			} finally {
				allow();
			}
		}
		expect(await archive(hub, "local")).toEqual({ [DAILY]: "daily\n", "hub.jsonl": "now\n" });
	});

	it("hub_files_end_at_a_line", async () => {
		const hub = await home.start();
		const long = `first\n${"y".repeat(150_000)}\n`;
		const big = hexLines(MUCH, randomBytes);
		hubFiles({
			[DAILY]: big,
			[DETAIL]: `${long}${"cut in the mid".repeat(10_000)}`,
			[DETAIL_2]: "no end at all",
			"hub.jsonl": "whole\nhalf",
			[HUB_DETAIL]: "gone\n",
		});
		// The pair is open and measured, and a detail file listed: what comes to one
		// is not given, and the other is left out once it is gone.
		const reading = await (await download(hub, "local")).answer;
		await reading.some();
		fs.appendFileSync(path.join(home.logsDir, "hub.jsonl"), " completed\nmore\n");
		fs.rmSync(path.join(home.logsDir, HUB_DETAIL));
		const { bytes, whole } = await reading.rest();
		expect(whole).toBe(true);
		const files = readZip(bytes);
		expect(files[DAILY] === big.toString("latin1")).toBe(true);
		expect(files).toEqual({ [DAILY]: files[DAILY], [DETAIL]: long, "hub.jsonl": "whole\n" });
	});

	it("a_rotation_during_the_download", async () => {
		const hub = await home.start();
		const logger = new HubLogger(home.logsDir, makeLogConfig());
		const now = `"now"\n${`${"z".repeat(1_023)}\n`.repeat(10 * 1024)}`;
		hubFiles({ [DAILY]: hexLines(MUCH, randomBytes), "hub.jsonl.old": "old\n", "hub.jsonl": now });
		const reading = await (await download(hub, "local")).answer;
		await reading.some();
		logger.log("info", "moves it aside");
		// The move itself, which Windows refuses while the old file is open.
		expect(fs.statSync(path.join(home.logsDir, "hub.jsonl.old")).size > 4).toBe(!windows);
		const { bytes, whole } = await reading.rest();
		expect(whole).toBe(true);
		const files = readZip(bytes);
		expect(files["hub.jsonl.old"]).toBe("old\n");
		expect(files["hub.jsonl"] === now).toBe(true);
	});

	it("hub_follows_no_link", async (context) => {
		const hub = await home.start();
		hubFiles({ "hub.jsonl": "now\n" });
		const outside = path.join(home.dir, "outside.txt");
		fs.writeFileSync(outside, "SECRET\n");
		for (const name of [DAILY, "hub.jsonl.old", HUB_DETAIL]) {
			if (!linked(outside, path.join(home.logsDir, name))) context.skip();
		}
		expect(await archive(hub, "local")).toEqual({ "hub.jsonl": "now\n" });
	});

	describe("the_folder_of_the_agent_reached", () => {
		it("the one it told, whatever the program's own", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: "told\n" });
			host.write({ [DAILY_2]: "usual\n" }, host.usualDir("release"));
			expect(await archive(hub, entry.id)).toEqual({ [DAILY]: "told\n" });
		});

		/** A host whose agent is a daemon already running, reached without a deployment. */
		async function reached(agent: LogHostOptions["agent"] = {}) {
			const host = await newHost({ agent });
			const hub = await home.start();
			const entry = await hub.addHost("pi", host.server.port);
			const response = await hub.request("PUT", `/api/hosts/${entry.id}`, {
				ssh_remote_daemon: true,
			});
			expect(response.statusCode, response.body).toBe(200);
			hub.trust(entry.id);
			const sha256 = createHash("sha256").update(fs.readFileSync(host.program)).digest("hex");
			home.dal.updateHostAgentSha256(entry.id, sha256);
			home.dal.updateHostOsArch(entry.id, windows ? "windows" : "linux", "x64");
			return { host, hub, entry, sha256 };
		}

		it("the usual one, for an older agent still running that tells none", async () => {
			const { host, hub, entry } = await reached({
				logsDir: "",
				agentVersion: "0.1.0",
				capabilities: ["multiplex", "resize", "snapshot"],
				// Another hub's terminal runs on it: it is not replaced for its age.
				answer: (message, agent) => {
					if (message.type !== "AUTH") return false;
					agent.send({ type: "CHANNEL_STATE_END", otherOwnerChannels: 1 } as ProtocolMessage);
					return true;
				},
			});
			await hub.connect(entry, host);
			host.write({ [DAILY]: "told\n" });
			host.write({ [DAILY_2]: "usual\n" }, host.usualDir("release"));
			expect(await archive(hub, entry.id)).toEqual({ [DAILY_2]: "usual\n" });
		});

		it("the dev channel's, for an agent of that channel that tells none", async () => {
			vi.stubEnv("LASTERM_CHANNEL", "dev");
			const { host, hub, entry } = await reached({ logsDir: "" });
			await hub.connect(entry, host);
			host.write({ [DAILY]: "dev\n" }, host.usualDir("dev"));
			host.write({ [DAILY]: "release\n" }, host.usualDir("release"));
			expect(await archive(hub, entry.id)).toEqual({ [DAILY]: "dev\n" });
		});

		it("nothing deployed: the installed program, if the hub knows it", async () => {
			const { host, hub, entry, sha256 } = await reached();
			host.write({ [DAILY]: "told\n" });
			const { deployAgentIfNeeded } = await import("../session/agent-deployer.js");
			vi.mocked(deployAgentIfNeeded).mockClear();
			const response = await hub.request("POST", `/api/hosts/${entry.id}/connect`, {
				daemon_only: true,
			});
			expect(response.statusCode, response.body).toBeLessThan(300);
			await until("connected", async () => (await hub.machine(entry.id)).agentConnected);
			expect(deployAgentIfNeeded).not.toHaveBeenCalled();
			// The program that carried the connection, whatever is kept for the host since.
			const asked = vi.spyOn(SshAgent.prototype, "logExportCommand");
			home.dal.updateHostAgentSha256(entry.id, null);
			expect(await archive(hub, entry.id)).toEqual({ [DAILY]: "told\n" });

			// As one that a temporary relay carried: it says nothing of the installed one.
			Object.assign(asked.mock.contexts[0] as object, { relayAgentPath: null });
			home.dal.updateHostAgentSha256(entry.id, sha256);
			expect(await archive(hub, entry.id)).toEqual({ [DAILY]: "told\n" });

			const fetched = vi.spyOn(globalThis, "fetch");
			home.dal.updateHostAgentSha256(entry.id, "0".repeat(64));
			const refused = await hub.request("GET", contentUrl(entry.id));
			expect(refused.statusCode).toBe(502);
			expect(code(refused)).toBe("LOGS_UNREADABLE");
			expect(host.exports).toHaveLength(2);
			expect(fetched).not.toHaveBeenCalled();
		});

		it("nothing deployed nor kept: the program checked against the hub's own copy", async () => {
			const restore = usePlatformDirs({ state: path.join(home.dir, "state") });
			try {
				const { getBinaryCacheDir } = await import("../session/agent-deployer.js");
				const { host, hub, entry } = await reached();
				host.write({ [DAILY]: "told\n" });
				fs.mkdirSync(getBinaryCacheDir(), { recursive: true, mode: 0o700 });
				const name = `lasterm-agent-${windows ? "windows" : "linux"}-x64-${HUB_VERSION}${windows ? ".exe" : ""}`;
				fs.copyFileSync(host.program, path.join(getBinaryCacheDir(), name));
				home.dal.updateHostAgentSha256(entry.id, null);
				const response = await hub.request("POST", `/api/hosts/${entry.id}/connect`, {
					daemon_only: true,
				});
				expect(response.statusCode, response.body).toBeLessThan(300);
				await until("connected", async () => (await hub.machine(entry.id)).agentConnected);
				expect(await archive(hub, entry.id)).toEqual({ [DAILY]: "told\n" });
			} finally {
				restore();
			}
		});

		it("the hub restarted, a terminal still open there: the program it had checked", async () => {
			const restore = usePlatformDirs({ state: path.join(home.dir, "state") });
			try {
				const deployer = await vi.importActual<typeof import("../session/agent-deployer.js")>(
					"../session/agent-deployer.js",
				);
				const { deployAgentIfNeeded } = await import("../session/agent-deployer.js");
				const { host, hub, entry } = await reached();
				host.write({ [DAILY]: "told\n" });
				const cache = deployer.getBinaryCacheDir();
				fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
				const name = `lasterm-agent-${windows ? "windows" : "linux"}-x64-${HUB_VERSION}${windows ? ".exe" : ""}`;
				fs.copyFileSync(host.program, path.join(cache, name));
				home.dal.updateHostAgentSha256(entry.id, null);
				vi.mocked(deployAgentIfNeeded).mockImplementationOnce(deployer.deployAgentIfNeeded);
				await hub.connect(entry, host);
				const terminal = await (await hub.window()).spawn(entry.id);
				await hub.stop();
				fs.rmSync(path.join(cache, name));

				host.options.agent.held = [terminal];
				const restarted = await home.start();
				const window = await restarted.window();
				vi.mocked(deployAgentIfNeeded).mockClear();
				const response = await restarted.request("POST", `/api/hosts/${entry.id}/connect`, {
					daemon_only: true,
				});
				expect(response.statusCode, response.body).toBeLessThan(300);
				await until("connected", async () => (await restarted.machine(entry.id)).agentConnected);
				expect(deployAgentIfNeeded).not.toHaveBeenCalled();
				const { status } = (await restarted.request("GET", `/api/channels/${terminal}`)).json();
				expect(status).toBe("live");
				expect(await archive(restarted, entry.id)).toEqual({ [DAILY]: "told\n" });

				// Still no copy of the hub's own: that daemon is reached again, its program unasked.
				const disconnect = async () => {
					const closed = await restarted.request("POST", `/api/hosts/${entry.id}/disconnect`);
					expect(closed.statusCode, closed.body).toBe(200);
				};
				await disconnect();
				const same = await restarted.request("POST", `/api/hosts/${entry.id}/connect`);
				expect(same.statusCode, same.body).toBeLessThan(300);
				await until("connected", async () => (await restarted.machine(entry.id)).agentConnected);
				expect(window.heard.map(({ type }) => type)).not.toContain("AGENT_BINARY_VERIFY");

				// Another program there: it asks.
				await disconnect();
				const other = Buffer.concat([fs.readFileSync(host.program), Buffer.from("another")]);
				fs.writeFileSync(host.program, other, { mode: 0o755 });
				const again = restarted.request("POST", `/api/hosts/${entry.id}/connect`);
				const question = () =>
					window.heard.find((message) => message.type === "AGENT_BINARY_VERIFY") as
						| { remoteSha256: string; mismatch: boolean }
						| undefined;
				await until("the question", () => question() !== undefined);
				expect(question()).toMatchObject({
					remoteSha256: createHash("sha256").update(other).digest("hex"),
					mismatch: true,
				});
				await restarted.stop();
				await again;
			} finally {
				restore();
			}
		});

		it("the hash the deployer gives is kept, and given back to it at the next connection", async () => {
			const { deployAgentIfNeeded } = await import("../session/agent-deployer.js");
			const deploy = vi.mocked(deployAgentIfNeeded);
			const host = await newHost();
			const hub = await home.start();
			const entry = await hub.addHost("pi", host.server.port);
			hub.trust(entry.id);
			// A first install, on a host of which nothing is known.
			expect(home.dal.getHost(entry.id)).toMatchObject({ os: null, arch: null });
			const installed = "a".repeat(64);
			deploy.mockClear();
			deploy.mockImplementationOnce(async (_client, _host, options) => {
				options.onAgentPinned?.(options.hostId, installed);
				return {
					deployed: true,
					remoteMatchesHubVersionCache: false,
					remotePath: host.program,
					os: windows ? "windows" : "linux",
					arch: "x64",
				};
			});
			await hub.connect(entry, host);
			await hub.stop();
			await (await home.start()).connect(entry, host);
			expect(deploy.mock.calls.map(([, , options]) => options.pinnedSha256 ?? null)).toEqual([
				null,
				installed,
			]);
		});

		it("the program now at the path the connection used", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: "told\n" });
			// Another file, of another hash, that runs as well.
			const other = Buffer.concat([fs.readFileSync(host.program), Buffer.from("another")]);
			fs.renameSync(host.program, `${host.program}.old`);
			expect(code(await hub.request("GET", contentUrl(entry.id)))).toBe("LOGS_UNREADABLE");
			fs.writeFileSync(host.program, other, { mode: 0o755 });
			expect(await archive(hub, entry.id)).toEqual({ [DAILY]: "told\n" });
		});

		it("connected again: the second folder between the requests, the first during one", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: hexLines(MUCH, randomBytes) });
			const second = path.join(host.dir, "second");
			host.write({ [DAILY_2]: "second\n" }, second);
			const { ticket } = (await hub.request("POST", ticketUrl(entry.id))).json();
			await until("the ticket's program has ended", () => host.exporting().length === 0);
			const reading = await (await download(hub, entry.id)).answer;
			await reading.some();
			host.options.agent.logsDir = second;
			host.server.drop();
			await until("lost", async () => !(await hub.machine(entry.id)).agentConnected);
			await until("again", async () => {
				if ((await hub.machine(entry.id)).agentConnected) return true;
				await hub.request("POST", `/api/hosts/${entry.id}/connect`);
				return false;
			});
			const { bytes, whole } = await reading.rest();
			expect(whole).toBe(false);
			expect(() => readZip(bytes)).toThrow();
			expect(bytes.includes(DAILY_2)).toBe(false);
			const later = await hub.server.inject(`${contentUrl(entry.id)}?ticket=${ticket}`);
			expect(readZip(later.rawPayload)).toEqual({ [DAILY_2]: "second\n" });
		});
	});

	it("a_shell_that_prints_first", async () => {
		const { hub, host, entry } = await hubWithHost({
			prelude: `Welcome\r\nlasterm-export-logs 1\nfile ${DAILY_2}\n${"motd ".repeat(12_000)}`,
		});
		const bytes = Buffer.concat([randomBytes(100_000), Buffer.from("\n\r\n\0\x1a\n")]);
		host.write({ [DAILY]: bytes });
		expect(await archive(hub, entry.id)).toEqual({ [DAILY]: bytes.toString("latin1") });
	});

	it("a shell that prints too much gives nothing", async () => {
		const { hub, host, entry } = await hubWithHost({
			export: (stream) => {
				stream.write("x".repeat(70_000));
				return false;
			},
		});
		host.write({ [DAILY]: "daily\n" });
		expect(code(await hub.request("GET", contentUrl(entry.id)))).toBe("LOGS_UNREADABLE");
	});

	it("a_folder_is_data", async () => {
		const names = windows
			? ["with a space & mkdir ran & echo %PATH% ^& x", "-dash"]
			: ["with a space \"'$(touch ran)`touch ran` %PATH% & x", "a\ttab\nand a line", "-dash"];
		const { hub, host, entry } = await hubWithHost();
		for (const name of names) {
			const folder = path.join(host.dir, name);
			host.write({ [DAILY]: `${name}\n` }, folder);
			// One that starts with a dash is relative to where the host's commands start.
			host.options.agent.logsDir = name === "-dash" ? name : folder;
			await hub.request("POST", `/api/hosts/${entry.id}/disconnect`);
			await hub.connect(entry, host);
			expect(await archive(hub, entry.id)).toEqual({ [DAILY]: `${name}\n` });
		}
		expect(fs.existsSync(path.join(host.dir, "ran"))).toBe(false);
	});

	describe("a_failure_midway_is_no_archive", () => {
		it.each([
			["the host lost", (host: LogHost) => host.server.drop()],
			["the program killed", (host: LogHost) => host.exporting()[0]?.kill()],
		])("%s", async (_what, end) => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: "sent\n", [DAILY_2]: hexLines(MUCH, randomBytes) });
			const reading = await (await download(hub, entry.id)).answer;
			await reading.some();
			expect(host.exporting()).toHaveLength(1);
			end(host);
			const { bytes, whole } = await reading.rest();
			expect(whole).toBe(false);
			expect(bytes.includes(DAILY)).toBe(true);
			expect(() => readZip(bytes)).toThrow();
		});

		it.each(["bytes", "files"] as const)("the format's limit on %s", async (limit) => {
			const before = ZIP_LIMITS[limit];
			ZIP_LIMITS[limit] = limit === "files" ? 1 : 150_000;
			try {
				const { hub, host, entry } = await hubWithHost();
				host.write({ [DAILY]: "sent\n", [DAILY_2]: `${"x".repeat(200_000)}\n` });
				const reading = await (await download(hub, entry.id)).answer;
				const { bytes, whole } = await reading.rest();
				expect(whole).toBe(false);
				expect(() => readZip(bytes)).toThrow();
			} finally {
				ZIP_LIMITS[limit] = before;
			}
		});

		it("the format's limit on an archive, its last record included", async () => {
			const hub = await home.start();
			hubFiles({
				[DAILY]: hexLines(100_000, randomBytes),
				"hub.jsonl": hexLines(100_000, randomBytes),
			});
			const whole = (await hub.request("GET", contentUrl("local"))).rawPayload;
			expect(Object.keys(readZip(whole))).toHaveLength(2);
			const before = ZIP_LIMITS.bytes;
			try {
				ZIP_LIMITS.bytes = whole.length;
				const fits = await (await (await download(hub, "local")).answer).rest();
				expect(fits.whole).toBe(true);
				ZIP_LIMITS.bytes = whole.length - 1;
				const past = await (await (await download(hub, "local")).answer).rest();
				expect(past.whole).toBe(false);
				expect(() => readZip(past.bytes)).toThrow();
			} finally {
				ZIP_LIMITS.bytes = before;
			}
		});

		it("the host lost after the end of its files changes nothing", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: "daily\n" });
			const line = (text: string) => `{"hostId":"${entry.id}","x":"${text}"}\n`;
			const lines = Array.from({ length: 48 }, () => line(randomBytes(499_000).toString("hex")));
			hubFiles({ [HUB_DETAIL]: lines.join("") });
			const reading = await (await download(hub, entry.id)).answer;
			await reading.some();
			await until("the program has ended", () => host.exporting().length === 0);
			host.server.drop();
			await until("lost", async () => !(await hub.machine(entry.id)).agentConnected);
			const { bytes, whole } = await reading.rest();
			expect(whole).toBe(true);
			const files = readZip(bytes);
			expect(files[DAILY]).toBe("daily\n");
			expect(files[HUB_DETAIL] === lines.join("")).toBe(true);
		});
	});

	describe("a_client_that_leaves", () => {
		it("before the program has answered", async () => {
			let held: ServerChannel | undefined;
			const { hub, entry } = await hubWithHost({
				export: (stream) => {
					held = stream;
					return true;
				},
			});
			const asked = await download(hub, entry.id);
			await until("the command", () => held !== undefined);
			let closed = false;
			held?.resume();
			held?.once("close", () => {
				closed = true;
			});
			asked.leave();
			await until("its channel closed", () => closed);
			const response = await hub.request("POST", `/api/hosts/${entry.id}/disconnect`);
			expect(response.statusCode, response.body).toBeLessThan(300);
		});

		it("while the program sends", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: hexLines(MUCH, randomBytes) });
			const answers = await terminal(hub, host, entry);
			const reading = await (await download(hub, entry.id)).answer;
			await reading.some();
			expect(host.exporting()).toHaveLength(1);
			reading.leave();
			await until("the program has ended", () => host.exporting().length === 0);
			await answers("still here");
		});
	});

	it("keeps no file of the hub open, after a ticket and after a client that left", async () => {
		const hub = await home.start();
		hubFiles({ [DAILY]: hexLines(MUCH, randomBytes) });
		const now = path.join(home.logsDir, "hub.jsonl");
		const old = path.join(home.logsDir, "hub.jsonl.old");
		const pair = () => hubFiles({ "hub.jsonl.old": "old\n", "hub.jsonl": "now\n" });
		const held = (): boolean => {
			if (!windows) {
				return fs.readdirSync("/proc/self/fd").some((fd) => {
					try {
						return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(home.logsDir);
					} catch {
						return false;
					}
				});
			}
			try {
				fs.renameSync(now, old);
				return false;
			} catch {
				return true;
			}
		};
		pair();
		const reading = await (await download(hub, "local")).answer;
		await reading.some();
		expect(held()).toBe(true);
		reading.leave();
		await until("its files closed", () => !held());
		pair();
		expect((await hub.request("POST", ticketUrl("local"))).statusCode).toBe(200);
		expect(held()).toBe(false);
	});

	it("a_slow_client_holds_the_host_back", async () => {
		const { hub, host, entry } = await hubWithHost();
		const big = hexLines(MUCH, randomBytes);
		host.write({ [DETAIL]: big });
		const answers = await terminal(hub, host, entry);
		// What is held, not what waits to be collected.
		setFlagsFromString("--expose-gc");
		const collect = runInNewContext("gc") as () => void;
		const held = async (): Promise<number> => {
			// The memory of a buffer is given back a little after its object is collected.
			for (let round = 0; round < 3; round++) {
				collect();
				await pause(100);
			}
			const { heapUsed, external } = process.memoryUsage();
			return heapUsed + external;
		};
		const before = await held();
		const reading = await (await download(hub, entry.id)).answer;
		await reading.some();
		// The connections between them fill, then nothing moves for two seconds.
		let sent = -1;
		await until("nothing moves", async () => {
			const [program] = host.exporting();
			const before = sent;
			sent = program?.sent() ?? 0;
			if (sent === before) return true;
			await pause(2_000);
			return false;
		});
		expect(host.exporting()).toHaveLength(1);
		expect(sent).toBeLessThan(big.length);
		expect((await held()) - before).toBeLessThan(16_000_000);
		await answers("meanwhile");
		const { bytes, whole } = await reading.rest();
		expect(whole).toBe(true);
		expect(bytes.length).toBeGreaterThan(20_000_000);
		expect(readZip(bytes)[DETAIL] === big.toString("latin1")).toBe(true);
	});

	it("counts_as_a_download", async () => {
		let silent = true;
		let held: ServerChannel | undefined;
		const { hub, host, entry } = await hubWithHost({
			export: (stream) => {
				held = stream;
				return silent;
			},
		});
		const disconnect = () => hub.request("POST", `/api/hosts/${entry.id}/disconnect`);
		const asks = async (when: string) => {
			const response = await disconnect();
			expect(response.statusCode, `${when}: ${response.body}`).toBe(409);
			expect(response.json().error, when).toMatchObject({ transfers: 1, downloads: 1 });
			expect((await hub.request("DELETE", `/api/hosts/${entry.id}`)).statusCode, when).toBe(409);
		};
		const first = await download(hub, entry.id);
		await until("the command", () => held !== undefined);
		await asks("before the answer");
		held?.end(exportOf([[DAILY, "one\n"]], { cut: true }));
		expect((await (await first.answer).rest()).whole).toBe(false);

		silent = false;
		const lines = Array.from(
			{ length: 48 },
			() => `{"hostId":"${entry.id}","x":"${randomBytes(499_000).toString("hex")}"}\n`,
		);
		hubFiles({ [HUB_DETAIL]: lines.join("") });
		host.write({ [DAILY]: hexLines(MUCH, randomBytes) });
		const second = await (await download(hub, entry.id)).answer;
		await second.some();
		expect(host.exporting()).toHaveLength(1);
		await asks("while it sends");
		await second.rest();

		host.write({ [DAILY]: "small\n" });
		const third = await (await download(hub, entry.id)).answer;
		await third.some();
		await until("the program has ended", () => host.exporting().length === 0);
		await asks("still receiving");
		expect((await third.rest()).whole).toBe(true);
		await until("nothing asked once it ended", async () => (await disconnect()).statusCode < 300);
		await hub.connect(entry, host);

		fs.rmSync(path.join(home.logsDir, HUB_DETAIL));
		fs.rmSync(host.logsDir, { recursive: true });
		expect(code(await hub.request("GET", contentUrl(entry.id)))).toBe("NO_LOGS");
		await until("nothing asked any more", async () => (await disconnect()).statusCode < 300);
	});

	describe("refusals", () => {
		type Answer = Awaited<ReturnType<TestHub["request"]>>;
		function isRefusal(response: Answer, status: number, expected: string, what?: string) {
			expect([response.statusCode, code(response)], what).toEqual([status, expected]);
			expect(response.json(), what).toEqual({
				error: { code: expected, message: expect.any(String) },
			});
			expect(response.headers["content-type"], what).toContain("application/json");
			expect(response.headers["content-disposition"], what).toBeUndefined();
			expect(response.headers["cache-control"], what).toBe("no-store");
		}
		/** Both routes refuse `machine` so, in JSON, with nothing begun. */
		async function refusedBoth(hub: TestHub, machine: string, status: number, expected: string) {
			for (const [method, url] of [
				["POST", ticketUrl(machine)],
				["GET", contentUrl(machine)],
			] as const) {
				isRefusal(await hub.request(method, url), status, expected, method);
			}
		}

		it("no such machine, the local entry, and a host not connected", async () => {
			const hub = await home.start();
			const entry = await hub.addHost("pi");
			await refusedBoth(hub, "01JQKZ2ABCDEFGHJKMNPQRSTUV", 404, "HOST_NOT_FOUND");
			await refusedBoth(hub, home.localHostId, 404, "HOST_NOT_FOUND");
			await refusedBoth(hub, entry.id, 409, "HOST_NOT_CONNECTED");
		});

		const says =
			(stdout: string | Buffer, stderr = "", status = 0) =>
			(stream: ServerChannel): boolean => {
				stream.stderr.write(stderr);
				stream.write(stdout);
				stream.exit(status);
				stream.end();
				return true;
			};
		const TOO_OLD =
			"error: unexpected argument '--export-logs' found\n\nUsage: lasterm-agent [OPTIONS]\n\nFor more information, try '--help'.\n";

		it.each([
			["too old", says("", TOO_OLD, 2), 409, "AGENT_TOO_OLD"],
			[
				"too old, under a shell that prints",
				says("motd\n", `#< x\r\n${TOO_OLD}`, 1),
				409,
				"AGENT_TOO_OLD",
			],
			[
				"another option refused",
				says("", TOO_OLD.replace("export-logs", "logs-dir"), 2),
				502,
				"LOGS_UNREADABLE",
			],
			["a foreign name first", says(exportOf([["hub.jsonl", "x\n"]])), 502, "LOGS_UNREADABLE"],
			["a path for a name", says(exportOf([[`../${DAILY}`, "x\n"]])), 502, "LOGS_UNREADABLE"],
			["no record", says("\0lasterm-export-logs 1\nwhat\n"), 502, "LOGS_UNREADABLE"],
			["ended with no mark of it", says("\0lasterm-export-logs 1\n"), 502, "LOGS_UNREADABLE"],
			["nothing said", says(""), 502, "LOGS_UNREADABLE"],
		] as const)("%s", async (_what, answer, status, expected) => {
			const { hub, entry } = await hubWithHost({ export: answer });
			await refusedBoth(hub, entry.id, status, expected);
		});

		it("nothing to give, no line end yet, and a folder that cannot be read", async () => {
			const { hub, host, entry } = await hubWithHost();
			await refusedBoth(hub, entry.id, 404, "NO_LOGS");
			host.write({ [DAILY]: "no line end" });
			await refusedBoth(hub, entry.id, 404, "NO_LOGS");
			fs.rmSync(host.logsDir, { recursive: true });
			fs.writeFileSync(host.logsDir, "a file");
			await refusedBoth(hub, entry.id, 502, "LOGS_UNREADABLE");
		});

		it("a program the shell cannot find", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: "daily\n" });
			fs.rmSync(host.program);
			await refusedBoth(hub, entry.id, 502, "LOGS_UNREADABLE");
		});

		it("the host lost before its program answered", async () => {
			const host = await newHost({
				export: () => {
					host.server.drop();
					return true;
				},
			});
			const hub = await home.start();
			const entry = await hub.addHost("pi", host.server.port);
			for (const [method, url] of [
				["POST", ticketUrl(entry.id)],
				["GET", contentUrl(entry.id)],
			] as const) {
				await until("connected", async () => {
					if ((await hub.machine(entry.id)).agentConnected) return true;
					await hub.request("POST", `/api/hosts/${entry.id}/connect`);
					return false;
				});
				isRefusal(await hub.request(method, url), 409, "HOST_NOT_CONNECTED", method);
			}
		});

		it("a program that never answers, and one that stops", async () => {
			let begins = "";
			const { hub, entry } = await hubWithHost({
				export: (stream) => {
					stream.write(begins);
					return true;
				},
			});
			setClock("2026-12-23T10:00:00.000Z");
			for (begins of ["", "\0lasterm-export-logs 1\n"]) {
				for (const [method, url] of [
					["POST", ticketUrl(entry.id)],
					["GET", contentUrl(entry.id)],
				] as const) {
					let response: Answer | undefined;
					void hub.request(method, url).then((answer) => {
						response = answer;
					});
					await pause(50);
					await advance(20_000);
					expect(response, "too soon").toBeUndefined();
					await advance(50_000);
					await pause(50);
					isRefusal(response as unknown as Answer, 502, "LOGS_UNREADABLE", method);
				}
			}
		});

		it.each([
			["a foreign name later", "file hub.jsonl\ndata 2\nx\n"],
			["a name twice", `file ${DAILY}\ndata 2\nx\n`],
			["a file without a byte", `file ${DAILY_2}\n`],
			["a record of no byte", `file ${DAILY_2}\ndata 2\nx\ndata 0\n`],
			["a file it cannot read", `file ${DAILY_2}\ndata 2\nx\nfailed\n`],
			["a file cut within a line", `file ${DAILY_2}\ndata 3\nx\ny`],
		])("%s: a ticket is given, the content is cut", async (_what, records) => {
			const { hub, entry } = await hubWithHost({
				export: (stream) => {
					stream.write(exportOf([[DAILY, "one\n"]], { cut: true }));
					setTimeout(() => stream.end(`${records}end\n`), 300);
					return true;
				},
			});
			expect((await hub.request("POST", ticketUrl(entry.id))).statusCode).toBe(200);
			const reading = await (await download(hub, entry.id)).answer;
			expect(reading.status).toBe(200);
			await reading.some();
			const { bytes, whole } = await reading.rest();
			expect(whole).toBe(false);
			expect(() => readZip(bytes)).toThrow();
		});

		it("HEAD is not offered", async () => {
			const { hub, host, entry } = await hubWithHost();
			host.write({ [DAILY]: "daily\n" });
			hubFiles({ "hub.jsonl": "now\n" });
			const before = host.server.execCommands.length;
			const opened = vi.spyOn((fs as unknown as { default: typeof fs }).default, "openSync");
			for (const machine of [entry.id, "local"]) {
				const response = await hub.server.inject({
					method: "HEAD",
					url: contentUrl(machine),
					headers: { authorization: `Bearer ${TOKEN}` },
				});
				expect(response.statusCode, machine).toBe(404);
			}
			expect(host.server.execCommands).toHaveLength(before);
			expect(opened.mock.calls.filter(([file]) => String(file).includes("hub.jsonl"))).toEqual([]);
		});

		it("a range is not one of the archive: the whole is given", async () => {
			const hub = await home.start();
			hubFiles({ "hub.jsonl": "now\n" });
			const response = await hub.server.inject({
				method: "GET",
				url: contentUrl("local"),
				headers: { authorization: `Bearer ${TOKEN}`, range: "bytes=5-" },
			});
			expect(response.statusCode).toBe(200);
			expect(readZip(response.rawPayload)).toEqual({ "hub.jsonl": "now\n" });
		});
	});

	describe("tickets", () => {
		const ask = async (hub: TestHub, machine: string, token = TOKEN): Promise<string> => {
			const response = await hub.server.inject({
				method: "POST",
				url: ticketUrl(machine),
				headers: { authorization: `Bearer ${token}` },
			});
			expect(response.statusCode, response.body).toBe(200);
			expect(response.headers["cache-control"]).toBe("no-store");
			expect(response.json()).toEqual({
				ticket: expect.any(String),
				expires_in: 60,
				name: expect.stringMatching(/^lasterm-logs-.*\.zip$/),
			});
			return response.json().ticket;
		};
		const use = (hub: TestHub, machine: string, ticket: string, headers = {}) =>
			hub.server.inject({ method: "GET", url: `${contentUrl(machine)}?ticket=${ticket}`, headers });

		async function withHost() {
			const all = await hubWithHost();
			all.host.write({ [DAILY]: "daily\n" });
			return all;
		}
		/** A ticket refused by the access check, and no command on `host`. */
		async function refused(
			hub: TestHub,
			host: LogHost,
			machine: string,
			ticket: string,
			expected: [number, string] = [401, "TICKET_INVALID"],
		) {
			const before = host.exports.length;
			const response = await use(hub, machine, ticket);
			expect([response.statusCode, response.json().error]).toEqual(expected);
			expect(response.json().message).toEqual(expect.any(String));
			expect(host.exports).toHaveLength(before);
		}

		it("opens one download, of one machine, for a minute", async () => {
			const { hub, host, entry } = await withHost();
			hubFiles({ "hub.jsonl": "now\n" });
			const ticket = await ask(hub, entry.id);
			await refused(hub, host, "local", ticket);
			const other = await connected(hub, "other", host);
			await refused(hub, host, other.id, ticket);
			const response = await use(hub, entry.id, ticket);
			expect(readZip(response.rawPayload)).toEqual({ [DAILY]: "daily\n" });
			expect(response.headers["cache-control"]).toBe("no-store");
			await refused(hub, host, entry.id, ticket);
			const bearer = { authorization: `Bearer ${TOKEN}` };
			const again = await use(hub, entry.id, ticket, bearer);
			expect(readZip(again.rawPayload)).toEqual({ [DAILY]: "daily\n" });
			expect(again.headers["cache-control"]).toBe("no-store");
			for (const [method, url] of [
				["GET", contentUrl(entry.id)],
				["POST", ticketUrl(entry.id)],
				["GET", contentUrl("local")],
			] as const) {
				const nobody = await hub.server.inject({ method, url });
				expect(nobody.statusCode, url).toBe(401);
				expect(nobody.json(), url).toMatchObject({
					error: expect.any(String),
					message: expect.any(String),
				});
			}

			const local = await ask(hub, "local");
			expect(readZip((await use(hub, "local", local)).rawPayload)).toEqual({
				"hub.jsonl": "now\n",
			});

			setClock("2026-12-23T10:00:00.000Z");
			const intime = await ask(hub, "local");
			const late = await ask(hub, "local");
			vi.setSystemTime("2026-12-23T10:00:59.900Z");
			expect((await use(hub, "local", intime)).statusCode).toBe(200);
			vi.setSystemTime("2026-12-23T10:01:00.000Z");
			await refused(hub, host, "local", late);
		});

		it("is worth what its token is worth when it is used", async () => {
			const { hub, host, entry } = await withHost();
			const revoked = createToken(home.dbs.meta, { label: "one", expiresAt: null });
			const ticket = await ask(hub, entry.id, revoked.token);
			revokeToken(home.dbs.meta, revoked.id);
			await refused(hub, host, entry.id, ticket);

			const device = createToken(home.dbs.meta, { label: "two", expiresAt: null });
			const soon = await ask(hub, entry.id, device.token);
			home.dbs.meta
				.prepare("UPDATE auth_tokens SET expires_at = ? WHERE id = ?")
				.run(new Date(Date.now() - 1_000).toISOString(), device.id);
			await refused(hub, host, entry.id, soon);

			const third = createToken(home.dbs.meta, { label: "three", expiresAt: null });
			const paired = await ask(hub, entry.id, third.token);
			const primary = await ask(hub, entry.id);
			const prepare = home.dbs.meta.prepare.bind(home.dbs.meta);
			const outage = vi.spyOn(home.dbs.meta, "prepare").mockImplementation(((sql: string) => {
				if (sql.includes("FROM auth_tokens")) throw new Error("database is locked");
				return prepare(sql);
			}) as typeof home.dbs.meta.prepare);
			await refused(hub, host, entry.id, paired, [503, "AUTH_UNAVAILABLE"]);
			const served = await use(hub, entry.id, primary);
			outage.mockRestore();
			expect(readZip(served.rawPayload)).toEqual({ [DAILY]: "daily\n" });
		});

		it("with no store at all: the token first, then the logs that need none", async () => {
			const { hub, host, entry } = await withHost();
			hubFiles({ "hub.jsonl": "now\n" });
			const device = createToken(home.dbs.meta, { label: "one", expiresAt: null });
			const paired = await ask(hub, entry.id, device.token);
			const outage = vi.spyOn(home.dbs.meta, "prepare").mockImplementation(() => {
				throw new Error("database is locked");
			});
			try {
				await refused(hub, host, entry.id, paired, [503, "AUTH_UNAVAILABLE"]);
				expect(await archive(hub, "local")).toEqual({ "hub.jsonl": "now\n" });
				const remote = await hub.request("GET", contentUrl(entry.id));
				expect([remote.statusCode, code(remote)]).toEqual([502, "LOGS_UNREADABLE"]);
			} finally {
				outage.mockRestore();
			}
		});

		it("lets a request go on once its token is revoked", async () => {
			let held: ServerChannel | undefined;
			let holds = false;
			const { hub, host, entry } = await hubWithHost({
				export: (stream) => {
					held = stream;
					return holds;
				},
			});
			host.write({ [DAILY]: "daily\n" });
			const device = createToken(home.dbs.meta, { label: "one", expiresAt: null });
			const ticket = await ask(hub, entry.id, device.token);
			held = undefined;
			holds = true;
			const answer = use(hub, entry.id, ticket).then((response) => response);
			await until("the command", () => held !== undefined);
			revokeToken(home.dbs.meta, device.id);
			(held as ServerChannel | undefined)?.end(exportOf([[DAILY, "held\n"]]));
			expect(readZip((await answer).rawPayload)).toEqual({ [DAILY]: "held\n" });
		});

		it("settles nothing about the host", async () => {
			const { hub, host, entry } = await withHost();
			const ticket = await ask(hub, entry.id);
			const gone = await ask(hub, entry.id);
			await hub.request("POST", `/api/hosts/${entry.id}/disconnect`);
			const response = await use(hub, entry.id, ticket);
			expect([response.statusCode, code(response)]).toEqual([409, "HOST_NOT_CONNECTED"]);
			const deleted = await hub.request("DELETE", `/api/hosts/${entry.id}`);
			expect(deleted.statusCode, deleted.body).toBeLessThan(300);
			await refused(hub, host, entry.id, gone);
		});

		it("is no file's ticket, for one host too", async () => {
			fs.writeFileSync(home.configFile, "[experimental]\nfile_transfer = true\n");
			const { hub, host, entry } = await withHost();
			const base = `/api/hosts/${entry.id}/files`;
			const file = await hub.request("POST", `${base}/content-ticket`, {
				path: path.join(host.logsDir, DAILY),
			});
			expect(file.statusCode, file.body).toBe(200);
			await refused(hub, host, entry.id, file.json().ticket);
			const ticket = await ask(hub, entry.id);
			const before = host.server.execCommands.length;
			const crossed = await hub.server.inject({
				method: "GET",
				url: `${base}/content?ticket=${ticket}`,
			});
			expect([crossed.statusCode, crossed.json().error]).toEqual([401, "TICKET_INVALID"]);
			expect(host.server.execCommands).toHaveLength(before);
		});

		it("is no file's ticket, and is counted apart from them", async () => {
			// The files' routes are there only with the setting; the logs' own without it.
			fs.writeFileSync(home.configFile, "[experimental]\nfile_transfer = true\n");
			const hub = await home.start();
			hubFiles({ "hub.jsonl": "now\n" });
			const file = path.join(home.dir, "file.txt");
			fs.writeFileSync(file, "a file");
			const base = `/api/hosts/${hub.localHostId}/files`;
			const askFile = async (): Promise<string> => {
				const response = await hub.request("POST", `${base}/content-ticket`, { path: file });
				expect(response.statusCode, response.body).toBe(200);
				return response.json().ticket;
			};
			const useFile = (ticket: string) =>
				hub.server.inject({ method: "GET", url: `${base}/content?ticket=${ticket}` });
			expect((await use(hub, "local", await askFile())).statusCode).toBe(401);
			const crossed = await useFile(await ask(hub, "local"));
			expect([crossed.statusCode, crossed.json().error]).toEqual([401, "TICKET_INVALID"]);

			const oldFile = await askFile();
			const logs: string[] = [];
			for (let index = 0; index < 32; index++) logs.push(await ask(hub, "local"));
			expect((await useFile(oldFile)).body).toBe("a file");
			for (let index = 0; index < 32; index++) await askFile();
			expect((await use(hub, "local", logs[0] as string)).statusCode).toBe(200);
			// 32 of one kind: a new one drops the oldest.
			for (let index = 0; index < 2; index++) logs.push(await ask(hub, "local"));
			expect((await use(hub, "local", logs[1] as string)).statusCode).toBe(401);
		});
	});
});
