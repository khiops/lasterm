import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENT_CONFIG, encodeFrame, type Host, PROTOCOL_VERSION } from "@lasterm/shared";
import type { SFTPWrapper, Client as SshClient } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HUB_VERSION } from "../build-version.js";
import { ConfigResolver } from "../config.js";
import { type SecurityFields, SecurityLog } from "../logging/security-log.js";
import { usePlatformDirs } from "../platform-dirs.fixture.js";
import type { MetaDAL } from "../storage/meta.js";
import type { SpoolDAL } from "../storage/spool.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { AgentConnectionManager, AgentVersionMismatchError } from "./agent-connection-manager.js";
import { deployAgentIfNeeded } from "./agent-deployer.js";
import { ChannelLifecycleManager } from "./channel-lifecycle-manager.js";
import { LastermAgent } from "./lasterm-agent.js";
import { OutputChunker } from "./output-chunker.js";
import { fixturePosixCommand, fixturePosixReply } from "./posix-reply.fixture.js";
import type {
	CommitProtectedMap,
	SessionMetaDAL,
	SharedSessionContext,
} from "./session-context.js";
import type { SessionManager } from "./session-manager.js";
import type { SnapshotScheduler } from "./snapshot-scheduler.js";
import { SshAgent } from "./ssh-agent.js";
import { SshConnectionManager } from "./ssh-connection-manager.js";
import type { StateBroadcaster } from "./state-broadcaster.js";
import { getTestSocketPath } from "./test-socket-path.js";

const HOST_ID = "host-1";
const SESSION_ID = "session-1";

type HasProperty<Type, Property extends PropertyKey> = Property extends keyof Type ? true : false;
type AssertFalse<Value extends false> = Value;
type ForEachMap = Parameters<CommitProtectedMap<string, number>["forEach"]>[0] extends (
	value: number,
	key: string,
	map: infer MapType,
) => unknown
	? MapType
	: never;
type CommitProtectedMapDoesNotExposeSet = AssertFalse<
	HasProperty<CommitProtectedMap<string, number>, "set">
>;
type ForEachMapDoesNotExposeSet = AssertFalse<HasProperty<ForEachMap, "set">>;
type SessionMetaDalDoesNotExposeCreate = AssertFalse<HasProperty<SessionMetaDAL, "createSession">>;
type NestedSessionsDalDoesNotExposeCreate = AssertFalse<
	HasProperty<SessionMetaDAL["sessions"], "createSession">
>;
type SessionManagerAccessorDoesNotExposeCreate = AssertFalse<
	HasProperty<ReturnType<SessionManager["getMetaDal"]>, "createSession">
>;

interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

class MockSshStream extends EventEmitter {
	readonly stderr = new EventEmitter();
}

type SshExecCallback = (err: Error | undefined, stream: MockSshStream) => void;

function closeServer(server: net.Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
	});
}

function createHelloDaemon(
	socketPath: string,
	agentVersion: string,
): Promise<{ server: net.Server; connections: net.Socket[] }> {
	return new Promise((resolve) => {
		const connections: net.Socket[] = [];
		const server = net.createServer((socket) => {
			connections.push(socket);
			socket.on("error", () => {});

			socket.write(
				Buffer.from(
					encodeFrame({
						type: "HELLO",
						version: PROTOCOL_VERSION,
						agentVersion,
						capabilities: ["multiplex", "resize", "snapshot"],
					}),
				),
			);
			socket.write(Buffer.from(encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 })));
		});
		server.listen(socketPath, () => resolve({ server, connections }));
	});
}

