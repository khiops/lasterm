import type { AgentSpawnOkMessage, ChannelCreatedMessage, ProtocolMessage } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import { SpoolDAL } from "../storage/spool.js";
import { ChannelLifecycleManager } from "./channel-lifecycle-manager.js";
import { clearContext, clientDisconnect, respond } from "./prompt-context.js";
import type { PromptContext, SharedSessionContext } from "./session-context.js";
import { StateBroadcaster } from "./state-broadcaster.js";

// ─── Minimal context stub ─────────────────────────────────────────────────────
// _buildPromptAuth uses PromptContext ops (openContext, promptCtx, clearContext).
// We provide the full PromptCtxSlice surface so PromptContext ops work correctly.

function makeMinimalCtx(): Pick<
	SharedSessionContext,
	"promptContexts" | "promptIndex" | "pendingPrompts" | "clients" | "acquisitions"
> {
	return {
		promptContexts: new Map<string, PromptContext>(),
		promptIndex: new Map<string, string>(),
		pendingPrompts: new Map() as SharedSessionContext["pendingPrompts"],
		clients: new Map(),
		acquisitions: new Map() as SharedSessionContext["acquisitions"],
	};
}

// Minimal WsClient stub
function makeWsClient(id: string, onSend?: (msg: unknown) => void) {
	return {
		id,
		send: (msg: unknown) => onSend?.(msg),
		attachedChannels: new Set<string>(),
	};
}

// ─── SEC-015 Tests (updated for PromptContext-based _buildPromptAuth) ─────────
//
// _buildPromptAuth now uses PromptContext ops.
// Each call opens a dedicated "elevation" PromptContext, issues the prompt
// via prompt(), and clears the context after the prompt settles.

