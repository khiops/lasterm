import net from "node:net";
import { encodeFrame, generateId, PROTOCOL_VERSION, type ProtocolMessage } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubLogger } from "../logging/hub-logger.js";
import {
	type AgentEnd,
	type AgentOptions,
	advance,
	type DetailLine,
	type FakeAgent,
	HubHome,
	localDaemon,
	pause,
	type SshHost,
	setClock,
	sshHost,
	type TestHub,
	until,
	type Window,
} from "../logging/log-detail.fixture.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { AgentConnectionManager } from "./agent-connection-manager.js";
import { LastermAgent } from "./lasterm-agent.js";
import { getTestSocketPath } from "./test-socket-path.js";

// The remote host already has its agent.
vi.mock("./agent-deployer.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./agent-deployer.js")>()),
	deployAgentIfNeeded: vi.fn().mockResolvedValue({
		deployed: false,
		remoteMatchesHubVersionCache: false,
		remotePath: "lasterm-agent",
		os: null,
		arch: null,
	}),
}));
// The hub wants its agent's executable to exist even when a daemon answers.
vi.mock("./agent-launcher.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./agent-launcher.js")>();
	return {
		...actual,
		connectOrLaunch: ((socket, config, _path, ...rest) =>
			actual.connectOrLaunch(
				socket,
				config,
				process.execPath,
				...rest,
			)) as typeof actual.connectOrLaunch,
	};
});

const TEST_TIMEOUT = 10_000;

// ─── Mock daemon helpers ─────────────────────────────────────────────────────

interface MockDaemon {
	server: net.Server;
	connections: net.Socket[];
}

/**
 * Create a mock agent daemon on UDS that speaks the lasterm protocol.
 * On each connection: sends HELLO, optional AGENT_CHANNEL_STATE messages,
 * then CHANNEL_STATE_END.
 *
 * Returns the server + list of connected sockets.
 * All sockets get an error handler to suppress ECONNRESET during cleanup.
 */
function createMockDaemon(
	socketPath: string,
	channels: Array<{ channelId: string; title: string; pid: number; alive: boolean }> = [],
): Promise<MockDaemon> {
	return new Promise((resolve) => {
		const connections: net.Socket[] = [];

		const server = net.createServer((socket) => {
			connections.push(socket);
			socket.on("error", () => {}); // suppress ECONNRESET

			const hello = encodeFrame({
				type: "HELLO",
				version: PROTOCOL_VERSION,
				agentVersion: "0.1.0",
				capabilities: ["multiplex", "resize", "snapshot"],
			});
			socket.write(Buffer.from(hello));

			for (const ch of channels) {
				const stateMsg = encodeFrame({
					type: "AGENT_CHANNEL_STATE",
					channelId: ch.channelId,
					title: ch.title,
					pid: ch.pid,
					alive: ch.alive,
				});
				socket.write(Buffer.from(stateMsg));
			}

			const end = encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 });
			socket.write(Buffer.from(end));
		});

		server.listen(socketPath, () => resolve({ server, connections }));
	});
}

/** Close a net.Server and wait for "close". */
function closeServer(server: net.Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
	});
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("Daemon integration", () => {
	let tmpDir: string;
	let socketPath: string;
	let daemon: MockDaemon | null = null;
	let agent: LastermAgent | null = null;

	beforeEach(async () => {
		tmpDir = makeTempDir("lasterm-daemon-int-");
		socketPath = getTestSocketPath();
	});

	afterEach(async () => {
		agent?.close();
		agent = null;
		if (daemon) {
			for (const conn of daemon.connections) {
				conn.destroy();
			}
			await closeServer(daemon.server);
			daemon = null;
		}
		await removeTempDir(tmpDir);
	});

	// ── Basic connection ─────────────────────────────────────────────────────

	describe("Given a daemon agent listening on UDS", () => {
		it(
			"LastermAgent connects and receives HELLO",
			async () => {
				daemon = await createMockDaemon(socketPath);

				agent = await LastermAgent.connectLocal(socketPath);

				expect(agent).toBeInstanceOf(LastermAgent);
				expect(agent.connected).toBe(true);
			},
			TEST_TIMEOUT,
		);

		it(
			"waitForChannelState returns empty array for new daemon",
			async () => {
				daemon = await createMockDaemon(socketPath);

				agent = await LastermAgent.connectLocal(socketPath);
				const states = await agent.waitForChannelState();

				expect(states).toEqual([]);
			},
			TEST_TIMEOUT,
		);
	});

	// ── Daemon with existing channels ────────────────────────────────────────

	describe("Given a daemon with existing channels", () => {
		it(
			"waitForChannelState returns channel state list",
			async () => {
				const channels = [
					{ channelId: "ch-aaa", title: "Terminal 1", pid: 1001, alive: true },
					{ channelId: "ch-bbb", title: "Build", pid: 2002, alive: true },
					{ channelId: "ch-ccc", title: "Exited", pid: 3003, alive: false },
				];

				daemon = await createMockDaemon(socketPath, channels);

				agent = await LastermAgent.connectLocal(socketPath);
				const states = await agent.waitForChannelState();

				expect(states).toHaveLength(3);
				expect(states[0]).toMatchObject({
					type: "AGENT_CHANNEL_STATE",
					channelId: "ch-aaa",
					alive: true,
				});
				expect(states[1]).toMatchObject({
					type: "AGENT_CHANNEL_STATE",
					channelId: "ch-bbb",
					alive: true,
				});
				expect(states[2]).toMatchObject({
					type: "AGENT_CHANNEL_STATE",
					channelId: "ch-ccc",
					alive: false,
				});
			},
			TEST_TIMEOUT,
		);
	});

	// ── Disconnect and reconnect ─────────────────────────────────────────────

	describe("Given hub disconnects and reconnects", () => {
		it(
			"second connection receives new HELLO + channel state",
			async () => {
				const channels = [{ channelId: "ch-111", title: "Shell", pid: 4001, alive: true }];

				daemon = await createMockDaemon(socketPath, channels);

				// First connection
				const agent1 = await LastermAgent.connectLocal(socketPath);
				const states1 = await agent1.waitForChannelState();
				expect(states1).toHaveLength(1);

				// Disconnect first client
				const closePromise = new Promise<void>((resolve) => {
					agent1.once("close", () => resolve());
				});
				agent1.close();
				await closePromise;

				// Second connection — daemon still running
				agent = await LastermAgent.connectLocal(socketPath);
				expect(agent.connected).toBe(true);

				const states2 = await agent.waitForChannelState();
				expect(states2).toHaveLength(1);
				expect(states2[0]).toMatchObject({
					type: "AGENT_CHANNEL_STATE",
					channelId: "ch-111",
					alive: true,
				});
			},
			TEST_TIMEOUT,
		);

		it(
			"buffered output is flushed after reconnect",
			async () => {
				// Custom daemon that sends OUTPUT after CHANNEL_STATE_END on 2nd connection
				const connections: net.Socket[] = [];
				let connectionCount = 0;
				const bufferedData = Buffer.from("buffered output data");

				const server = net.createServer((socket) => {
					connections.push(socket);
					socket.on("error", () => {});
					connectionCount++;

					// Always send HELLO + CHANNEL_STATE_END
					socket.write(
						Buffer.from(
							encodeFrame({
								type: "HELLO",
								version: PROTOCOL_VERSION,
								agentVersion: "0.1.0",
								capabilities: ["multiplex", "resize", "snapshot"],
							}),
						),
					);

					socket.write(
						Buffer.from(
							encodeFrame({
								type: "AGENT_CHANNEL_STATE",
								channelId: "ch-buf",
								title: "Buffered",
								pid: 5001,
								alive: true,
							}),
						),
					);

					socket.write(
						Buffer.from(encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 })),
					);

					// On second connection, send buffered OUTPUT after a small delay
					// (simulates real agent flushing buffer after handshake completes)
					if (connectionCount >= 2) {
						setTimeout(() => {
							socket.write(
								Buffer.from(
									encodeFrame({
										type: "OUTPUT",
										channelId: "ch-buf",
										seq: 1,
										ts: new Date().toISOString(),
										data: new Uint8Array(bufferedData),
									}),
								),
							);
						}, 50);
					}
				});

				await new Promise<void>((resolve) => {
					server.listen(socketPath, () => resolve());
				});

				daemon = { server, connections };

				// First connection — no OUTPUT expected beyond handshake
				const agent1 = await LastermAgent.connectLocal(socketPath);
				await agent1.waitForChannelState();

				// Disconnect
				const closePromise = new Promise<void>((resolve) => {
					agent1.once("close", () => resolve());
				});
				agent1.close();
				await closePromise;

				// Second connection — should receive buffered OUTPUT
				agent = await LastermAgent.connectLocal(socketPath);
				await agent.waitForChannelState();

				const outputMsg = await new Promise<ProtocolMessage>((resolve) => {
					agent?.on("message", (msg: ProtocolMessage) => {
						if (msg.type === "OUTPUT") {
							resolve(msg);
						}
					});
				});

				expect(outputMsg.type).toBe("OUTPUT");
				if (outputMsg.type === "OUTPUT") {
					expect(outputMsg.channelId).toBe("ch-buf");
					// Verify the data is present (exact comparison depends on codec round-trip)
					expect(outputMsg.data).toBeDefined();
					expect(outputMsg.data.length).toBe(bufferedData.length);
				}
			},
			TEST_TIMEOUT,
		);
	});

	// ── Daemon dies ──────────────────────────────────────────────────────────

	describe("Given a daemon that dies", () => {
		it(
			"LastermAgent emits close event",
			async () => {
				daemon = await createMockDaemon(socketPath);

				agent = await LastermAgent.connectLocal(socketPath);
				expect(agent.connected).toBe(true);

				const closePromise = new Promise<void>((resolve) => {
					agent?.once("close", () => resolve());
				});

				// Kill the daemon server + destroy all connections (simulates daemon death)
				for (const conn of daemon.connections) {
					conn.destroy();
				}
				await closeServer(daemon.server);
				daemon = null; // Prevent afterEach double-close

				await closePromise;

				expect(agent.connected).toBe(false);
			},
			TEST_TIMEOUT,
		);
	});
});