function makeMockSftp(): SFTPWrapper {
	return Object.assign(new EventEmitter(), {
		stat: vi.fn(
			(
				_path: string,
				cb: (err: Error | undefined, attrs?: { isDirectory: () => boolean }) => void,
			) => {
				cb(undefined, { isDirectory: () => true });
			},
		),
		mkdir: vi.fn((_path: string, cb: (err: Error | undefined) => void) => {
			cb(undefined);
		}),
		fastPut: vi.fn((_local: string, _remote: string, cb: (err: Error | undefined) => void) => {
			cb(undefined);
		}),
		chmod: vi.fn((_path: string, _mode: number, cb: (err: Error | undefined) => void) => {
			cb(undefined);
		}),
		ext_openssh_rename: vi.fn(
			(_from: string, _to: string, cb: (err: Error | undefined) => void) => {
				cb(undefined);
			},
		),
		unlink: vi.fn((_path: string, cb: (err: Error | undefined) => void) => {
			cb(undefined);
		}),
		end: vi.fn(),
	}) as unknown as SFTPWrapper;
}

function makeDeployingSshClient(): SshClient {
	const responses: Record<string, ExecResult> = {
		"which lasterm-agent": { stdout: "", stderr: "", exitCode: 1 },
		'test -x "$HOME/.local/bin/lasterm-agent" && echo "$HOME/.local/bin/lasterm-agent"': {
			stdout: "",
			stderr: "",
			exitCode: 1,
		},
		'test -x "/usr/local/bin/lasterm-agent" && echo "/usr/local/bin/lasterm-agent"': {
			stdout: "",
			stderr: "",
			exitCode: 1,
		},
		'test -x "/usr/bin/lasterm-agent" && echo "/usr/bin/lasterm-agent"': {
			stdout: "",
			stderr: "",
			exitCode: 1,
		},
		'test -x "/opt/lasterm/lasterm-agent" && echo "/opt/lasterm/lasterm-agent"': {
			stdout: "",
			stderr: "",
			exitCode: 1,
		},
		'printf %s "$HOME"': { stdout: "/home/user", stderr: "", exitCode: 0 },
	};
	const sftp = makeMockSftp();

	return {
		exec: vi.fn((command: string, cb: SshExecCallback) => {
			const posix = fixturePosixCommand(command);
			const result = responses[posix ?? command] ?? { stdout: "", stderr: "", exitCode: 1 };
			const stream = new MockSshStream();
			cb(undefined, stream);
			setImmediate(() => {
				const stdout =
					posix !== null && result.exitCode === 0
						? fixturePosixReply(result.stdout)
						: result.stdout;
				if (stdout) stream.emit("data", Buffer.from(stdout));
				if (result.stderr) stream.stderr.emit("data", Buffer.from(result.stderr));
				stream.emit("close", result.exitCode);
			});
		}),
		sftp: vi.fn((cb: (err: Error | undefined, sftp: SFTPWrapper) => void) => {
			cb(undefined, sftp);
		}),
	} as unknown as SshClient;
}