describe("ChannelLifecycleManager — SEC-015 pending auth prompt security", () => {
	let ctx: ReturnType<typeof makeMinimalCtx>;
	let lifecycle: ChannelLifecycleManager;

	// Minimal broadcaster stub — only used by constructor, not by auth-prompt methods
	const broadcaster = {} as import("./state-broadcaster.js").StateBroadcaster;

	beforeEach(() => {
		ctx = makeMinimalCtx();
		// Cast ctx: ChannelLifecycleManager uses PromptContext slice for _buildPromptAuth
		lifecycle = new ChannelLifecycleManager(ctx as unknown as SharedSessionContext, broadcaster);
	});

	afterEach(() => {
		// Drain any open PromptContexts to prevent timer leaks.
		for (const [id] of ctx.promptContexts) {
			clearContext(ctx as unknown as SharedSessionContext, id);
		}
	});

	it("SEC-015-A: _buildPromptAuth opens a PromptContext and sends AUTH_PROMPT to the client", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const hostId = "host-001";
			const sentMessages: unknown[] = [];
			const client = makeWsClient("c-a", (m) => sentMessages.push(m));

			// Wire the client into ctx so the send callback can reach it.
			ctx.clients.set("c-a", client as never);

			// Access _buildPromptAuth via cast (private method under test)
			const buildPromptAuth = (
				lifecycle as unknown as {
					_buildPromptAuth: (
						wsClient: typeof client,
					) => (hostId: string, promptType: string, message: string) => Promise<string | null>;
				}
			)._buildPromptAuth.bind(lifecycle);

			const promptFn = buildPromptAuth(client as never);

			// Invoke the prompt function (does NOT await — we want to inspect mid-flight)
			void promptFn(hostId, "elevation", "Enter sudo password");

			// AUTH_PROMPT should have been sent to the client.
			expect(sentMessages).toHaveLength(1);
			expect((sentMessages[0] as Record<string, unknown>).type).toBe("AUTH_PROMPT");
			expect((sentMessages[0] as Record<string, unknown>).hostId).toBe(hostId);
			expect((sentMessages[0] as Record<string, unknown>).promptType).toBe("elevation");

			// A PromptContext must exist (kind="elevation").
			expect(ctx.promptContexts.size).toBe(1);
			const [, context] = [...ctx.promptContexts.entries()][0]!;
			expect(context.kind).toBe("elevation");
			expect(context.hostId).toBe(hostId);
			expect(context.routeClientId).toBe("c-a");

			// A pendingPrompt entry must exist with type="elevation".
			expect(ctx.pendingPrompts.size).toBe(1);
			const [, pp] = [...ctx.pendingPrompts.entries()][0]!;
			expect(pp.type).toBe("elevation");
			expect(pp.hostId).toBe(hostId);

			expect(ctx.pendingPrompts.size).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("SEC-015-B: _buildPromptAuth resolves with the client's answer when respond() is called", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const hostId = "host-002";
			const sentMessages: unknown[] = [];
			const client = makeWsClient("c-b", (m) => sentMessages.push(m));
			ctx.clients.set("c-b", client as never);

			const buildPromptAuth = (
				lifecycle as unknown as {
					_buildPromptAuth: (
						wsClient: typeof client,
					) => (hostId: string, promptType: string, message: string) => Promise<string | null>;
				}
			)._buildPromptAuth.bind(lifecycle);

			const promptFn = buildPromptAuth(client as never);
			const promptPromise = promptFn(hostId, "elevation", "Enter sudo password");

			// Capture the promptId from the sent message.
			expect(sentMessages).toHaveLength(1);
			const promptId = (sentMessages[0] as Record<string, unknown>).promptId as string;
			expect(promptId).toBeTruthy();

			// Simulate client response via respond().
			const accepted = respond(
				ctx as unknown as SharedSessionContext,
				promptId,
				"c-b",
				undefined,
				"sudo-password",
			);
			expect(accepted).toBe(true);

			const result = await promptPromise;
			expect(result).toBe("sudo-password");

			// Context must be cleared after prompt settles.
			expect(ctx.promptContexts.size).toBe(0);
			expect(ctx.pendingPrompts.size).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("KIND-D8 _buildPromptAuth delivery failure cleans pending elevation prompt immediately", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let hasSpy: { mockRestore: () => void } | undefined;
		let getSpy: { mockRestore: () => void } | undefined;
		try {
			const hostId = "host-d8-clm";
			const client = makeWsClient("c-d8-clm");
			ctx.clients.set("c-d8-clm", client as never);
			hasSpy = vi.spyOn(ctx.clients, "has").mockReturnValue(true);
			getSpy = vi.spyOn(ctx.clients, "get").mockReturnValue(undefined);

			const buildPromptAuth = (
				lifecycle as unknown as {
					_buildPromptAuth: (
						wsClient: typeof client,
					) => (hostId: string, promptType: string, message: string) => Promise<string | null>;
				}
			)._buildPromptAuth.bind(lifecycle);

			const promptPromise = buildPromptAuth(client as never)(
				hostId,
				"elevation",
				"Enter sudo password",
			);

			expect(ctx.pendingPrompts.size).toBe(0);
			expect(ctx.promptIndex.size).toBe(0);
			await expect(promptPromise).resolves.toBeNull();
			expect(ctx.promptContexts.size).toBe(0);
		} finally {
			getSpy?.mockRestore();
			hasSpy?.mockRestore();
			vi.useRealTimers();
		}
	});

	it("KIND-D5 elevation owner disconnect clears instead of retargeting to a live follower", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const hostId = "host-003";
			const oldMessages: unknown[] = [];
			const followerMessages: unknown[] = [];
			const oldClient = makeWsClient("c-c", (m) => oldMessages.push(m));
			const followerClient = makeWsClient("c-follower", (m) => followerMessages.push(m));
			ctx.clients.set("c-c", oldClient as never);
			ctx.clients.set("c-follower", followerClient as never);

			const acq = {
				id: "acq-elev-retarget",
				hostId,
				state: "CONNECTING" as const,
				controller: new AbortController(),
				connectPromise: new Promise(() => {}),
				_resolve: vi.fn(),
				_reject: vi.fn(),
				leases: new Set(),
			};
			const leaseOld = {
				id: "lease-old",
				hostId,
				acqId: acq.id,
				clientId: "c-c",
				released: false,
				_acq: acq,
			};
			const leaseFollower = {
				id: "lease-follower",
				hostId,
				acqId: acq.id,
				clientId: "c-follower",
				released: false,
				_acq: acq,
			};
			acq.leases.add(leaseOld);
			acq.leases.add(leaseFollower);
			ctx.acquisitions.set(hostId, acq as never);

			const buildPromptAuth = (
				lifecycle as unknown as {
					_buildPromptAuth: (
						client: typeof oldClient,
					) => (hostId: string, promptType: string, message: string) => Promise<string | null>;
				}
			)._buildPromptAuth.bind(lifecycle);

			const promptPromise = buildPromptAuth(oldClient as never)(
				hostId,
				"elevation",
				"Enter sudo password",
			);

			expect(oldMessages).toHaveLength(1);
			const firstPrompt = oldMessages[0] as Record<string, unknown>;
			const promptId = firstPrompt.promptId as string;
			expect(promptId).toBeTruthy();

			clientDisconnect(ctx as unknown as SharedSessionContext, "c-c", (clientId, msg) => {
				ctx.clients.get(clientId)?.send(msg as unknown as ProtocolMessage);
			});

			expect(oldMessages).toContainEqual({ type: "PROMPT_CANCEL", promptId });
			expect(followerMessages).toHaveLength(0);
			expect(ctx.pendingPrompts.has(promptId)).toBe(false);
			expect(ctx.promptContexts.size).toBe(0);

			const oldAccepted = respond(
				ctx as unknown as SharedSessionContext,
				promptId,
				"c-c",
				undefined,
				"old-secret",
			);
			expect(oldAccepted).toBe(false);

			await expect(promptPromise).resolves.toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("SEC-015-D: unanswered elevation prompt resolves null after 60s timeout (de-wedge)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const hostId = "host-005";
			const sentMessages: unknown[] = [];
			const client = makeWsClient("c-d", (m) => sentMessages.push(m));
			ctx.clients.set("c-d", client as never);

			const buildPromptAuth = (
				lifecycle as unknown as {
					_buildPromptAuth: (
						wsClient: typeof client,
					) => (hostId: string, promptType: string, message: string) => Promise<string | null>;
				}
			)._buildPromptAuth.bind(lifecycle);

			const promptFn = buildPromptAuth(client as never);
			const promptPromise = promptFn(hostId, "elevation", "Enter sudo password");

			// Context and pending entry are live.
			expect(ctx.promptContexts.size).toBe(1);
			expect(ctx.pendingPrompts.size).toBe(1);

			// Advance fake timers past 60s — timeout resolves null and clears the entry.
			await vi.advanceTimersByTimeAsync(60_000);

			// pendingPrompts entry is removed by the timeout handler.
			expect(ctx.pendingPrompts.size).toBe(0);

			const result = await promptPromise;
			// null → spawn fails cleanly → no wedge.
			expect(result).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

// ─── CHANNEL_CREATED broadcast tests ─────────────────────────────────────────

/**
 * Build a minimal SharedSessionContext that has just enough surface area for
 * sendSpawnAndWait: pendingRequests, channels, clients, metaDal, scheduler,
 * chunker, and hubLogger.
 */
function makeSpawnCtx(overrides?: {
	getChannel?: () => import("@lasterm/shared").Channel | undefined;
}) {
	const clients = new Map<string, ReturnType<typeof makeWsClient>>();
	const channels = new Map<
		string,
		{
			sessionId: string;
			hostId: string;
			status: string;
			clients: Set<string>;
			shell: string;
			cols: number;
			rows: number;
			dynamicTitle: null;
			processTitle: null;
			displayTitle: string;
		}
	>();
	const pendingRequests = new Map<string, (msg: ProtocolMessage) => void>();

	const now = new Date().toISOString();
	const metaDal = {
		getHost: vi.fn().mockReturnValue({ id: "host-1" }),
		createChannel: vi.fn(),
		updateChannelStatus: vi.fn(),
		getChannel:
			overrides?.getChannel ??
			vi.fn().mockReturnValue({
				id: "ch-1",
				sessionId: "sess-1",
				shell: "/bin/bash",
				cols: 80,
				rows: 24,
				status: "live" as const,
				createdAt: now,
				updatedAt: now,
			}),
	};

	const scheduler = { trackChannel: vi.fn() };
	const chunker = { trackChannel: vi.fn() };

	return {
		clients,
		channels,
		pendingRequests,
		metaDal,
		scheduler,
		chunker,
		sessions: new Map(),
		agents: new Map(),
		hubLogger: null,
		now,
	};
}

describe("ChannelLifecycleManager — CHANNEL_CREATED broadcast (multi-client sync)", () => {
	it("broadcasts CHANNEL_CREATED to all attached clients including an observer", async () => {
		// ── Arrange ──────────────────────────────────────────────────────────
		const spawnerMessages: ProtocolMessage[] = [];
		const observerMessages: ProtocolMessage[] = [];

		const spawner = makeWsClient("spawner", (m) => spawnerMessages.push(m as ProtocolMessage));
		const observer = makeWsClient("observer", (m) => observerMessages.push(m as ProtocolMessage));

		const { clients, channels, pendingRequests, metaDal, scheduler, chunker, now } = makeSpawnCtx();

		// Both clients are registered (e.g. both browsing the same hub)
		clients.set(spawner.id, spawner as never);
		clients.set(observer.id, observer as never);

		const ctx = {
			stoppingAgents: new Set<string>(),
			clients,
			channels,
			pendingRequests,
			metaDal,
			scheduler,
			chunker,
			sessions: new Map(),
			agents: new Map(),
			hubLogger: null,
			primaryToken: null,
		} as unknown as SharedSessionContext;

		const broadcaster = new StateBroadcaster(ctx);
		const manager = new ChannelLifecycleManager(ctx, broadcaster);

		const mockAgent = {
			connected: true,
			send: vi.fn(),
		};

		const spawnMsg = {
			type: "SPAWN" as const,
			requestId: "req-1",
			channelId: "ch-1",
			cols: 80,
			rows: 24,
		} as import("@lasterm/shared").AgentSpawnMessage;

		const session = { id: "sess-1" };
		const hostId = "host-1";

		// ── Act ───────────────────────────────────────────────────────────────
		// Start the spawn; it will hang waiting for SPAWN_OK — resolve it after
		const spawnPromise = manager.sendSpawnAndWait({
			agent: mockAgent as never,
			spawnMsg,
			clientId: spawner.id,
			hostId,
			session,
			client: spawner as never,
			resolvedShell: "/bin/bash",
			resolvedArgs: [],
			resolvedCwd: undefined,
			resolvedDirectProcess: false,
			resolvedLaunchProfileId: undefined,
			cols: 80,
			rows: 24,
		});

		// Simulate the agent responding with SPAWN_OK
		const spawnOk: AgentSpawnOkMessage = {
			type: "SPAWN_OK",
			requestId: "req-1",
			channelId: "ch-1",
		};
		const handler = pendingRequests.get("req-1");
		expect(handler).toBeDefined();
		handler?.(spawnOk);

		const result = await spawnPromise;

		// ── Assert ────────────────────────────────────────────────────────────
		expect(result.channelId).toBe("ch-1");
		expect(result.errCode).toBeNull();

		// Observer must have received a CHANNEL_CREATED message
		const createdMsgs = observerMessages.filter((m) => m.type === "CHANNEL_CREATED");
		expect(createdMsgs).toHaveLength(1);

		const created = createdMsgs[0] as ChannelCreatedMessage;
		expect(created.channelId).toBe("ch-1");
		expect(created.hostId).toBe(hostId);
		expect(created.sessionId).toBe(session.id);
		expect(created.status).toBe("live");
		expect(created.shell).toBe("/bin/bash");
		expect(created.cols).toBe(80);
		expect(created.rows).toBe(24);
		expect(created.createdAt).toBe(now);

		// Spawner also receives CHANNEL_CREATED (it deduplicates on the web side)
		const spawnerCreated = spawnerMessages.filter((m) => m.type === "CHANNEL_CREATED");
		expect(spawnerCreated).toHaveLength(1);

		// Spawner also received SPAWN_OK (its primary response)
		const spawnerOk = spawnerMessages.filter((m) => m.type === "SPAWN_OK");
		expect(spawnerOk).toHaveLength(1);
	});

	it("F2: CHANNEL_CREATED displayTitle uses resolveDisplayTitle (not hardcoded DEFAULT_CHANNEL_NAME)", async () => {
		// Arrange: give the channel a custom title in the DB so resolveDisplayTitle
		// returns a value DIFFERENT from DEFAULT_CHANNEL_NAME.
		// Mutation caught: setting displayTitle: DEFAULT_CHANNEL_NAME directly would
		// disagree with the resolver when a custom title exists.
		const CUSTOM_TITLE = "My Custom Terminal";
		const now = new Date().toISOString();
		const { clients, channels, pendingRequests, scheduler, chunker } = makeSpawnCtx();

		const spawner = makeWsClient("spawner-f2", (m) => {
			/* ignore spawner messages */
			void m;
		});
		const observerMessages: ProtocolMessage[] = [];
		const observer = makeWsClient("observer-f2", (m) =>
			observerMessages.push(m as ProtocolMessage),
		);
		clients.set(spawner.id, spawner as never);
		clients.set(observer.id, observer as never);

		// metaDal.getChannel returns a channel with a custom title
		const metaDal = {
			getHost: vi.fn().mockReturnValue({ id: "host-f2" }),
			createChannel: vi.fn(),
			updateChannelStatus: vi.fn(),
			getChannel: vi.fn().mockReturnValue({
				id: "ch-f2",
				sessionId: "sess-f2",
				shell: "/bin/bash",
				cols: 80,
				rows: 24,
				status: "live" as const,
				title: CUSTOM_TITLE,
				createdAt: now,
				updatedAt: now,
			}),
		};

		const ctx = {
			stoppingAgents: new Set<string>(),
			clients,
			channels,
			pendingRequests,
			metaDal,
			scheduler,
			chunker,
			sessions: new Map(),
			agents: new Map(),
			hubLogger: null,
			primaryToken: null,
			configResolver: null,
		} as unknown as SharedSessionContext;

		const broadcaster = new StateBroadcaster(ctx);
		const manager = new ChannelLifecycleManager(ctx, broadcaster);

		const spawnMsg = {
			type: "SPAWN" as const,
			requestId: "req-f2",
			channelId: "ch-f2",
			cols: 80,
			rows: 24,
		} as import("@lasterm/shared").AgentSpawnMessage;

		const spawnPromise = manager.sendSpawnAndWait({
			agent: { connected: true, send: vi.fn() } as never,
			spawnMsg,
			clientId: spawner.id,
			hostId: "host-f2",
			session: { id: "sess-f2" },
			client: spawner as never,
			resolvedShell: "/bin/bash",
			resolvedArgs: [],
			resolvedCwd: undefined,
			resolvedDirectProcess: false,
			resolvedLaunchProfileId: undefined,
			cols: 80,
			rows: 24,
		});

		// Simulate SPAWN_OK
		const handler = pendingRequests.get("req-f2");
		expect(handler).toBeDefined();
		handler?.({ type: "SPAWN_OK", requestId: "req-f2", channelId: "ch-f2" } as AgentSpawnOkMessage);
		await spawnPromise;

		// Assert: CHANNEL_CREATED must carry the resolved title, not DEFAULT_CHANNEL_NAME
		const createdMsgs = observerMessages.filter((m) => m.type === "CHANNEL_CREATED");
		expect(createdMsgs).toHaveLength(1);
		const created = createdMsgs[0] as ChannelCreatedMessage;
		expect(created.displayTitle).toBe(CUSTOM_TITLE);
		expect(created.displayTitle).not.toBe("Terminal"); // guard: DEFAULT_CHANNEL_NAME is "Terminal"
	});

	it("does not broadcast CHANNEL_CREATED when spawn fails with SPAWN_ERR", async () => {
		// ── Arrange ──────────────────────────────────────────────────────────
		const observerMessages: ProtocolMessage[] = [];
		const spawnerMessages: ProtocolMessage[] = [];

		const spawner = makeWsClient("spawner-2", (m) => spawnerMessages.push(m as ProtocolMessage));
		const observer = makeWsClient("observer-2", (m) => observerMessages.push(m as ProtocolMessage));

		const { clients, channels, pendingRequests, metaDal, scheduler, chunker } = makeSpawnCtx();
		clients.set(spawner.id, spawner as never);
		clients.set(observer.id, observer as never);

		const ctx = {
			stoppingAgents: new Set<string>(),
			clients,
			channels,
			pendingRequests,
			metaDal,
			scheduler,
			chunker,
			sessions: new Map(),
			agents: new Map(),
			hubLogger: null,
			primaryToken: null,
		} as unknown as SharedSessionContext;

		const broadcaster = new StateBroadcaster(ctx);
		const manager = new ChannelLifecycleManager(ctx, broadcaster);

		const spawnMsg = {
			type: "SPAWN" as const,
			requestId: "req-err",
			channelId: "ch-err",
			cols: 80,
			rows: 24,
		} as import("@lasterm/shared").AgentSpawnMessage;

		const spawnPromise = manager.sendSpawnAndWait({
			agent: { connected: true, send: vi.fn() } as never,
			spawnMsg,
			clientId: spawner.id,
			hostId: "host-1",
			session: { id: "sess-1" },
			client: spawner as never,
			resolvedShell: "/bin/bash",
			resolvedArgs: [],
			resolvedCwd: undefined,
			resolvedDirectProcess: false,
			resolvedLaunchProfileId: undefined,
			cols: 80,
			rows: 24,
		});

		// Agent responds with SPAWN_ERR
		const handler = pendingRequests.get("req-err");
		handler?.({
			type: "SPAWN_ERR",
			requestId: "req-err",
			code: "SHELL_NOT_FOUND",
			message: "shell not found",
		} as import("@lasterm/shared").AgentSpawnErrMessage);

		await spawnPromise;

		// ── Assert ────────────────────────────────────────────────────────────
		// Observer must NOT receive CHANNEL_CREATED on failure
		const createdMsgs = observerMessages.filter((m) => m.type === "CHANNEL_CREATED");
		expect(createdMsgs).toHaveLength(0);
	});
});

// ─── A SPAWN left unanswered while its host went away (#605) ─────────────────
//
// Seen on a Raspberry Pi back from a reboot: every restart ended on "Could not
// restart it: Agent SPAWN timeout", an internal timeout that said nothing of
// the cause. When the connection the SPAWN went over went down meanwhile, the
// host is away, and the refusal says so, with the status of its session.

describe("ChannelLifecycleManager — a SPAWN unanswered while its host went away (#605)", () => {
	const HOST = "host-pi";

	type Agent = { connected: boolean; send: ReturnType<typeof vi.fn> };

	/** A SPAWN sent to `agent`, its host's connection, and never answered. */
	function unansweredSpawn(agent: Agent) {
		const client = makeWsClient("c-1");
		const agents = new Map<string, Agent>([[HOST, agent]]);
		const sessions = new Map<string, { id: string; hostId: string; status: string }>([
			[HOST, { id: "sess-1", hostId: HOST, status: "active" }],
		]);
		const ctx = {
			stoppingAgents: new Set<string>(),
			clients: new Map([[client.id, client]]),
			channels: new Map(),
			pendingRequests: new Map(),
			metaDal: { getHost: vi.fn(() => ({ id: HOST, label: "raspberrypi" })) },
			sessions,
			agents,
			hubLogger: null,
			primaryToken: null,
		} as unknown as SharedSessionContext;
		const manager = new ChannelLifecycleManager(ctx, new StateBroadcaster(ctx));
		const spawned = manager.sendSpawnAndWait({
			agent: agent as never,
			spawnMsg: {
				type: "SPAWN",
				requestId: "req-1",
				channelId: "pi-shell",
				cols: 80,
				rows: 24,
			} as import("@lasterm/shared").AgentSpawnMessage,
			clientId: client.id,
			hostId: HOST,
			session: { id: "sess-1" },
			client: client as never,
			resolvedShell: undefined,
			resolvedArgs: [],
			resolvedCwd: undefined,
			resolvedDirectProcess: false,
			resolvedLaunchProfileId: undefined,
			cols: 80,
			rows: 24,
			reuseChannelId: "pi-shell",
		});
		// Settled or not, a rejection is read by the test, not left unhandled.
		const outcome = spawned.then(
			() => null,
			(err: unknown) => err,
		);
		return { agents, sessions, outcome };
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("says the host is away when its connection went, and the hub reaches for it again", async () => {
		const agent = { connected: true, send: vi.fn() };
		const { agents, sessions, outcome } = unansweredSpawn(agent);
		// The connection drops: the hub lets it go, and reconnects.
		agent.connected = false;
		agents.delete(HOST);
		sessions.set(HOST, { id: "sess-1", hostId: HOST, status: "disconnected" });

		await vi.advanceTimersByTimeAsync(10_000);

		expect(await outcome).toMatchObject({
			code: "HOST_UNREACHABLE",
			hostId: HOST,
			hostStatus: "disconnected",
			message: "raspberrypi cannot be reached right now.",
		});
	});

	// Back over another connection: a pane tries again at once.
	it("says so too when the host came back over another connection meanwhile", async () => {
		const agent = { connected: true, send: vi.fn() };
		const { agents, outcome } = unansweredSpawn(agent);
		agent.connected = false;
		agents.set(HOST, { connected: true, send: vi.fn() });

		await vi.advanceTimersByTimeAsync(10_000);

		expect(await outcome).toMatchObject({ code: "HOST_UNREACHABLE", hostStatus: "active" });
	});

	// The agent was there, and did not answer: the terminal's failure, as before.
	it("keeps the timeout when the connection it went over is still up", async () => {
		const { outcome } = unansweredSpawn({ connected: true, send: vi.fn() });

		await vi.advanceTimersByTimeAsync(10_000);

		const err = await outcome;
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toBe("Agent SPAWN timeout");
		expect(err).not.toHaveProperty("code");
	});

	// Nothing reaches for the host any more: nothing to wait for.
	it("keeps the timeout once the hub has stopped reaching for the host", async () => {
		const agent = { connected: true, send: vi.fn() };
		const { agents, sessions, outcome } = unansweredSpawn(agent);
		agent.connected = false;
		agents.delete(HOST);
		sessions.delete(HOST);

		await vi.advanceTimersByTimeAsync(10_000);

		expect(((await outcome) as Error).message).toBe("Agent SPAWN timeout");
	});
});

// ─── reconcileChannelState ───────────────────────────────────────────────────
//
// What the agent says it is holding decides what is alive. A daemon that
// outlived the hub hands back terminals opened under a session this run did
// not start (#79), so the session a channel came from cannot be what decides
// whether it is judged at all.

describe("ChannelLifecycleManager — reconcileChannelState", () => {
	const HOST = "host-1";
	const CURRENT_SESSION = "session-now";
	const OLD_SESSION = "session-before-the-restart";

	function makeHarness(
		channels: Array<{
			id: string;
			sessionId: string;
			status: string;
			hostId?: string;
			startedAt?: number;
		}>,
		recorded: Record<string, { status: string }> = {},
		detached: readonly string[] = [],
	) {
		const statusCalls: Array<{ channelId: string; sessionId: string; status: string }> = [];
		const scheduler = { trackChannel: vi.fn(), untrackChannel: vi.fn() };
		const chunker = { trackChannel: vi.fn(), untrackChannel: vi.fn() };
		const ctx = {
			...makeMinimalCtx(),
			scheduler,
			chunker,
			metaDal: {
				getChannel: (id: string) => recorded[id],
				isDetachedSshTerminal: (id: string) => detached.includes(id),
			},
			hubLogger: null,
			channels: new Map(
				channels.map((c) => [
					c.id,
					{
						sessionId: c.sessionId,
						hostId: c.hostId ?? HOST,
						status: c.status,
						clients: new Set<string>(),
						shell: "bash",
						cols: 80,
						rows: 24,
						...(c.startedAt !== undefined && { startedAt: c.startedAt }),
					},
				]),
			),
			sessions: new Map([[HOST, { id: CURRENT_SESSION, hostId: HOST, status: "active" }]]),
			startingChannels: new Set<string>(),
		} as unknown as SharedSessionContext;

		const broadcaster = {
			updateChannelStatus: vi.fn((channelId: string, sessionId: string, status: string) => {
				statusCalls.push({ channelId, sessionId, status });
				const channel = ctx.channels.get(channelId);
				if (channel) channel.status = status as typeof channel.status;
			}),
		};

		return {
			ctx,
			statusCalls,
			scheduler,
			chunker,
			broadcaster,
			lifecycle: new ChannelLifecycleManager(ctx, broadcaster as unknown as StateBroadcaster),
			/** The daemon connection that reports: what it is sent is all it does. */
			agent: { send: vi.fn() } as never,
		};
	}

	it("kills a channel the agent does not report, even from an older session", () => {
		const { ctx, statusCalls, scheduler, chunker, lifecycle, agent } = makeHarness([
			{ id: "ch-gone", sessionId: OLD_SESSION, status: "orphan" },
		]);

		lifecycle.reconcileChannelState(HOST, [], agent);

		expect(statusCalls).toEqual([{ channelId: "ch-gone", sessionId: OLD_SESSION, status: "dead" }]);
		// And it is forgotten, not merely labelled: a channel left in the live map
		// keeps its snapshot timer asking an agent that has never heard of it, and
		// makes a SPAWN that names it to bring it back look like a double spawn.
		expect(ctx.channels.has("ch-gone")).toBe(false);
		expect(scheduler.untrackChannel).toHaveBeenCalledWith("ch-gone");
		expect(chunker.untrackChannel).toHaveBeenCalledWith("ch-gone");
	});

	it("adopts a channel the agent is still holding into the session that found it", () => {
		const { ctx, statusCalls, lifecycle, agent } = makeHarness([
			{ id: "ch-kept", sessionId: OLD_SESSION, status: "orphan" },
		]);

		lifecycle.reconcileChannelState(
			HOST,
			[{ type: "AGENT_CHANNEL_STATE", channelId: "ch-kept", alive: true } as never],
			agent,
		);

		expect(statusCalls).toEqual([
			{ channelId: "ch-kept", sessionId: CURRENT_SESSION, status: "live" },
		]);
		expect(ctx.channels.get("ch-kept")?.sessionId).toBe(CURRENT_SESSION);
	});

	it("leaves another host's channels alone", () => {
		const { statusCalls, lifecycle, agent } = makeHarness([
			{ id: "ch-elsewhere", sessionId: OLD_SESSION, status: "orphan", hostId: "host-2" },
		]);

		lifecycle.reconcileChannelState(HOST, [], agent);

		expect(statusCalls).toEqual([]);
	});

	it("says nothing about a channel that is already dead, but forgets it too", () => {
		const { ctx, statusCalls, scheduler, lifecycle, agent } = makeHarness([
			{ id: "ch-dead", sessionId: OLD_SESSION, status: "dead" },
		]);

		lifecycle.reconcileChannelState(HOST, [], agent);

		expect(statusCalls).toEqual([]);
		// The one already marked dead is the one an earlier judgement left behind,
		// so it is the one most likely to still be on the snapshot timer.
		expect(ctx.channels.has("ch-dead")).toBe(false);
		expect(scheduler.untrackChannel).toHaveBeenCalledWith("ch-dead");
	});

	it("keeps holding the channel the agent does report", () => {
		const { ctx, scheduler, lifecycle, agent } = makeHarness([
			{ id: "ch-kept", sessionId: OLD_SESSION, status: "orphan" },
		]);

		lifecycle.reconcileChannelState(
			HOST,
			[{ type: "AGENT_CHANNEL_STATE", channelId: "ch-kept", alive: true } as never],
			agent,
		);

		expect(ctx.channels.has("ch-kept")).toBe(true);
		expect(scheduler.untrackChannel).not.toHaveBeenCalled();
	});

	describe("retrying a failed inventory end", () => {
		const id = "ch-inventory-end";

		function denyFirstEnd(
			recorded: Record<string, { status: string }> = { [id]: { status: "live" } },
		) {
			const h = makeHarness([{ id, sessionId: CURRENT_SESSION, status: "live" }], recorded);
			h.broadcaster.updateChannelStatus.mockImplementationOnce(() => {
				const channel = h.ctx.channels.get(id);
				if (channel) channel.status = "dead";
				throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
			});
			h.lifecycle.reconcileChannelState(HOST, [], h.agent, 10);
			expect(h.broadcaster.updateChannelStatus).toHaveBeenCalledExactlyOnceWith(
				id,
				CURRENT_SESSION,
				"dead",
			);
			return h;
		}

		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		it("applies the newest complete live inventory instead of retrying the end", () => {
			const { ctx, lifecycle, agent, statusCalls } = denyFirstEnd();
			const live = [{ type: "AGENT_CHANNEL_STATE", channelId: id, alive: true }] as never;
			lifecycle.reconcileChannelState(HOST, [], agent, 20);
			lifecycle.reconcileChannelState(HOST, live, agent, 15);
			expect(ctx.channels.get(id)?.status).toBe("dead");
			lifecycle.reconcileChannelState(HOST, live, agent, 30);
			vi.runOnlyPendingTimers();
			expect(ctx.channels.get(id)?.status).toBe("live");
			expect(statusCalls).toEqual([{ channelId: id, sessionId: CURRENT_SESSION, status: "live" }]);
		});

		it("waits while a same-channel start is unsettled and retries if it fails", () => {
			const { ctx, lifecycle, statusCalls } = denyFirstEnd();
			ctx.startingChannels.add(id);
			vi.runOnlyPendingTimers();
			expect(statusCalls).toEqual([]);
			ctx.startingChannels.delete(id);
			vi.runOnlyPendingTimers();
			expect(statusCalls).toEqual([{ channelId: id, sessionId: CURRENT_SESSION, status: "dead" }]);
			expect(ctx.channels.has(id)).toBe(false);
			lifecycle.stopInventoryEndRetries();
		});

		it.each(["deleted", "killed", "stopped", "shutdown"] as const)(
			"discards the pending end when the channel is %s",
			(action) => {
				const recorded: Record<string, { status: string; endReason?: "killed" | "stopped" }> = {
					[id]: { status: "live" },
				};
				const { lifecycle, statusCalls } = denyFirstEnd(recorded);
				if (action === "deleted") delete recorded[id];
				if (action === "killed" || action === "stopped")
					recorded[id] = { status: "dead", endReason: action };
				if (action === "shutdown") lifecycle.stopInventoryEndRetries();
				vi.runOnlyPendingTimers();
				expect(statusCalls).toEqual([]);
			},
		);

		it("keeps the explicit stop reason if the agent stops before the write recovers", () => {
			const { lifecycle, broadcaster } = denyFirstEnd();
			lifecycle.endChannelsOfStoppedAgent(HOST);
			vi.runOnlyPendingTimers();
			expect(broadcaster.updateChannelStatus).toHaveBeenLastCalledWith(
				id,
				CURRENT_SESSION,
				"dead",
				undefined,
				"stopped",
			);
		});

		it("does not start a new retry for an inventory that finishes after retries stop", () => {
			const { lifecycle, broadcaster, ctx, agent } = denyFirstEnd();
			lifecycle.stopInventoryEndRetries();
			const channel = ctx.channels.get(id);
			if (!channel) throw new Error("no tracked terminal");
			channel.status = "live";
			broadcaster.updateChannelStatus.mockImplementationOnce(() => {
				throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
			});
			expect(() => lifecycle.reconcileChannelState(HOST, [], agent, 20)).toThrow("disk I/O error");
			vi.runOnlyPendingTimers();
			expect(broadcaster.updateChannelStatus).toHaveBeenCalledTimes(2);
		});
	});

	// The list is of what the daemon held when it was asked. The agent is the
	// way to the host before the list arrives, so a pane can start a terminal
	// meanwhile — bringing back one that ended under its own id, or a new one —
	// and its SPAWN_OK can be read before the list is. The list does not name
	// it, and the shell is running (#599).
	describe("a terminal started after the list was asked for (#599)", () => {
		const ASKED_AT = 10;

		it("is left to its start, not ended", () => {
			const { ctx, statusCalls, lifecycle, agent } = makeHarness([
				{ id: "ch-respawned", sessionId: CURRENT_SESSION, status: "live", startedAt: ASKED_AT + 1 },
			]);

			lifecycle.reconcileChannelState(HOST, [], agent, ASKED_AT);

			expect(statusCalls).toEqual([]);
			expect(ctx.channels.get("ch-respawned")?.status).toBe("live");
		});

		it("is left to its start while that start is under way", () => {
			const { ctx, statusCalls, lifecycle, agent } = makeHarness([
				{ id: "ch-restarting", sessionId: CURRENT_SESSION, status: "dead" },
			]);
			ctx.startingChannels.add("ch-restarting");

			lifecycle.reconcileChannelState(HOST, [], agent, ASKED_AT);

			expect(statusCalls).toEqual([]);
			expect(ctx.channels.has("ch-restarting")).toBe(true);
		});

		it("does not spare one that started before it was asked", () => {
			const { ctx, statusCalls, lifecycle, agent } = makeHarness([
				{ id: "ch-before", sessionId: CURRENT_SESSION, status: "live", startedAt: ASKED_AT - 1 },
				{ id: "ch-restored", sessionId: OLD_SESSION, status: "orphan" },
			]);

			lifecycle.reconcileChannelState(HOST, [], agent, ASKED_AT);

			expect(statusCalls).toEqual([
				{ channelId: "ch-before", sessionId: CURRENT_SESSION, status: "dead" },
				{ channelId: "ch-restored", sessionId: OLD_SESSION, status: "dead" },
			]);
			expect(ctx.channels.size).toBe(0);
		});
	});

	// A daemon lists only this hub's channels, so one this hub does not know is
	// its own orphan: nothing else will ever claim it.
	describe("orphans, from a daemon (#127)", () => {
		function reportingAgent() {
			return { send: vi.fn() };
		}
		const reported = (...ids: string[]) =>
			ids.map((channelId) => ({ type: "AGENT_CHANNEL_STATE", channelId, alive: true }) as never);
		const destroyed = (agent: ReturnType<typeof reportingAgent>) =>
			agent.send.mock.calls.map(([msg]) => msg);

		it("destroys one this hub neither tracks nor records", () => {
			const { lifecycle } = makeHarness([]);
			const agent = reportingAgent();

			lifecycle.reconcileChannelState(HOST, reported("ch-lost-spawn"), agent as never);

			expect(destroyed(agent)).toEqual([{ type: "DESTROY", channelId: "ch-lost-spawn" }]);
		});

		it("destroys one this hub has recorded as dead: ending it is this hub's call", () => {
			const { lifecycle } = makeHarness([], { "ch-closed": { status: "dead" } });
			const agent = reportingAgent();

			lifecycle.reconcileChannelState(HOST, reported("ch-closed"), agent as never);

			expect(destroyed(agent)).toEqual([{ type: "DESTROY", channelId: "ch-closed" }]);
		});

		it("keeps detached SSH terminals after local history is removed (#1285)", () => {
			const { lifecycle } = makeHarness([], { "ch-preserved": { status: "dead" } }, [
				"ch-preserved",
				"ch-history-deleted",
			]);
			const agent = reportingAgent();

			lifecycle.reconcileChannelState(
				HOST,
				reported("ch-preserved", "ch-history-deleted", "ch-lost-spawn"),
				agent as never,
			);

			expect(destroyed(agent)).toEqual([{ type: "DESTROY", channelId: "ch-lost-spawn" }]);
		});

		it("leaves one tracked under another host alone: two host entries can reach one daemon", () => {
			const { lifecycle } = makeHarness([
				{ id: "ch-other-entry", sessionId: OLD_SESSION, status: "live", hostId: "host-2" },
			]);
			const agent = reportingAgent();

			lifecycle.reconcileChannelState(HOST, reported("ch-other-entry"), agent as never);

			expect(destroyed(agent)).toEqual([]);
		});

		it("leaves one recorded as still alive alone, even untracked", () => {
			const { lifecycle } = makeHarness([], { "ch-recorded": { status: "orphan" } });
			const agent = reportingAgent();

			lifecycle.reconcileChannelState(HOST, reported("ch-recorded"), agent as never);

			expect(destroyed(agent)).toEqual([]);
		});
	});
});

// ─── Taking up what a daemon holds ───────────────────────────────────────────
//
// Every way of reaching an SSH host ends here, the automatic reconnect after a
// dropped link included — which used to start every terminal again on a fresh
// stdio agent while the daemon kept running the real ones out of reach.

describe("ChannelLifecycleManager — adoptWhatTheDaemonHolds", () => {
	function harness(broadcaster: Partial<StateBroadcaster> = {}) {
		const agents = new Map<string, unknown>();
		const ctx = {
			...makeMinimalCtx(),
			scheduler: { trackChannel: vi.fn(), untrackChannel: vi.fn() },
			chunker: { trackChannel: vi.fn(), untrackChannel: vi.fn() },
			channels: new Map(),
			agents,
			sessions: new Map([["host-1", { id: "session-now", hostId: "host-1", status: "active" }]]),
			hubKey: null,
			primaryToken: null,
			channelClock: 0,
		} as unknown as SharedSessionContext;
		const lifecycle = new ChannelLifecycleManager(ctx, broadcaster as StateBroadcaster);
		const reconcile = vi
			.spyOn(lifecycle, "reconcileChannelState")
			.mockImplementation(() => new Set());
		return { ctx, lifecycle, reconcile, agents };
	}

	it("reconciles with what a daemon reports, and says it was one", async () => {
		const { agents, lifecycle, reconcile } = harness();
		const states = [{ type: "AGENT_CHANNEL_STATE", channelId: "ch-1", alive: true }];
		const agent = {
			connected: true,
			usedRemoteDaemon: true,
			send: vi.fn(),
			waitForChannelState: vi.fn().mockResolvedValue(states),
		};
		agents.set("host-1", agent);

		expect(await lifecycle.adoptWhatTheDaemonHolds("host-1", agent as never)).toBe(true);
		expect(reconcile).toHaveBeenCalledWith("host-1", states, agent, expect.any(Number), false);
	});

	// The list speaks of the terminals as they were when it was asked for:
	// whatever starts after that is not the reconcile's to judge (#599).
	it("says when it asked, before asking", async () => {
		const { agents, ctx, lifecycle, reconcile } = harness();
		const agent = {
			connected: true,
			usedRemoteDaemon: true,
			send: vi.fn(),
			waitForChannelState: vi.fn(() => {
				// A terminal that starts while the list is on its way.
				ctx.channelClock++;
				return Promise.resolve([]);
			}),
		};
		agents.set("host-1", agent);

		await lifecycle.adoptWhatTheDaemonHolds("host-1", agent as never);

		expect(reconcile).toHaveBeenCalledWith("host-1", [], agent, 1, false);
	});

	describe("a daemon that serves several hubs (#127)", () => {
		const HUB_KEY = "5e".repeat(32);

		function remoteDaemon() {
			const order: string[] = [];
			return {
				order,
				agent: {
					connected: true,
					usedRemoteDaemon: true,
					otherOwnerChannels: undefined as number | undefined,
					send: vi.fn((msg: ProtocolMessage) => order.push(`send ${msg.type}`)),
					waitForChannelState: vi.fn(() => {
						order.push("wait");
						return Promise.resolve([]);
					}),
				},
			};
		}

		function identityHarness() {
			const announceSessionState = vi.fn();
			const built = harness({ announceSessionState });
			built.ctx.hubKey = HUB_KEY;
			built.ctx.primaryToken = "7f".repeat(32);
			return { ...built, announceSessionState };
		}

		it("introduces this hub before asking what it holds, and never hands it the hub's token", async () => {
			const { lifecycle } = identityHarness();
			const { agent, order } = remoteDaemon();

			await lifecycle.adoptWhatTheDaemonHolds("host-1", agent as never);

			// The daemon lists only the asker's channels, so it must know who asks first.
			expect(order).toEqual(["send AUTH", "wait"]);
			expect(agent.send).toHaveBeenCalledWith({ type: "AUTH", token: "", hubKey: HUB_KEY });
		});

		it("says again what the session is once the daemon has counted other hubs' terminals", async () => {
			const { agents, lifecycle, announceSessionState } = identityHarness();
			const { agent } = remoteDaemon();
			agent.waitForChannelState.mockImplementation(() => {
				agent.otherOwnerChannels = 2;
				return Promise.resolve([]);
			});
			agents.set("host-1", agent);

			await lifecycle.adoptWhatTheDaemonHolds("host-1", agent as never);

			// Announced active before that count existed; the clients hear it now.
			expect(announceSessionState).toHaveBeenCalledWith("host-1");
		});
	});

	it("does not ask an agent this connection started, which holds nothing", async () => {
		const { lifecycle, reconcile } = harness();
		const agent = { usedRemoteDaemon: false, waitForChannelState: vi.fn() };

		expect(await lifecycle.adoptWhatTheDaemonHolds("host-1", agent as never)).toBe(false);
		expect(agent.waitForChannelState).not.toHaveBeenCalled();
		expect(reconcile).not.toHaveBeenCalled();
	});

	it("still counts as a daemon when it will not say what it holds", async () => {
		const { lifecycle, reconcile } = harness();
		const agent = {
			usedRemoteDaemon: true,
			send: vi.fn(),
			waitForChannelState: vi.fn().mockRejectedValue(new Error("AUTH required")),
		};

		// Not starting its terminals again: the daemon may well be running them.
		expect(await lifecycle.adoptWhatTheDaemonHolds("host-1", agent as never)).toBe(true);
		expect(reconcile).not.toHaveBeenCalled();
	});
});

describe("#674 SPAWN send fences", () => {
	it.each([undefined, "existing-channel"])(
		"reports HOST_BUSY with channel %s even when elevation errors are suppressed",
		async (reuseChannelId) => {
			const ctx = {
				stoppingAgents: new Set(["host"]),
				pendingRequests: new Map(),
			} as unknown as SharedSessionContext;
			const manager = new ChannelLifecycleManager(ctx, {} as StateBroadcaster);
			const send = vi.fn();
			const client = makeWsClient("client", send);
			const agent = { connected: true, send: vi.fn() };
			const result = await manager.sendSpawnAndWait({
				agent: agent as never,
				spawnMsg: { type: "SPAWN", requestId: "request", cols: 80, rows: 24, envMode: "inherit" },
				clientId: client.id,
				hostId: "host",
				session: { id: "session" },
				client: client as never,
				resolvedShell: undefined,
				resolvedArgs: [],
				resolvedCwd: undefined,
				resolvedDirectProcess: false,
				resolvedLaunchProfileId: undefined,
				cols: 80,
				rows: 24,
				withheldErrorCode: "ELEVATION_PASSWORD_REQUIRED",
				...(reuseChannelId !== undefined && { reuseChannelId }),
			});
			expect(result).toEqual({ channelId: null, errCode: "HOST_BUSY" });
			expect(send).toHaveBeenCalledExactlyOnceWith({
				type: "ERROR",
				code: "HOST_BUSY",
				message: "This host's agent is being stopped.",
				hostId: "host",
				...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
			});
			expect(agent.send).not.toHaveBeenCalled();
			expect(ctx.pendingRequests.size).toBe(0);
		},
	);

	it("sends no SPAWN for a marked host through restart or bulk respawn", async () => {
		const ctx = {
			stoppingAgents: new Set(["host"]),
			channels: new Map([["channel", { hostId: "host", status: "live" }]]),
			pendingRequests: new Map(),
		} as unknown as SharedSessionContext;
		const manager = new ChannelLifecycleManager(ctx, {} as StateBroadcaster);
		const agent = { send: vi.fn() };
		const restart = manager as unknown as {
			sendRestartSpawn: (agent: unknown, msg: unknown, hostId: string) => Promise<unknown>;
		};
		expect(
			await restart.sendRestartSpawn(
				agent,
				{ type: "SPAWN", requestId: "request", channelId: "channel" },
				"host",
			),
		).toEqual({ ok: false, channelId: null, errCode: "HOST_BUSY" });
		const onOk = vi.fn();
		const onErr = vi.fn();
		await manager.spawnChannelsForHost("host", agent as never, onOk, onErr);
		expect(agent.send).not.toHaveBeenCalled();
		expect(ctx.pendingRequests.size).toBe(0);
		expect(onOk).not.toHaveBeenCalled();
		expect(onErr).not.toHaveBeenCalled();
	});
});

describe("#726 storeSnapshot", () => {
	it("keeps one snapshot per channel: each one stored replaces the last", () => {
		const dbs = openTestDatabases();
		try {
			const spoolDal = new SpoolDAL(dbs.spool);
			const updateCacheIndex = vi.fn();
			const ctx = {
				spoolDal,
				channels: new Map([["ch", {}]]),
				// What a chunker that tracks no channel answers.
				chunker: { flush: vi.fn(), bumpSeq: vi.fn(), getNextSeq: () => 1 },
				metaDal: { updateCacheIndex },
			} as unknown as SharedSessionContext;
			const lifecycle = new ChannelLifecycleManager(ctx, {} as StateBroadcaster);
			spoolDal.insertChunk({
				channelId: "ch",
				seq: 1,
				kind: "output",
				dataBlob: Buffer.from("ls\r\n"),
				uncompressedLen: 4,
			});

			lifecycle.storeSnapshot("ch", { serialized: "one", cols: 80, rows: 24 });
			const last = lifecycle.storeSnapshot("ch", { serialized: "two", cols: 80, rows: 24 });

			const chunks = spoolDal.getChunksByChannel("ch");
			expect(chunks.map((c) => [c.seq, c.kind])).toEqual([
				[1, "output"],
				[3, "snapshot"],
			]);
			expect(chunks[1]?.id).toBe(last);
			expect(lifecycle.buildAttachPayload("ch").snapshot).toEqual({
				serialized: "two",
				cols: 80,
				rows: 24,
			});
			expect(updateCacheIndex).toHaveBeenLastCalledWith("ch", last, 2);
		} finally {
			dbs.close();
		}
	});
});

describe("#1123 CHANNEL_CREATED announces the row's own times", () => {
	const OLD = "2020-01-01T00:00:00.000Z";

	/** Spawn through sendSpawnAndWait on a real MetaDAL; return the row and the observer's CHANNEL_CREATED. */
	async function spawnAndObserve(revive: boolean) {
		const dbs = openTestDatabases();
		try {
			const dal = new MetaDAL(dbs.meta);
			const host = dal.createHost({ type: "local", label: "here" });
			dal.createSession({ id: "sess-old", hostId: host.id, status: "active" });
			dal.createSession({ id: "sess-new", hostId: host.id, status: "active" });
			if (revive) {
				dal.createChannel({
					id: "ch-1",
					sessionId: "sess-old",
					status: "dead",
					cols: 80,
					rows: 24,
				});
				// A terminal created long ago, whose end left updated_at at the same old time.
				dbs.meta
					.prepare("UPDATE channels SET created_at = ?, updated_at = ? WHERE id = ?")
					.run(OLD, OLD, "ch-1");
			}

			const observerMessages: ProtocolMessage[] = [];
			const observer = makeWsClient("observer", (m) => observerMessages.push(m as ProtocolMessage));
			const pendingRequests = new Map<string, (msg: ProtocolMessage) => void>();
			const ctx = {
				stoppingAgents: new Set<string>(),
				clients: new Map([[observer.id, observer]]),
				channels: new Map(),
				pendingRequests,
				metaDal: dal,
				scheduler: { trackChannel: vi.fn() },
				chunker: { trackChannel: vi.fn() },
				sessions: new Map(),
				agents: new Map(),
				hubLogger: null,
				primaryToken: null,
			} as unknown as SharedSessionContext;
			const manager = new ChannelLifecycleManager(ctx, new StateBroadcaster(ctx));

			const spawner = makeWsClient("spawner");
			const spawnPromise = manager.sendSpawnAndWait({
				agent: { connected: true, send: vi.fn() } as never,
				spawnMsg: {
					type: "SPAWN",
					requestId: "req-1",
					channelId: "ch-1",
					cols: 100,
					rows: 30,
				} as import("@lasterm/shared").AgentSpawnMessage,
				clientId: spawner.id,
				hostId: host.id,
				session: { id: "sess-new" },
				client: spawner as never,
				resolvedShell: "/bin/bash",
				resolvedArgs: [],
				resolvedCwd: undefined,
				resolvedDirectProcess: false,
				resolvedLaunchProfileId: undefined,
				cols: 100,
				rows: 30,
				...(revive && { reuseChannelId: "ch-1" }),
			});
			pendingRequests.get("req-1")?.({
				type: "SPAWN_OK",
				requestId: "req-1",
				channelId: "ch-1",
			} as AgentSpawnOkMessage);
			await spawnPromise;

			const created = observerMessages.filter((m) => m.type === "CHANNEL_CREATED");
			expect(created).toHaveLength(1);
			return { row: dal.getChannel("ch-1"), msg: created[0] as ChannelCreatedMessage };
		} finally {
			dbs.close();
		}
	}

	it("a revived channel announces the refreshed updated_at, not its creation time", async () => {
		const { row, msg } = await spawnAndObserve(true);
		expect(row?.createdAt).toBe(OLD);
		expect(row?.updatedAt).not.toBe(OLD);
		expect(msg.createdAt).toBe(OLD);
		expect(msg.updatedAt).toBe(row?.updatedAt);
	});

	it("a new channel announces both times as its row holds them", async () => {
		const { row, msg } = await spawnAndObserve(false);
		expect(msg.createdAt).toBe(row?.createdAt);
		expect(msg.updatedAt).toBe(row?.updatedAt);
	});
});