// ─── Detailed logging (#1339) ────────────────────────────────────────────────

const ON_AT = "2026-12-23T04:11:20.000Z";
const TRACE = '[logging]\nlevel = "trace"\n';

describe("the hub's detailed logging", () => {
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

	interface Bench {
		home: HubHome;
		hub: TestHub;
		window: Window;
		end: AgentEnd;
		agent: FakeAgent;
		/** The host as the page names it, and as the detail does. */
		hostId: string;
		machine: string;
		drop: () => void;
	}

	/** `verbose`: its usual log is at its most detailed, on its own output. */
	async function local(options: AgentOptions = {}, config = "", verbose = false): Promise<Bench> {
		const end = await localDaemon(options);
		cleanups.push(() => end.close());
		const home = new HubHome(`[agent]\nsocket_path = '${end.path}'\n${config}`);
		cleanups.push(() => home.close());
		const hubLogger = new HubLogger(home.logsDir, {
			level: "trace",
			format: "jsonl",
			output: "stderr",
			maxAgeDays: 30,
			maxSizeMb: 50,
		});
		const hub = await home.start(verbose ? { hubLogger } : {});
		const window = await hub.window();
		await window.spawn(home.localHostId);
		const agent = end.agents.at(-1) as FakeAgent;
		const drop = () => end.agents.at(-1)?.stream.destroy();
		return { home, hub, window, end, agent, hostId: home.localHostId, machine: "local", drop };
	}

	async function remote(options: AgentOptions = {}, config = ""): Promise<Bench> {
		const end = await sshHost(options);
		cleanups.push(() => end.close());
		const home = new HubHome(config);
		cleanups.push(() => home.close());
		const hub = await home.start();
		const host = await hub.addHost("box", end.port);
		const agent = await hub.connect(host, end);
		const window = await hub.window();
		const drop = () => end.drop();
		return { home, hub, window, end, agent, hostId: host.id, machine: host.id, drop };
	}

	const counts = (home: HubHome, type: string): DetailLine[] =>
		home.lines().filter((line) => line.type === type && line.msg.startsWith("messages "));
	const total = (lines: DetailLine[], field: string): number =>
		lines.reduce((sum, line) => sum + (line[field] as number), 0);
	const heard = ({ window }: Bench, type: string): number =>
		window.heard.filter((message) => message.type === type).length;

	/**
	 * The detail is written in the background, in order: once a line queued now is
	 * in the file, all those queued before it that could be written are. The line
	 * is for a message the agent sends of a type the hub does not know, listed as
	 * `other`, with a channel id of its own. Gives that id.
	 */
	async function written({ home, agent }: Pick<Bench, "home" | "agent">): Promise<string> {
		const channelId = generateId();
		agent.send({ type: "SPEC_MARK", channelId } as unknown as ProtocolMessage);
		await until("the detail written", () =>
			home.lines().some((line) => line.channelId === channelId),
		);
		return channelId;
	}

	// #1415. Mutation caught: the hub's own close of its agent taken for a loss,
	// which connected again to the daemon from a hub that had stopped.
	describe("a hub that stops", () => {
		it("does not connect to its agent again", async () => {
			const it = await local();
			// Called as the hub hears the close, before anything it awaits.
			const attaching = vi.spyOn(
				AgentConnectionManager.prototype as unknown as { attachDaemon: () => Promise<unknown> },
				"attachDaemon",
			);
			await it.hub.stop();
			expect(attaching).not.toHaveBeenCalled();
			await until("the close of its connection", () => it.agent.closed);
			expect(it.end.agents).toHaveLength(1);
		});

		// Mutation caught: that failure closing the session, on a database already
		// closed in a real stop, or else losing its terminals for the next hub.
		it("leaves its session and terminals as they are when a reconnection under way fails", async () => {
			const it = await local();
			// The daemon takes the next connection and never says what it holds.
			it.end.options = { answer: ({ type }) => type === "AUTH" };
			it.drop();
			const listed = vi.spyOn(LastermAgent.prototype, "waitForChannelState");
			await until("the reconnection", () => it.end.agents.length === 2);
			const again = it.end.agents[1] as FakeAgent;
			await until("its question", () => again.got.some(({ type }) => type === "AUTH"));
			await it.hub.stop();
			again.send({
				type: "AGENT_CHANNEL_STATE",
				channelId: generateId(),
				title: "sh",
				pid: 7,
				alive: true,
			} as ProtocolMessage);
			again.send({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 } as ProtocolMessage);
			// The hub has the list, and refuses it: not a list that never came.
			expect(await listed.mock.results.at(-1)?.value).toHaveLength(1);
			await until("its end", () => again.closed);
			await pause(50);
			const [session] = it.home.dal.listSessions(it.hostId);
			expect(session?.status).toBe("disconnected");
			expect(it.home.dal.listChannels(session?.id).map(({ status }) => status)).toEqual(["orphan"]);
			// Nor is what the daemon holds, unknown to a hub that forgot its own, ended.
			expect(again.got.filter(({ type }) => type === "DESTROY")).toEqual([]);
		});
	});

	describe("output is counted, not listed", () => {
		beforeEach(() => setClock(ON_AT));

		it.each([
			["local", local],
			["remote", remote],
		] as const)(
			"heavy output of a %s terminal: a line per 10 s at most, and exact counts",
			async (_, bench) => {
				const it = await bench();
				const { home, hub, agent, window, hostId, machine } = it;
				await hub.turn(machine, true);
				const channelId = await window.spawn(hostId);
				let frames = 0;
				for (let second = 0; second < 25; second += 1) {
					for (let i = 0; i < 40; i += 1) agent.output(channelId, "0123456789");
					frames += 40;
					await until("the output", () => heard(it, "OUTPUT") === frames);
					await advance(1_000);
				}
				// It has said some of it while the terminal still prints.
				await until("a first count", () => counts(home, "OUTPUT").length >= 1);
				agent.output(channelId, "€");
				agent.send({ type: "CHANNEL_EXIT", channelId, exitCode: 0 } as ProtocolMessage);
				await until("the last count", () => total(counts(home, "OUTPUT"), "count") >= 1_001);

				const lines = counts(home, "OUTPUT");
				expect(lines.length).toBeLessThanOrEqual(3);
				expect(total(lines, "count")).toBe(1_001);
				expect(total(lines, "bytes")).toBe(10_003);
				expect(lines.every((line) => line.channelId === channelId)).toBe(true);
				// Every one but the last comes 10 s after the one before.
				const times = [ON_AT, ...lines.slice(0, -1).map(({ ts }) => String(ts))].map(Date.parse);
				for (const [i, at] of times.slice(1).entries()) {
					expect(at - (times[i] as number)).toBeGreaterThanOrEqual(10_000);
				}
				// Asked for by the hub as output goes on, and counted too.
				const asked = agent.got.filter(({ type }) => type === "SNAPSHOT_REQ").length;
				expect(asked).toBeGreaterThan(0);
				await hub.turn(machine, false);
				await until("the snapshots", () => total(counts(home, "SNAPSHOT_REQ"), "count") === asked);
				expect(
					home.lines().filter((l) => l.type === "SNAPSHOT_REQ" && l.msg === "message sent"),
				).toEqual([]);
				expect(
					home.lines().filter((l) => l.type === "OUTPUT" && l.msg === "message received"),
				).toEqual([]);
			},
		);

		it("counts snapshots and resizes, those its full queue dropped included", async () => {
			const { home, hub, agent, window, hostId } = await local();
			const channelId = await window.spawn(hostId);
			await hub.turn("local", true);
			vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			agent.stream.pause();
			// More than a pipe or a socket takes by itself, then a queue's worth and 40.
			for (let i = 0; i < 32; i += 1) {
				window.send({ type: "INPUT", channelId, data: new Uint8Array(60_000) } as ProtocolMessage);
			}
			for (let i = 0; i < 1_040; i += 1) {
				window.send({ type: "RESIZE", channelId, cols: 80 + (i % 2), rows: 24 } as ProtocolMessage);
			}
			for (let i = 0; i < 3; i += 1) {
				agent.send({
					type: "SNAPSHOT_RES",
					channelId,
					snapshot: { serialized: "s", cols: 80, rows: 24, cursorX: 0, cursorY: 0 },
					lastSeq: 0,
				} as ProtocolMessage);
			}
			window.send({ type: "PING" } as ProtocolMessage);
			await until("all taken", () => window.heard.some(({ type }) => type === "PONG"));
			const mark = await written({ home, agent });
			await advance(11_000);
			await until("counts", () =>
				["SNAPSHOT_RES", "RESIZE"].every((type) => counts(home, type).length > 0),
			);
			expect(total(counts(home, "SNAPSHOT_RES"), "count")).toBe(3);
			expect(counts(home, "RESIZE")).toHaveLength(1);
			expect(total(counts(home, "RESIZE"), "count")).toBe(1_040);
			const listed = home.lines().filter((line) => line.msg === "message received");
			expect(listed).toEqual([expect.objectContaining({ type: "other", channelId: mark })]);
			agent.stream.resume();
			await until("the last resize", () =>
				agent.got.some((m) => m.type === "RESIZE" && (m as { cols: number }).cols === 81),
			);
			expect(agent.got.filter(({ type }) => type === "RESIZE").length).toBeLessThan(1_040);
		});

		it("turned off, then on again: the count so far, then nothing, then from zero", async () => {
			const it = await remote();
			const { home, hub, agent, window, hostId, machine } = it;
			const channelId = await window.spawn(hostId);
			await hub.turn(machine, true);
			for (let i = 0; i < 5; i += 1) agent.output(channelId, "abc");
			await until("five", () => heard(it, "OUTPUT") === 5);
			await hub.turn(machine, false);
			await until("the count", () => counts(home, "OUTPUT").length > 0);
			expect(counts(home, "OUTPUT")).toEqual([
				expect.objectContaining({ hostId, count: 5, bytes: 15 }),
			]);
			for (let i = 0; i < 7; i += 1) agent.output(channelId, "abc");
			await until("twelve", () => heard(it, "OUTPUT") === 12);
			await advance(11_000);
			expect(counts(home, "OUTPUT")).toHaveLength(1);

			await hub.turn(machine, true);
			for (let i = 0; i < 2; i += 1) agent.output(channelId, "abcd");
			await until("fourteen", () => heard(it, "OUTPUT") === 14);
			await hub.turn(machine, false);
			await until("the second", () => counts(home, "OUTPUT").length === 2);
			expect(counts(home, "OUTPUT")[1]).toMatchObject({ count: 2, bytes: 8 });
		});

		it("counts what a terminal printed while its hub was away", async () => {
			const it = await local();
			const { home, hub, window, end, hostId } = it;
			const channelId = await window.spawn(hostId);
			await hub.turn("local", true);
			end.options = {
				held: [channelId],
				answer: (message, agent) => {
					if (message.type === "AUTH") {
						for (let i = 0; i < 4; i += 1) agent.output(channelId, "away");
					}
					return false;
				},
			};
			it.drop();
			for (let i = 0; i < 60 && end.agents.length < 2; i += 1) await advance(1_000);
			await until(
				"what it printed",
				() => counts(home, "OUTPUT").length > 0 || heard(it, "OUTPUT") === 4,
			);
			await hub.turn("local", false);
			await until("its count", () => counts(home, "OUTPUT").length > 0);
			expect(counts(home, "OUTPUT")).toEqual([
				expect.objectContaining({ channelId, count: 4, bytes: 16 }),
			]);
		});

		it("the connection closing writes the count so far", async () => {
			const it = await remote();
			const { home, hub, agent, window, hostId, machine } = it;
			const channelId = await window.spawn(hostId);
			await hub.turn(machine, true);
			for (let i = 0; i < 5; i += 1) agent.output(channelId, "abc");
			await until("five", () => heard(it, "OUTPUT") === 5);
			it.drop();
			await until("the count", () => counts(home, "OUTPUT").length === 1);
			expect(counts(home, "OUTPUT")[0]).toMatchObject({ count: 5, bytes: 15 });
			expect(home.lines().some(({ step }) => step === "closed")).toBe(true);
		});
	});

	describe("typing leaves one line, not one per key", () => {
		beforeEach(() => setClock(ON_AT));
		const typing = (home: HubHome): DetailLine[] =>
			home.lines().filter(({ type }) => /^(INPUT|PASTE)/.test(String(type)));
		const key = (channelId: string, text = "k"): ProtocolMessage =>
			({ type: "INPUT", channelId, data: new TextEncoder().encode(text) }) as ProtocolMessage;
		const keys = (agent: FakeAgent): number =>
			agent.got.filter((message) => message.type === "INPUT").length;
		const only = (type: string, channelId: string, way = "sent") => ({
			ts: expect.any(String),
			lvl: "debug",
			msg: `message ${way}`,
			type,
			channelId,
		});

		it("one per 10 s, across an off and an on, without a number or a size", async () => {
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const { home, hub, agent, window, hostId } = await local({}, "", true);
			const channelId = await window.spawn(hostId);
			await hub.turn("local", true);
			expect(stderr).toHaveBeenCalled();
			stderr.mockClear();
			for (let i = 0; i < 20; i += 1) window.send(key(channelId));
			await until("20 keys", () => keys(agent) === 20);
			// The usual log at its most detailed has nothing of them.
			expect(stderr.mock.calls).toEqual([]);
			await hub.turn("local", false);
			await hub.turn("local", true);
			window.send(key(channelId));
			await until("21 keys", () => keys(agent) === 21);
			await written({ home, agent });
			expect(typing(home)).toEqual([only("INPUT", channelId)]);

			await advance(10_100);
			window.send(key(channelId));
			window.send(key(channelId));
			await until("23 keys", () => keys(agent) === 23);
			await written({ home, agent });
			await hub.turn("local", false);
			// Files are written in order: after this mark, a line the off added is there.
			await hub.turn("local", true);
			await written({ home, agent });
			expect(typing(home)).toEqual([only("INPUT", channelId), only("INPUT", channelId)]);
		});

		it("a pasted and cancelled text: one line per type", async () => {
			const { home, hub, agent, window, hostId } = await local({
				capabilities: ["multiplex", "resize", "snapshot", "log-detail", "paste-stream"],
				answer: (message, agent) => {
					if (message.type === "PASTE") {
						const { channelId, pasteId, seq } = message;
						agent.send({ type: "PASTE_ACK", channelId, pasteId, seq });
					}
					if (message.type === "PASTE_CANCEL") {
						const { channelId, pasteId } = message;
						const reason = "cancelled" as const;
						agent.send({ type: "PASTE_CLOSED", channelId, pasteId, reason, written: 24 });
					}
					return false;
				},
			});
			const channelId = await window.spawn(hostId);
			await hub.turn("local", true);
			for (let pasteId = 1; pasteId <= 2; pasteId += 1) {
				for (let seq = 0; seq < 4; seq += 1) {
					window.send({
						type: "PASTE",
						channelId,
						pasteId,
						seq,
						data: new TextEncoder().encode("pasted"),
						last: false,
					});
				}
				window.send({ type: "PASTE_CANCEL", channelId, pasteId });
			}
			await until(
				"both cancelled",
				() => agent.got.filter(({ type }) => type === "PASTE_CANCEL").length === 2,
			);
			await written({ home, agent });
			expect(typing(home).sort((a, b) => (String(a.type) < String(b.type) ? -1 : 1))).toEqual([
				only("PASTE", channelId),
				only("PASTE_ACK", channelId, "received"),
				only("PASTE_CANCEL", channelId),
				only("PASTE_CLOSED", channelId, "received"),
			]);
		});

		it.each(["INPUT_DROPPED", "CHANNEL_NOT_FOUND"])(
			"keys refused with %s: one line of the refusal",
			async (code) => {
				const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
				const answer: AgentOptions["answer"] = (message, agent) => {
					if (message.type !== "INPUT") return false;
					const { channelId } = message;
					agent.send({ type: "ERROR", code, message: "no", channelId } as ProtocolMessage);
					return true;
				};
				const { home, hub, agent, window, hostId } = await local({ answer }, "", true);
				const channelId = await window.spawn(hostId);
				await hub.turn("local", true);
				stderr.mockClear();
				for (let i = 0; i < 21; i += 1) window.send(key(channelId));
				await until("21 keys", () => keys(agent) === 21);
				await written({ home, agent });
				expect(home.lines().filter(({ type }) => type === "ERROR")).toEqual([
					{ ...only("ERROR", channelId, "received"), code },
				]);
				// The usual log, at its most detailed here, has its line for the mark alone.
				const said = stderr.mock.calls.map(([text]) => String(text)).join("");
				expect(
					said
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line)),
				).toEqual([
					{
						ts: expect.any(String),
						lvl: "debug",
						msg: "lasterm-agent: received message",
						connId: expect.any(Number),
						messageType: "SPEC_MARK",
					},
				]);
			},
		);

		it("a terminal that is gone, said to a request, is listed each time", async () => {
			const { home, hub, agent, window, hostId } = await local();
			const channelId = await window.spawn(hostId);
			await hub.turn("local", true);
			const requests = [generateId(), generateId()];
			for (const requestId of requests) {
				agent.send({
					type: "ERROR",
					code: "CHANNEL_NOT_FOUND",
					message: "no",
					channelId,
					requestId,
				} as ProtocolMessage);
			}
			const errors = () => home.lines().filter(({ type }) => type === "ERROR");
			await until("both", () => errors().length === 2);
			expect(errors().map(({ requestId }) => requestId)).toEqual(requests);
		});

		it("20 keys to a queue that is full: one line on the hub's own output", async () => {
			const { home, hub, agent, window, hostId } = await local();
			const channelId = await window.spawn(hostId);
			await hub.turn("local", true);
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			agent.stream.pause();
			// More than a pipe or a socket takes by itself, then a queue's worth and 20.
			for (let i = 0; i < 32; i += 1) window.send(key(channelId, "f".repeat(60_000)));
			for (let i = 0; i < 1_020; i += 1) window.send(key(channelId));
			window.send({ type: "PING" } as ProtocolMessage);
			await until("all taken", () => window.heard.some(({ type }) => type === "PONG"));
			await written({ home, agent });
			const said = stderr.mock.calls.map(([text]) => String(text));
			expect(said.filter((text) => text.includes("send queue"))).toHaveLength(1);
			expect(typing(home)).toHaveLength(1);
			expect(
				home.lines().filter(({ msg }) => msg === "send queue full, dropping messages"),
			).toHaveLength(1);

			// Once it has emptied, the next time is said too.
			agent.stream.resume();
			window.send(key(channelId, "caught up"));
			await until("all of them", () => {
				const last = agent.got.at(-1) as { data?: Uint8Array } | undefined;
				return last?.data?.byteLength === 9;
			});
			agent.stream.pause();
			for (let i = 0; i < 32; i += 1) window.send(key(channelId, "f".repeat(60_000)));
			for (let i = 0; i < 1_020; i += 1) window.send(key(channelId));
			await until(
				"it is said again",
				() => home.lines().filter(({ msg }) => msg.startsWith("send queue full")).length === 2,
			);
			agent.stream.resume();
		});
	});

	describe("a warning of the hub, with no log given to it", () => {
		it("a recording that fails: on its output, and in the detail of its machine", async () => {
			const { home, hub, window, agent, hostId } = await remote();
			const channelId = await window.spawn(hostId);
			await hub.turn(hostId, true);
			const started = await hub.request("POST", `/api/channels/${channelId}/recording`);
			expect(started.statusCode).toBe(201);
			home.dbs.spool.exec("ALTER TABLE recordings RENAME TO recordings_away");
			agent.send({ type: "CHANNEL_EXIT", channelId, exitCode: 0 } as ProtocolMessage);
			const said = () => home.lines().filter(({ msg }) => msg === "recording operation failed");
			await until("the line", () => said().length > 0);
			expect(said()[0]).toEqual({
				ts: expect.any(String),
				lvl: "warn",
				msg: "recording operation failed",
				hostId,
				channelId,
			});
			expect(vi.mocked(console.warn).mock.calls.map(([text]) => String(text))).toContainEqual(
				expect.stringContaining(`for channel ${channelId}`),
			);
		});

		it("a recording that a hub that died left open: said by the next one, as its own", async () => {
			const { home, hub, window, hostId } = await remote();
			await hub.turn("local", true);
			const channelId = await window.spawn(hostId);
			const started = await hub.request("POST", `/api/channels/${channelId}/recording`);
			expect(started.statusCode).toBe(201);
			await home.start();
			const said = () => home.lines().filter(({ msg }) => msg === "recordings left open ended");
			await until("the line", () => said().length > 0);
			expect(said()).toEqual([
				{ ts: expect.any(String), lvl: "info", msg: "recordings left open ended" },
			]);
		});

		it("a HELLO whose shells are not a list stops nothing", async () => {
			const { hub } = await local({ availableShells: 7 as never }, "", true);
			expect(await hub.machine("local")).toMatchObject({ agentConnected: true });
		});

		it("a broken frame of the local agent: on its output, and why it failed", async () => {
			const { home, hub, agent } = await local();
			await hub.turn("local", true);
			agent.stream.write(Buffer.from([0xff, 0xff, 0xff, 0x7f, 0]));
			await until("the failure", () => home.lines().some(({ step }) => step === "failed"));
			expect(home.lines().find(({ step }) => step === "failed")).toMatchObject({
				category: "malformed_frame",
			});
			const printed = [console.warn, console.error].flatMap((method) =>
				vi.mocked(method).mock.calls.map(([text]) => String(text)),
			);
			expect(printed).toContainEqual(expect.stringContaining("closing the connection"));
		});

		it("a lost local agent: its category, and its counts as its last lines", async () => {
			const connect = vi.spyOn(LastermAgent, "connectLocal");
			const { home, hub, agent, window, hostId } = await local();
			await hub.turn("local", true);
			agent.output(await window.spawn(hostId), "12345");
			await until("the output", () => window.heard.some(({ type }) => type === "OUTPUT"));
			const lost = (await connect.mock.results.at(-1)?.value) as unknown as {
				socket: net.Socket;
				detail: { number: number };
			};
			const connection = lost.detail.number;
			const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
			lost.socket.destroy(reset);
			const ofIt = () => home.lines().filter((line) => line.connection === connection);
			await until("the count", () => ofIt().some(({ type }) => type === "OUTPUT"));
			const at = ofIt().findIndex(({ step }) => step === "failed" || step === "closed");
			expect(ofIt()[at]).toMatchObject({ lvl: "warn", step: "failed", category: "network" });
			const after = ofIt().slice(at + 1);
			expect(after).toContainEqual(expect.objectContaining({ type: "OUTPUT", bytes: 5 }));
			expect(after.map(({ msg }) => /^messages (sent|received)$/.test(msg))).not.toContain(false);
			expect(home.lines().map(({ msg }) => msg)).not.toContainEqual(
				expect.stringMatching(/agent (closed|error)$/),
			);
		});

		it("a message whose sizes are not numbers stops nothing", async () => {
			const { home, hub, agent } = await local();
			await hub.turn("local", true);
			const cols = { valueOf: 1, toString: 1 };
			agent.send({ type: "SPAWN", cols, rows: cols } as unknown as ProtocolMessage);
			const line = () =>
				home.lines().find(({ msg, type }) => /received/.test(msg) && type === "SPAWN");
			await until("its line", () => line() !== undefined);
			expect(line()).toMatchObject({ cols: 0, rows: 0 });
			expect(agent.closed).toBe(false);
		});

		it("a terminal that has ended: the line still says whose it was", async () => {
			const { home, hub, window, agent, hostId } = await remote();
			const channelId = await window.spawn(hostId);
			await hub.turn(hostId, true);
			agent.send({ type: "CHANNEL_EXIT", channelId, exitCode: 0 } as ProtocolMessage);
			await until("its end", () =>
				window.heard.some(
					(message) => message.type === "CHANNEL_STATE" && message.status === "dead",
				),
			);
			await hub.stop();
			const next = await home.start();
			const later = await next.window();
			home.dbs.spool.exec("ALTER TABLE chunks RENAME TO chunks_away");
			later.send({ type: "ATTACH", channelId, cols: 80, rows: 24 } as unknown as ProtocolMessage);
			const said = () =>
				home.lines().filter(({ msg }) => msg.startsWith("could not read an ended"));
			await until("the line", () => said().length > 0);
			expect(said()[0]).toEqual({
				ts: expect.any(String),
				lvl: "warn",
				msg: "could not read an ended terminal's last output",
				hostId,
				channelId,
			});
		});

		it("a host changed into a local one: what fails there next is of this computer", async () => {
			const { home, hub, window, end } = await local();
			const host = await hub.addHost("box");
			const change = await hub.request("PUT", `/api/hosts/${host.id}`, { type: "local" });
			expect(change.statusCode).toBe(200);
			await hub.turn("local", true);
			end.options.answer = (message, agent) => {
				if (message.type !== "SPAWN") return false;
				const { requestId } = message as { requestId: string };
				const code = "PTY_SPAWN_FAILED";
				agent.send({ type: "SPAWN_ERR", requestId, code, message: "no" } as ProtocolMessage);
				return true;
			};
			await expect(window.spawn(host.id)).rejects.toThrow("not started");
			const said = () => home.lines().filter(({ msg }) => msg.endsWith("SPAWN_ERR received"));
			await until("the line", () => said().length > 0);
			expect(said()).toEqual([
				{ ts: expect.any(String), lvl: "warn", msg: "channel-lifecycle: SPAWN_ERR received" },
			]);
		});

		it("a lost network: its category, and not only that it closed", async () => {
			const { home, hub, end, hostId } = await remote();
			await hub.turn(hostId, true);
			(end as SshHost).cut();
			await until("the end", () =>
				home.lines().some(({ step }) => step === "failed" || step === "closed"),
			);
			expect(home.lines().find(({ step }) => step === "failed" || step === "closed")).toMatchObject(
				{ lvl: "warn", step: "failed", category: "network" },
			);
		});
	});

	describe("no content in the most detailed log", () => {
		const MARKS = {
			argument: "mk-argument-4242",
			cwd: "mk-cwd-4242",
			envName: "MK_ENVNAME_4242",
			envValue: "mk-envvalue-4242",
			secret: "mk-secret-4242",
			title: "mk-title-4242",
			process: "mk-process-4242",
			notification: "mk-notification-4242",
			reported: "mk-reported-4242",
			typed: "mk-typed-4242",
			pasted: "mk-pasted-4242",
			printed: "mk-printed-4242",
			failed: "mk-failed-4242",
			folder: "mk-folder-4242",
			windowsShell: "mk-winshell-4242",
			linuxShell: "mk-linshell-4242",
			errorCode: "MK_ERRORCODE_4242",
			errorText: "mk-errortext-4242",
			spawnText: "mk-spawntext-4242",
			logText: "mk-logtext-4242",
			logLevel: "mk-loglevel-4242",
			snapshot: "mk-snapshot-4242",
		};
		/** Every form a line could carry a text in. */
		const forms = (mark: string): string[] => {
			const bytes = [...new TextEncoder().encode(mark)];
			return [
				mark,
				bytes.join(","),
				bytes.map((byte, i) => `"${i}":${byte}`).join(","),
				Buffer.from(mark).toString("hex"),
				Buffer.from(mark).toString("base64").replace(/=+$/, "").slice(0, -1),
			];
		};
		const plain = (messages: ProtocolMessage[]): string =>
			JSON.stringify(messages, (_key, value) =>
				value instanceof Uint8Array ? new TextDecoder().decode(value) : value,
			);

		it.each([
			["local", local],
			["remote", remote],
		] as const)("of a %s host's connection", async (kind, bench) => {
			const said: ProtocolMessage[] = [];
			const it = await bench(
				{
					capabilities: ["multiplex", "resize", "snapshot", "log-detail", "paste-stream"],
					availableShells: [`C:\\${MARKS.windowsShell}\\pwsh.exe`, `/opt/${MARKS.linuxShell}/fish`],
					defaultShell: `/opt/${MARKS.linuxShell}/fish`,
					answer: (message, agent) => {
						if (message.type !== "SPAWN") return false;
						const { cwd, elevated, elevationSecret, requestId } = message as unknown as Record<
							string,
							string | undefined
						>;
						if (cwd?.includes(MARKS.failed)) {
							const refusal = {
								type: "SPAWN_ERR",
								requestId,
								code: "PTY_SPAWN_FAILED",
								message: `${MARKS.spawnText} ${cwd}`,
							} as ProtocolMessage;
							said.push(refusal);
							agent.send(refusal);
							return true;
						}
						if (elevated && elevationSecret === undefined) {
							agent.send({
								type: "SPAWN_ERR",
								requestId,
								code: "ELEVATION_PASSWORD_REQUIRED",
								message: "password",
							} as ProtocolMessage);
							return true;
						}
						return false;
					},
				},
				TRACE,
			);
			const { home, agent, window, hostId } = it;
			const shell = `/opt/${MARKS.folder}/bin/tool`;
			const extra = {
				shell,
				args: [`--name=${MARKS.argument}`],
				cwd: `/home/${MARKS.cwd}`,
				env: { [MARKS.envName]: MARKS.envValue },
			};
			let channelId: string;
			if (kind === "local") {
				const starting = window.spawn(hostId, { ...extra, elevated: true });
				const prompt = () =>
					window.heard.find(({ type }) => type === "AUTH_PROMPT") as
						| { promptId: string; deliveryEpoch: number }
						| undefined;
				await until("the question", () => prompt() !== undefined);
				window.send({
					type: "AUTH_PROMPT_RESPONSE",
					hostId,
					secret: MARKS.secret,
					promptId: prompt()?.promptId as string,
					deliveryEpoch: prompt()?.deliveryEpoch as number,
				});
				channelId = await starting;
			} else channelId = await window.spawn(hostId, extra);
			await expect(window.spawn(hostId, { cwd: `/home/${MARKS.failed}` })).rejects.toThrow();

			window.send({ type: "INPUT", channelId, data: new TextEncoder().encode(MARKS.typed) });
			window.send({
				type: "PASTE",
				channelId,
				pasteId: 1,
				seq: 0,
				data: new TextEncoder().encode(MARKS.pasted),
				last: false,
			});
			const messages = [
				{ type: "TITLE_CHANGE", channelId, title: MARKS.title },
				{ type: "PROCESS_TITLE", channelId, title: MARKS.process },
				{ type: "NOTIFICATION", channelId, message: MARKS.notification },
				{ type: "CWD_CHANGE", channelId, cwd: `/home/${MARKS.reported}` },
				{ type: "ERROR", channelId, code: MARKS.errorCode, message: MARKS.errorText },
				{ type: "ERROR", code: MARKS.errorCode, message: MARKS.errorText },
				{ type: "LOG", channelId, level: MARKS.logLevel, msg: MARKS.logText },
				{
					type: "SNAPSHOT_RES",
					channelId,
					snapshot: { serialized: MARKS.snapshot, cols: 80, rows: 24, cursorX: 0, cursorY: 0 },
					lastSeq: 0,
				},
			] as unknown as ProtocolMessage[];
			for (const message of messages) agent.send(message);
			agent.output(channelId, MARKS.printed);
			said.push(...messages);
			await until("the paste", () => agent.got.some(({ type }) => type === "PASTE"));
			await until("the output", () => heard(it, "OUTPUT") > 0);
			agent.send({ type: "CHANNEL_EXIT", channelId, exitCode: 0 } as ProtocolMessage);
			await until("its end", () => home.lines().some(({ type }) => type === "CHANNEL_EXIT"));

			const detail = home.text();
			for (const [name, mark] of Object.entries(MARKS)) {
				for (const form of forms(mark)) {
					expect(detail.includes(form), `${name} as ${form}`).toBe(false);
				}
			}
			// The messages did carry them, and each left its line.
			const carried = plain([...agent.got, ...said]);
			for (const name of ["argument", "cwd", "envName", "envValue", "folder", "typed", "pasted"]) {
				expect(carried, name).toContain(MARKS[name as keyof typeof MARKS]);
			}
			for (const name of ["failed", "title", "errorText", "logText", "snapshot"]) {
				expect(carried, name).toContain(MARKS[name as keyof typeof MARKS]);
			}
			if (kind === "local") expect(carried).toContain(MARKS.secret);
			for (const name of ["errorCode", "logLevel", "spawnText", "notification", "reported"]) {
				expect(carried, name).toContain(MARKS[name as keyof typeof MARKS]);
			}
			// The hub did take them: it handed these to the window.
			for (const name of ["printed", "title", "process", "notification"]) {
				expect(plain(window.heard), name).toContain(MARKS[name as keyof typeof MARKS]);
			}
			const lines = home.lines();
			expect(lines.flatMap((line) => (line.type === "ERROR" ? [line.channelId] : []))).toEqual([
				channelId,
				undefined,
			]);
			// What the hub itself says of the failed start: its words, and no field.
			expect(lines.find(({ msg }) => msg === "channel-lifecycle: SPAWN_ERR received")).toEqual({
				ts: expect.any(String),
				lvl: "warn",
				msg: "channel-lifecycle: SPAWN_ERR received",
				...(kind === "remote" && { hostId }),
			});
			// One for each start, the failed one included.
			expect(lines.filter(({ type }) => type === "SPAWN")).toHaveLength(
				agent.got.filter(({ type }) => type === "SPAWN").length,
			);
			expect(lines.filter(({ type }) => type === "SPAWN_ERR")).toHaveLength(
				// Elevation is refused once before the question, on the hub's machine.
				kind === "local" ? 2 : 1,
			);
			const types = new Set(lines.map(({ type }) => type));
			expect([...types]).toEqual(
				expect.arrayContaining([
					"HELLO",
					"SPAWN",
					"SPAWN_OK",
					"SPAWN_ERR",
					"INPUT",
					"PASTE",
					"OUTPUT",
					"TITLE_CHANGE",
					"PROCESS_TITLE",
					"NOTIFICATION",
					"CWD_CHANGE",
					"SNAPSHOT_RES",
					"ERROR",
					"LOG",
				]),
			);
			expect(lines.find(({ type }) => type === "HELLO")).toMatchObject({
				shells: ["pwsh.exe", "fish"],
				defaultShell: "fish",
			});
			expect(lines.find(({ program }) => program === "tool")).toMatchObject({
				type: "SPAWN",
				argCount: 1,
			});
			expect(lines.find(({ type }) => type === "ERROR")).toMatchObject({ code: "other" });
			const ofIt = lines.filter(({ msg }) => /^(message|connection)/.test(msg));
			expect(ofIt.every(({ hostId: of }) => of === (kind === "local" ? undefined : hostId))).toBe(
				true,
			);
		});
	});

	describe("a wish reaches its agent", () => {
		it("turned on while away: with the time left, and again by itself after a lost network", async () => {
			setClock(ON_AT);
			const end = await sshHost();
			cleanups.push(() => end.close());
			const home = new HubHome();
			cleanups.push(() => home.close());
			const hub = await home.start();
			const host = await hub.addHost("box", end.port);
			await hub.turn(host.id, true);
			vi.setSystemTime("2026-12-23T05:12:00.000Z");
			const agent = await hub.connect(host, end);
			await until("the wish", () => agent.wishes().length > 0);
			expect(agent.wishes()).toEqual([{ level: "debug", remainingMs: 23 * 3_600_000 }]);

			await (await hub.window()).spawn(host.id);
			end.drop();
			vi.setSystemTime("2026-12-23T06:12:00.000Z");
			// Its delays pass on the set clock, its sockets work in real time.
			await until("it is back", async () => {
				await advance(1_000);
				return end.agents.length > 1;
			});
			const again = end.agents[1] as FakeAgent;
			await until("the wish again", () => again.wishes().length > 0);
			expect(again.wishes()[0]).toEqual({ level: "debug", remainingMs: expect.any(Number) });
			const left = again.wishes()[0]?.remainingMs as number;
			expect(left).toBeGreaterThan(22 * 3_600_000 - 90_000);
			expect(left).toBeLessThanOrEqual(22 * 3_600_000);
		});

		it("the local agent's daemon, found by a hub that starts, then lost: the time left", async () => {
			setClock(ON_AT);
			const it = await local();
			await it.hub.turn("local", true);
			await until("the wish", () => it.agent.wishes().at(-1)?.level === "debug");
			await it.hub.stop();
			it.end.options = { held: [] };
			vi.setSystemTime("2026-12-23T05:12:00.000Z");
			await it.home.start();
			// Nobody asks it for a terminal: the hub finds it by itself.
			await until("found", () => it.end.agents.at(-1) !== it.agent);
			const again = it.end.agents.at(-1) as FakeAgent;
			await until("the wish again", () => again.wishes().length > 0);
			expect(again.wishes()[0]).toEqual({ level: "debug", remainingMs: 23 * 3_600_000 });

			const connections = it.end.agents.length;
			again.stream.destroy();
			await until("found again", async () => {
				await advance(1_000);
				return it.end.agents.length > connections;
			});
			const last = it.end.agents.at(-1) as FakeAgent;
			await until("the wish, a third time", () => last.wishes().length > 0);
			const left = last.wishes()[0]?.remainingMs as number;
			expect(last.wishes()[0]?.level).toBe("debug");
			expect(left).toBeLessThan(23 * 3_600_000);
			expect(left).toBeGreaterThan(22 * 3_600_000);
		});

		it("on for 24 hours: asked again every minute, with the time left", async () => {
			setClock(ON_AT);
			const { hub, agent, hostId } = await remote();
			await hub.turn(hostId, true);
			await until("the wish", () => agent.wishes().length === 2);
			// 40 s more to its end, a whole minute, which an agent would refuse.
			expect(agent.wishes()[1]).toEqual({ level: "debug", remainingMs: 86_400_000 });
			await advance(120_000);
			await until("again, twice", () => agent.wishes().length >= 4);
			const last = agent.wishes().at(-1);
			expect(last?.level).toBe("debug");
			expect(last?.remainingMs).toBeLessThan(86_400_000);
			expect(last?.remainingMs).toBeGreaterThan(86_400_000 - 120_000);
		});

		it("an older local agent is sent nothing, and its row says so", async () => {
			setClock(ON_AT);
			const { hub, agent, window, hostId } = await local({
				capabilities: ["multiplex", "resize", "snapshot"],
			});
			await hub.turn("local", true);
			// Past the time it would be asked again.
			await advance(90_000);
			await pause(100);
			expect(agent.wishes()).toEqual([]);
			expect(await hub.machine("local")).toMatchObject({ on: true, state: "older_agent" });
			await expect(window.spawn(hostId)).resolves.toEqual(expect.any(String));
		});

		it("turned off while away: the row says nothing, and the agent is sent off", async () => {
			const end = await sshHost();
			cleanups.push(() => end.close());
			const home = new HubHome();
			cleanups.push(() => home.close());
			const hub = await home.start();
			const host = await hub.addHost("box", end.port);
			await hub.turn(host.id, true);
			await hub.turn(host.id, false);
			expect(await hub.machine(host.id)).toMatchObject({ on: false, state: null });
			const agent = await hub.connect(host, end);
			await until("off", () => agent.wishes().length > 0);
			expect(agent.wishes()).toEqual([{ level: "off" }]);
		});

		const key = (channelId: string, text: string): ProtocolMessage =>
			({ type: "INPUT", channelId, data: new TextEncoder().encode(text) }) as ProtocolMessage;

		it.each([
			["one key", 1],
			["a full queue", 1_000],
		])("with %s waiting to leave, only once they have, and no key is lost", async (_, waiting) => {
			const { hub, agent, window, hostId } = await local();
			const channelId = await window.spawn(hostId);
			await until("off, at first", () => agent.wishes().length === 1);
			agent.stream.pause();
			// More than the system takes by itself, so that what follows waits.
			const texts = [
				...Array.from({ length: 5 }, (_, i) => `${i}`.padEnd(60_000, "f")),
				...Array.from({ length: Math.max(waiting - 6, 0) }, (_, i) => `k${i}`),
				"last",
			];
			for (const text of texts) window.send(key(channelId, text));
			window.send({ type: "PING" } as ProtocolMessage);
			await until("all taken", () => window.heard.some(({ type }) => type === "PONG"));
			await hub.turn("local", true);
			await hub.turn("local", false);
			await hub.turn("local", true);
			await pause(600);
			expect(agent.wishes()).toHaveLength(1);

			agent.stream.resume();
			await until("the wish", () => agent.wishes().length === 2);
			expect(agent.wishes()[1]).toEqual({ level: "debug", remainingMs: expect.any(Number) });
			expect(agent.got.at(-1)?.type).toBe("LOG_DETAIL");
			const taken = agent.got.flatMap((message) =>
				message.type === "INPUT" ? [new TextDecoder().decode(message.data)] : [],
			);
			// Each one, unchanged and in order; compared short, for a readable failure.
			const short = (list: string[]) => list.map((text) => `${text.slice(0, 6)} ${text.length}`);
			expect(short(taken)).toEqual(short(texts));

			// And off, the same, to an agent that records.
			agent.stream.pause();
			for (let i = 0; i < 6; i += 1) window.send(key(channelId, "f".repeat(60_000)));
			const pongs = () => window.heard.filter(({ type }) => type === "PONG").length;
			window.send({ type: "PING" } as ProtocolMessage);
			await until("all taken again", () => pongs() === 2);
			await hub.turn("local", false);
			await pause(300);
			expect(agent.wishes()).toHaveLength(2);
			agent.stream.resume();
			await until("off", () => agent.wishes().length === 3);
			expect(agent.wishes()[2]).toEqual({ level: "off" });
			expect(agent.got.at(-1)?.type).toBe("LOG_DETAIL");
			expect(agent.got.filter(({ type }) => type === "INPUT")).toHaveLength(texts.length + 6);
		});

		it("on then off while keys wait: off alone is sent", async () => {
			const { hub, agent, window, hostId } = await local();
			const channelId = await window.spawn(hostId);
			await until("off, at first", () => agent.wishes().length === 1);
			agent.stream.pause();
			for (let i = 0; i < 6; i += 1) window.send(key(channelId, "f".repeat(60_000)));
			window.send({ type: "PING" } as ProtocolMessage);
			await until("all taken", () => window.heard.some(({ type }) => type === "PONG"));
			await hub.turn("local", true);
			await pause(300);
			await hub.turn("local", false);
			agent.stream.resume();
			await until("the wish", () => agent.wishes().length === 2);
			await pause(300);
			expect(agent.wishes()).toEqual([{ level: "off" }, { level: "off" }]);
		});

		it("an agent that said it holds a terminal, or none, is told alike", async () => {
			const it = await local({ held: [generateId()] });
			await until("off", () => it.agent.wishes().length === 1);
			expect(it.agent.wishes()).toEqual([{ level: "off" }]);
		});
	});
});