function makeHarness(): {
	ctx: SharedSessionContext;
	broadcaster: StateBroadcaster;
	lifecycle: ChannelLifecycleManager;
	manager: AgentConnectionManager;
} {
	const metaDal = {
		sessions: { sshDaemonEndpoint: vi.fn() },
		updateHostDiscoveredShells: vi.fn(),
		getHost: vi.fn(() => ({ id: HOST_ID, os: "linux" })),
		listHostProfiles: vi.fn(() => []),
		getLaunchProfileByName: vi.fn(() => null),
		createLaunchProfile: vi.fn(() => ({ id: "profile-1" })),
		upsertHostProfileOverride: vi.fn(),
		updateSessionStatus: vi.fn(),
		updateChannelStatus: vi.fn(),
	} as unknown as MetaDAL;
	const ctx = {
		agents: new Map(),
		sessions: new Map([[HOST_ID, { id: SESSION_ID, hostId: HOST_ID, status: "starting" }]]),
		channels: new Map(),
		clients: new Map(),
		reconnectTimers: new Map(),
		stoppingAgents: new Set(),
		reconnectAbortControllers: new Map(),
		restartTracking: new Map(),
		pendingRequests: new Map(),
		trustedOnceFingerprints: new Map(),
		trustedAgentSha256: new Map(),
		bellTimestamps: new Map(),
		notificationTimestamps: new Map(),
		elevationCache: new Map(),
		passphraseCache: new Map(),
		titleDebounceTimers: new Map(),
		processTitleDebounceTimers: new Map(),
		getWriteLockHolder: null,
		metaDal,
		spoolDal: {} as SpoolDAL,
		scheduler: {
			onOutput: vi.fn(),
			onSnapshotResponse: vi.fn(),
			trackChannel: vi.fn(),
			untrackChannel: vi.fn(),
			onDetach: vi.fn(),
		} as unknown as SnapshotScheduler,
		chunker: {
			onOutput: vi.fn(),
			trackChannel: vi.fn(),
			untrackChannel: vi.fn(),
		} as unknown as OutputChunker,
		agentConfig: DEFAULT_AGENT_CONFIG,
		configResolver: null,
		loggerRegistry: null,
		hubLogger: null,
		primaryToken: null,
		acquisitions: new Map(),
		pendingPrompts: new Map(),
		promptContexts: new Map(),
		promptIndex: new Map(),
	} as unknown as SharedSessionContext;
	const broadcaster = {
		broadcastToAllClients: vi.fn(),
		broadcastToChannel: vi.fn(),
		updateSessionStatus: vi.fn(),
		announceSessionState: vi.fn(),
		updateChannelStatus: vi.fn(),
		handleTitleChange: vi.fn(),
		handleProcessTitle: vi.fn(),
		rateLimitCheck: vi.fn(() => true),
		clearTitleDebounce: vi.fn(),
		clearProcessTitleDebounce: vi.fn(),
	} as unknown as StateBroadcaster;
	const lifecycle = {
		closeSession: vi.fn(),
		storeSnapshot: vi.fn(),
		reconcileChannelState: vi.fn(),
		spawnChannelsForHost: vi.fn(),
		reAttachChannels: vi.fn(),
	} as unknown as ChannelLifecycleManager;
	return {
		ctx,
		broadcaster,
		lifecycle,
		manager: new AgentConnectionManager(ctx, broadcaster, lifecycle),
	};
}

describe("quit-protected revival capabilities", () => {
	describe("startup, for a host reached over SSH", () => {
		function setup(opts: { remoteDaemon: boolean; os?: string }) {
			const built = makeHarness();
			const meta = built.ctx.metaDal as unknown as Record<string, unknown>;
			meta.getHost = vi.fn(() => ({ id: HOST_ID, os: opts.os ?? "linux" }));
			meta.listAliveChannelsWithHost = vi.fn(() => [
				{
					id: "chan-1",
					sessionId: SESSION_ID,
					shell: "bash",
					args: [],
					cols: 80,
					rows: 24,
					cwd: null,
					directProcess: false,
					dynamicTitle: null,
					processTitle: null,
					hostId: HOST_ID,
					hostType: "ssh",
				},
			]);
			meta.listSessions = vi.fn(() => [{ id: SESSION_ID, hostId: HOST_ID, status: "active" }]);
			meta.markHostSessionDisconnected = vi.fn();
			meta.markHostChannelsOrphan = vi.fn();
			meta.updateChannelStatus = vi.fn();
			meta.sweepSessions = vi.fn(() => ({ closed: 0, deleted: 0 }));
			(built.ctx as unknown as Record<string, unknown>).configResolver = {
				sshConfig: { trustKnownHosts: false, remoteDaemon: opts.remoteDaemon },
			};
			(built.broadcaster as unknown as Record<string, unknown>).resolveDisplayTitle = vi.fn();
			(built.ctx as unknown as Record<string, unknown>).commits = {
				persistSession: vi.fn(),
				adoptAgent: vi.fn(),
			};
			return built;
		}

		it("leaves terminals a remote daemon may still hold as orphan, and does not connect", async () => {
			const { ctx, manager } = setup({ remoteDaemon: true });
			await manager.startup();

			const updateChannelStatus = ctx.metaDal.updateChannelStatus as unknown as {
				mock: { calls: unknown[][] };
			};
			expect(updateChannelStatus.mock.calls.filter((c) => c[1] === "dead")).toHaveLength(0);
			expect(ctx.channels.get("chan-1")?.status).toBe("orphan");
		});

		it("keeps snapshotting a terminal that outlived the hub", async () => {
			const { ctx, manager } = setup({ remoteDaemon: true });
			await manager.startup();

			// Without this the channel is restored and never snapshotted again:
			// its attach tail then grows from the last snapshot before the
			// restart, past what the transport accepts (#457).
			expect(ctx.scheduler.trackChannel).toHaveBeenCalledWith("chan-1");
			expect(ctx.chunker.trackChannel).toHaveBeenCalledWith("chan-1");
		});

		it("declares them dead when no daemon was left running", async () => {
			const { ctx, manager } = setup({ remoteDaemon: false });
			await manager.startup();

			expect(ctx.metaDal.updateChannelStatus).toHaveBeenCalledWith("chan-1", "dead");
			expect(ctx.channels.get("chan-1")?.status).toBe("dead");
		});

		it("leaves them orphan on a Windows remote too, whose daemon a relay reaches (#755)", async () => {
			const { ctx, manager } = setup({ remoteDaemon: true, os: "windows" });
			await manager.startup();

			const updateChannelStatus = ctx.metaDal.updateChannelStatus as unknown as {
				mock: { calls: unknown[][] };
			};
			expect(updateChannelStatus.mock.calls.filter((c) => c[1] === "dead")).toHaveLength(0);
			expect(ctx.channels.get("chan-1")?.status).toBe("orphan");
		});
	});

	it("lets go of an agent that says another connection has taken it over", () => {
		const { ctx, manager } = makeHarness();
		const agent = new EventEmitter() as unknown as LastermAgent & EventEmitter;
		(agent as unknown as { close: () => void }).close = vi.fn();
		(ctx.agents as unknown as Map<string, unknown>).set(HOST_ID, agent);

		manager.wireAgentEvents(HOST_ID, SESSION_ID, agent);
		agent.emit("message", {
			type: "ERROR",
			code: "DISPLACED",
			message: "another hub connection (#2) has taken over this agent",
		});

		// Nothing it sends from here on would be read, so it is not kept as the
		// way to reach this host (#127).
		expect(ctx.agents.has(HOST_ID)).toBe(false);
		expect((agent as unknown as { close: () => void }).close).toHaveBeenCalled();
	});

	describe("a spool write that keeps failing (#1098)", () => {
		function diskFull(): Error {
			return Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
		}

		function setup() {
			const built = makeHarness();
			const insertChunk = vi.fn(() => {
				throw diskFull();
			});
			const chunker = new OutputChunker({ insertChunk, getMaxSeq: () => 0 } as unknown as SpoolDAL);
			(built.ctx as unknown as Record<string, unknown>).chunker = chunker;
			const logger = { log: vi.fn(), close: vi.fn() };
			const registry = new Map([["chan-1", logger]]);
			(built.ctx as unknown as Record<string, unknown>).loggerRegistry = registry;
			// The lifecycle applies an exit (#1113): a real one, its idle hook watched.
			const lifecycle = new ChannelLifecycleManager(built.ctx, built.broadcaster);
			lifecycle.agentMayBeIdle = vi.fn();
			const manager = new AgentConnectionManager(built.ctx, built.broadcaster, lifecycle);
			const agent = new EventEmitter() as unknown as LastermAgent & EventEmitter;
			manager.wireAgentEvents(HOST_ID, SESSION_ID, agent);
			chunker.trackChannel("chan-1");
			return { ...built, lifecycle, manager, chunker, logger, registry, agent, insertChunk };
		}

		it("still finishes an ended terminal's cleanup, and nothing reaches the listener", () => {
			const { agent, chunker, broadcaster, lifecycle, logger, registry } = setup();
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				agent.emit("message", {
					type: "OUTPUT",
					channelId: "chan-1",
					data: new Uint8Array([1, 2, 3]),
				});

				expect(() =>
					agent.emit("message", { type: "CHANNEL_EXIT", channelId: "chan-1", exitCode: 0 }),
				).not.toThrow();

				expect(broadcaster.clearTitleDebounce).toHaveBeenCalledWith("chan-1");
				expect(broadcaster.clearProcessTitleDebounce).toHaveBeenCalledWith("chan-1");
				expect(logger.close).toHaveBeenCalled();
				expect(registry.has("chan-1")).toBe(false);
				expect(lifecycle.agentMayBeIdle).toHaveBeenCalledWith(HOST_ID);
				// The failure is told, by its code.
				expect(error.mock.calls.flat().join(" ")).toContain("SQLITE_FULL");
				// The ended terminal is no longer tracked.
				// Only an untracked channel ignores bumpSeq.
				chunker.bumpSeq("chan-1", 5);
				expect(chunker.getNextSeq("chan-1")).toBe(1);
			} finally {
				error.mockRestore();
			}
		});

		it("keeps a size-triggered flush that fails from reaching the listener", () => {
			const { agent, insertChunk } = setup();
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				expect(() =>
					agent.emit("message", {
						type: "OUTPUT",
						channelId: "chan-1",
						data: new Uint8Array(256 * 1024),
					}),
				).not.toThrow();
				expect(insertChunk).toHaveBeenCalledTimes(1);
			} finally {
				error.mockRestore();
			}
		});
	});

	// A daemon replaces only a connection of the same hub (#127): this hub
	// opened a newer one itself.
	it("drops a displaced connection quietly: this hub replaced it itself", () => {
		const built = makeHarness();
		const log = vi.fn();
		(built.ctx as unknown as { hubLogger: unknown }).hubLogger = { log };
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const agent = Object.assign(new EventEmitter(), { close: vi.fn() });
			(built.ctx.agents as unknown as Map<string, unknown>).set(HOST_ID, agent);
			built.manager.wireAgentEvents(HOST_ID, SESSION_ID, agent as never);
			agent.emit("message", {
				type: "ERROR",
				code: "DISPLACED",
				message: "a newer connection has taken over",
			});

			expect(built.ctx.agents.has(HOST_ID)).toBe(false);
			expect(agent.close).toHaveBeenCalled();
			// Housekeeping: a debug line, nothing on the console, nothing to a client.
			const loudLines = log.mock.calls.filter(([level]) =>
				["info", "warn", "error"].includes(level as string),
			);
			expect(loudLines).toEqual([]);
			expect(consoleError).not.toHaveBeenCalled();
			expect(built.broadcaster.broadcastToAllClients).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	it("does not expose the three unfenced commit escapes", () => {
		// The aliases above are compile-level assertions. Keep this test colocated
		// with the manager so Vitest reports the regression alongside its source.
		const compileAssertions: [
			CommitProtectedMapDoesNotExposeSet,
			ForEachMapDoesNotExposeSet,
			SessionMetaDalDoesNotExposeCreate,
			NestedSessionsDalDoesNotExposeCreate,
			SessionManagerAccessorDoesNotExposeCreate,
		] = [false, false, false, false, false];
		expect(compileAssertions).toEqual([false, false, false, false, false]);
	});
});

describe("AgentConnectionManager local daemon socket", () => {
	// AC5 (#1084). Mutation: the shared file's socket_path dropped only in the
	// launcher, so a dev hub would still connect to the Store's agent. The attach
	// is stopped at its first log line, which names the endpoint, before any
	// connection is tried.
	it("connects a dev hub to the dev default endpoint when only the shared config names a socket_path", async () => {
		const root = makeTempDir("lasterm-acm-dev-");
		const restore = usePlatformDirs({
			state: join(root, "local"),
			config: join(root, "roaming"),
		});
		try {
			vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/1000");
			vi.stubEnv("LASTERM_CHANNEL", "dev");
			mkdirSync(join(root, "roaming", "lasterm"), { recursive: true });
			writeFileSync(
				join(root, "roaming", "lasterm", "config.toml"),
				String.raw`[agent]
socket_path = '\\.\pipe\x'
`,
			);
			const resolver = new ConfigResolver(null as never);
			resolver.loadFromFile(join(root, "roaming", "lasterm-dev"));
			const { ctx, manager } = makeHarness();
			ctx.agentConfig = resolver.agentConfig;
			let endpoint: unknown;
			ctx.hubLogger = {
				log: (_level: string, msg: string, fields?: { socketPath?: unknown }) => {
					if (!msg.endsWith("attachDaemon")) return;
					endpoint = fields?.socketPath;
					throw new Error("stop before connecting");
				},
			} as never;

			await expect(manager.connectDaemonAgent(HOST_ID, SESSION_ID)).rejects.toThrow(
				"stop before connecting",
			);
			expect(endpoint).toBe(
				process.platform === "win32"
					? `\\\\.\\pipe\\lasterm-dev-agent-${os.userInfo().username}`
					: "/run/user/1000/lasterm-dev/agent.sock",
			);
		} finally {
			vi.unstubAllEnvs();
			restore();
			await removeTempDir(root);
		}
	});

	it.skipIf(process.platform !== "win32")(
		"fails an attach, naming [agent] socket_path, when it is not a pipe on Windows (#733)",
		async () => {
			const { ctx, manager } = makeHarness();
			ctx.agentConfig = {
				...DEFAULT_AGENT_CONFIG,
				socketPath: "/run/user/1000/lasterm/agent.sock",
			};

			await expect(manager.connectDaemonAgent(HOST_ID, SESSION_ID)).rejects.toThrow(
				/\[agent\] socket_path .* is not a named pipe/,
			);
		},
	);
});

describe("AgentConnectionManager quit refusal", () => {
	it.each([
		["the quit latch", { quitState: "QUITTING", quitEpoch: 1 }],
		["a plain stop", { stopping: true }],
	] as const)("keeps an SSH close listener synchronous and non-throwing after %s", (_, latch) => {
		const { ctx, broadcaster, lifecycle, manager } = makeHarness();
		Object.assign(ctx, latch);
		(ctx.metaDal as unknown as { getHost: (hostId: string) => unknown }).getHost = vi.fn(() => ({
			type: "ssh",
		}));
		manager.sshMgr = new SshConnectionManager(ctx, broadcaster, lifecycle, manager);

		const agent = Object.assign(new EventEmitter(), { close: vi.fn() });
		(ctx.agents as Map<string, unknown>).set(HOST_ID, agent);
		manager.wireAgentEvents(HOST_ID, SESSION_ID, agent as never);
		let runtimeRemoved = false;
		agent.on("close", () => {
			runtimeRemoved = true;
		});

		// Regression: captureQuitFence used to throw through this EventEmitter listener,
		// aborting process shutdown before its runtime record could be removed.
		expect(() => agent.emit("close")).not.toThrow();
		expect(broadcaster.updateSessionStatus).toHaveBeenCalledWith(
			HOST_ID,
			SESSION_ID,
			"disconnected",
		);
		expect(runtimeRemoved).toBe(true);
	});
});

describe("AgentConnectionManager HELLO version check", () => {
	let tmpDir: string;
	let socketPath: string;
	let daemon: { server: net.Server; connections: net.Socket[] } | null = null;
	let agent: LastermAgent | null = null;

	beforeEach(async () => {
		tmpDir = makeTempDir("lasterm-agent-manager-test-");
		// A filesystem path cannot carry a local socket on Windows; Node listens
		// on a named pipe there, which getTestSocketPath provides.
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
		vi.restoreAllMocks();
	});

	async function connectAgent(agentVersion: string): Promise<LastermAgent> {
		daemon = await createHelloDaemon(socketPath, agentVersion);
		const connected = await LastermAgent.connectLocal(socketPath);
		connected.on("error", () => {});
		agent = connected;
		return connected;
	}

	it("warns and proceeds when a pre-existing remote agent reports an old version", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const connected = await connectAgent("0.1.0");
		expect(connected.deployedThisSession).toBe(false);
		expect(connected.remoteMatchesHubVersionCache).toBe(false);
		const { broadcaster, lifecycle, manager } = makeHarness();

		expect(() => {
			manager.wireAgentEvents(HOST_ID, SESSION_ID, connected);
		}).not.toThrow();

		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Agent version mismatch"));
		expect(lifecycle.closeSession).not.toHaveBeenCalled();
		expect(broadcaster.broadcastToAllClients).not.toHaveBeenCalled();
	});

	it("aborts with AGENT_VERSION_MISMATCH when the mismatch follows this session's deploy", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const connected = await connectAgent("0.1.0");
		connected.deployedThisSession = true;
		const { broadcaster, lifecycle, manager } = makeHarness();

		const error = (() => {
			try {
				manager.wireAgentEvents(HOST_ID, SESSION_ID, connected);
				return null;
			} catch (err) {
				return err;
			}
		})();

		expect(error).toBeInstanceOf(AgentVersionMismatchError);
		expect((error as AgentVersionMismatchError).code).toBe("AGENT_VERSION_MISMATCH");
		expect(lifecycle.closeSession).toHaveBeenCalledWith(HOST_ID, SESSION_ID);
		expect(broadcaster.broadcastToAllClients).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "ERROR",
				code: "AGENT_VERSION_MISMATCH",
				hostId: HOST_ID,
			}),
		);
		expect(warn).not.toHaveBeenCalled();
		expect(connected.connected).toBe(false);
	});

	// #555: the deploy put this hub's binary beside a daemon still running the
	// old one, and the connection reached that daemon. It predates the deploy,
	// so its version says nothing about what was deployed: it is the outdated
	// agent the host reports and offers to replace (#456), not a failed deploy.
	it.each([
		["deployed this binary", { deployedThisSession: true }],
		["found this binary already deployed", { remoteMatchesHubVersionCache: true }],
	])("keeps an older daemon that was already running when the connection %s", async (_, flags) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const connected = await connectAgent("0.1.0");
		Object.assign(connected, flags);
		connected.reachedRunningDaemon = true;
		const { ctx, broadcaster, lifecycle, manager } = makeHarness();
		(ctx.agents as Map<string, unknown>).set(HOST_ID, connected);

		expect(() => {
			manager.wireAgentEvents(HOST_ID, SESSION_ID, connected);
		}).not.toThrow();

		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Agent version mismatch"));
		expect(lifecycle.closeSession).not.toHaveBeenCalled();
		expect(broadcaster.broadcastToAllClients).not.toHaveBeenCalled();
		expect(ctx.agents.get(HOST_ID)).toBe(connected);
		expect(connected.connected).toBe(true);
		// What the host reports as outdated, and offers to replace (#456).
		expect(connected.helloMessage?.agentVersion).toBe("0.1.0");
	});

	it("aborts with AGENT_VERSION_MISMATCH when a non-deployed remote agent matches the hub-version cache", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const connected = await connectAgent("0.1.0");
		connected.remoteMatchesHubVersionCache = true;
		const { broadcaster, lifecycle, manager } = makeHarness();

		const error = (() => {
			try {
				manager.wireAgentEvents(HOST_ID, SESSION_ID, connected);
				return null;
			} catch (err) {
				return err;
			}
		})();

		expect(connected.deployedThisSession).toBe(false);
		expect(error).toBeInstanceOf(AgentVersionMismatchError);
		expect((error as AgentVersionMismatchError).code).toBe("AGENT_VERSION_MISMATCH");
		expect(lifecycle.closeSession).toHaveBeenCalledWith(HOST_ID, SESSION_ID);
		expect(broadcaster.broadcastToAllClients).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "ERROR",
				code: "AGENT_VERSION_MISMATCH",
				hostId: HOST_ID,
			}),
		);
		expect(warn).not.toHaveBeenCalled();
		expect(connected.connected).toBe(false);
	});

	it("does not inherit a stale deployed signal after an abandoned deploy attempt for the same host", async () => {
		const abandonedCacheDir = makeTempDir("lasterm-abandoned-deploy-");
		await writeFile(join(abandonedCacheDir, `lasterm-agent-linux-x64-${HUB_VERSION}`), "binary");
		try {
			const abandonedResult = await deployAgentIfNeeded(
				makeDeployingSshClient(),
				{ os: "linux", arch: "x64" },
				{
					binaryCache: abandonedCacheDir,
					hostname: "myhost.example.com",
					hostId: HOST_ID,
				},
			);
			expect(abandonedResult.deployed).toBe(true);
		} finally {
			await removeTempDir(abandonedCacheDir);
		}

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const connected = await connectAgent("0.1.0");
		const { broadcaster, lifecycle, manager } = makeHarness();

		// Mutation oracle: the old host-global deploy marker makes this second,
		// non-deploying connection consume stale HOST_ID=true and abort incorrectly.
		expect(connected.deployedThisSession).toBe(false);
		expect(() => {
			manager.wireAgentEvents(HOST_ID, SESSION_ID, connected);
		}).not.toThrow();

		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Agent version mismatch"));
		expect(lifecycle.closeSession).not.toHaveBeenCalled();
		expect(broadcaster.broadcastToAllClients).not.toHaveBeenCalled();
	});
});

describe("SSH connections are recorded in the security log", () => {
	const SSH_HOST_ID = "01K5ZC0000000000000000H057";

	function setup() {
		const built = makeHarness();
		const records: SecurityFields[] = [];
		built.ctx.security = new SecurityLog((_msg, fields) => records.push(fields));
		const host = {
			id: SSH_HOST_ID,
			type: "ssh",
			label: "build box",
			sshHost: "deploy@build.example",
			sshAuth: "password",
		} as unknown as Host;
		// The host as it reads now, edited to the agent since the connection was
		// built: the record says the method the connection signed in with (#917).
		(built.ctx.metaDal as unknown as Record<string, unknown>).getHost = vi.fn(() => ({
			...host,
			sshAuth: "agent",
		}));
		return { ...built, records, host };
	}

	it("records the connect when a session takes the connection up, with host and method", () => {
		const { manager, records, host } = setup();
		manager.wireAgentEvents(SSH_HOST_ID, SESSION_ID, new SshAgent(host));

		expect(records).toEqual([
			{
				event: "ssh.connect",
				hostId: SSH_HOST_ID,
				hostLabel: "build box",
				authMethod: "password",
			},
		]);
	});

	// On key auth the record says whether the SSH agent signed or the key file did (#876).
	it.each(["agent", "file"] as const)("says the %s signed a key-auth connection", (signer) => {
		const { manager, records, host } = setup();
		Object.assign(host, { sshAuth: "key" });
		const agent = new SshAgent(host);
		agent.keySigner = signer;
		manager.wireAgentEvents(SSH_HOST_ID, SESSION_ID, agent);

		expect(records).toEqual([
			{
				event: "ssh.connect",
				hostId: SSH_HOST_ID,
				hostLabel: "build box",
				authMethod: "key",
				signer,
			},
		]);
	});

	it("records a disconnect nobody here asked for as a lost connection", () => {
		const { manager, records, host } = setup();
		const agent = new SshAgent(host);
		manager.wireAgentEvents(SSH_HOST_ID, SESSION_ID, agent);
		agent.emit("close");

		expect(records.at(-1)).toEqual({
			event: "ssh.disconnect",
			hostId: SSH_HOST_ID,
			reason: "connection_lost",
		});
	});

	it("records a disconnect the hub made as its own", async () => {
		const { manager, records, host } = setup();
		const agent = new SshAgent(host);
		manager.wireAgentEvents(SSH_HOST_ID, SESSION_ID, agent);
		await agent.close();
		agent.emit("close");

		expect(records.at(-1)).toEqual({
			event: "ssh.disconnect",
			hostId: SSH_HOST_ID,
			reason: "closed_by_hub",
		});
	});

	it("records nothing for a local agent", () => {
		const { manager, records } = setup();
		const agent = new EventEmitter() as unknown as LastermAgent;
		manager.wireAgentEvents(SSH_HOST_ID, SESSION_ID, agent);
		agent.emit("close");

		expect(records).toEqual([]);
	});
});
