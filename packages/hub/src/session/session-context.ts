/**
 * SharedSessionContext — mutable runtime state shared across all sub-managers.
 * Each sub-manager receives a reference to this context in its constructor
 * so they can read/write the same Maps without circular constructor deps.
 */

import type { AgentConfig, ChannelStatus, LiveCwd, SessionStatus } from "@lasterm/shared";
import type { ConfigResolver } from "../config.js";
import type { LogDetail } from "../logging/log-detail.js";
import type { MetaDAL } from "../storage/meta.js";
import type { SpoolDAL } from "../storage/spool.js";
import type { AgentConnection } from "./agent-connection.js";
import type { OutputChunker } from "./output-chunker.js";
import type { QuitFence } from "./quit-fence.js";
import type { WsClient } from "./session-manager.js";
import type { SnapshotScheduler } from "./snapshot-scheduler.js";

/**
 * The configuration to launch an agent with now. It is the hub's startup
 * configuration, except for the daemon log's file count, read from config.toml
 * as it is at this moment (#646): Settings changes it while the hub runs, and it
 * reaches the next daemon started, local or remote. Nothing else is read again:
 * the socket must not move under a running hub.
 */
export function agentLaunchConfig(
	ctx: Pick<SharedSessionContext, "agentConfig" | "configResolver">,
): AgentConfig {
	// A partial resolver, as some tests build, has no agent configuration.
	const current = ctx.configResolver?.agentConfig?.logFilesKept;
	const { logLevel } = ctx.agentConfig;
	return {
		...ctx.agentConfig,
		// Detail is asked of a running agent, by LOG_DETAIL, and goes to its own
		// files (#1339): at these levels its usual log keeps what it ships with.
		...((logLevel === "debug" || logLevel === "trace") && { logLevel: "info" }),
		...(current !== undefined && { logFilesKept: current }),
	};
}

/**
 * Maps remain readable and teardown can remove dead state, but revival writes
 * are private to commits. ReadonlyMap also makes forEach expose a readonly map.
 */
export type CommitProtectedMap<K, V> = ReadonlyMap<K, V> & Pick<Map<K, V>, "delete" | "clear">;
/** The session DAL is narrowed too; otherwise it re-exposes createSession. */
export type SessionMetaDAL = Omit<MetaDAL, "createSession" | "sessions"> & {
	readonly sessions: Omit<MetaDAL["sessions"], "createSession">;
};

export interface RevivalCommits {
	adoptAgent(fence: QuitFence, hostId: string, agent: AgentConnection): void;
	persistSession(fence: QuitFence, hostId: string, state: SessionState): void;
	createSession(
		fence: QuitFence,
		input: { id: string; hostId: string; status: SessionStatus },
	): void;
}

// ─── Session-acquisition state machine types ──────────────────────────────────

/**
 * A Lease represents a single spawn-intent's claim on a SessionAcquisition.
 * release(lease) is idempotent (per-lease `released` flag).
 *
 * _acq is an internal back-reference to the owning SessionAcquisition so that
 * release() can ALWAYS remove the lease from acq.leases even after commit()
 * deletes the acq from ctx.acquisitions (P2). This keeps the refcount accurate
 * in both the pre-commit and post-commit regimes (Fix A).
 */
export interface Lease {
	readonly id: string;
	/** hostId this lease is for — for diagnostics */
	readonly hostId: string;
	/** acqId this lease belongs to */
	readonly acqId: string;
	/** clientId of the WsClient that issued this spawn-intent.
	 * Used by the prompt re-target logic: when the prompt owner disconnects,
	 * the disconnect handler searches other live leases for a connected candidate. */
	readonly clientId: string;
	/** Set to true by release(); prevents double-release */
	released: boolean;
	/** Internal back-reference to the owning acq — set by acquire()/join(), never reassigned */
	readonly _acq: SessionAcquisition;
}

/**
 * SessionAcquisition — the single authority for a host while connecting.
 *
 * State machine:
 *   CONNECTING  → commit() → session active, acq deleted (P2)
 *   CONNECTING  → fail()   → FAILED, acq deleted
 *   CONNECTING  → close()  → CLOSING, acq deleted, controller aborted
 *   CLOSING     → (terminal, joins refused)
 *   FAILED      → (terminal, joins refused)
 *   RECONNECTING (reserved for invariant 10 follow-up — same structure)
 *
 * P1: All state mutations are synchronous (check-and-mutate in one block, no
 *     await between reading state and writing it).
 * P2: acq exists ONLY while CONNECTING/RECONNECTING. Deleted on commit().
 * P3: leases.size is the refcount. reap when size===0 and no channels.
 */
export interface SessionAcquisition {
	readonly id: string;
	readonly hostId: string;
	/** The client to which the initiating connection reports its result. */
	readonly initiatorClientId?: string;
	/** The authenticated window that may authorize a one-time migration. */
	migrationClient?: WsClient;
	state: "CONNECTING" | "RECONNECTING" | "CLOSING" | "FAILED";
	readonly controller: AbortController;
	/** Shared promise all waiters await. Resolved by commit(), rejected by fail()/close(). */
	readonly connectPromise: Promise<SessionState>;
	/** Internal resolver/rejecter for connectPromise — called exactly once. */
	_resolve: (s: SessionState) => void;
	_reject: (e: Error) => void;
	/** Live spawn-intents; refCount = leases.size */
	readonly leases: Set<Lease>;
}

/**
 * Unified pending prompt entry — covers host-key verify, agent-verify, and passphrase
 * prompts. Keyed by promptId (globally unique). ownerAcqId ties each prompt to the
 * acquisition that issued it, enabling safe cleanup by owner identity.
 */
export interface PendingPrompt {
	readonly ownerAcqId: string;
	readonly hostId: string;
	readonly timer: ReturnType<typeof setTimeout> | null;
	readonly resolve: (result: unknown) => void;
	/** clientId of the WsClient currently owning this prompt (re-targetable on disconnect). */
	clientId: string;
	// PromptContext-owned prompt routing metadata.
	/** Globally unique prompt id (ULID). Carried on wire, echoed in response. */
	promptId?: string;
	/** PromptContext id that owns this prompt. */
	contextId?: string;
	/** Discriminator for the prompt type. */
	type?: "passphrase" | "host_verify" | "agent_verify" | "elevation" | "daemon_migration";
	/** Monotonic counter incremented on every (re)send / retarget. */
	deliveryEpoch?: number;
	/** Payload needed to re-send this prompt to a new route (retarget). */
	resendPayload?: unknown;
}

// PromptContext types.

/**
 * PromptContext — stable owner of a prompt sequence for one connect/test/elevation flow.
 *
 * Owner identity:
 *   - "session" kind: id === acqId of the SessionAcquisition that started it.
 *   - "test" / "elevation" kinds: id is a fresh ULID.
 *
 * routeClientId is the single live client that receives prompts NOW. It is mutable
 * via retarget() — all in-flight and future prompts of this context route to the
 * current routeClientId.
 *
 * state transitions:
 *   OPEN → clearContext() → CLOSED (terminal, all pending resolved null, all maps cleaned)
 */
export interface PromptContext {
	readonly id: string;
	readonly kind: "session" | "test" | "elevation" | "daemon_migration";
	readonly hostId: string;
	/** The live client that receives this context's prompts. Mutable via retarget(). */
	routeClientId: string;
	/** Terminal flag — set synchronously in clearContext() before any async work. */
	state: "OPEN" | "CLOSED";
	/** Set of promptIds belonging to this context (in-flight). */
	prompts: Set<string>;
}

export interface ElevationPromptOwner {
	readonly hostId: string;
	readonly sessionId: string;
	readonly owner: "spawn" | "channel-restart";
	readonly operationId: string;
	readonly channelId?: string;
}

export interface ChannelState {
	sessionId: string;
	hostId: string;
	status: ChannelStatus;
	/** clientId set — empty when orphan */
	clients: Set<string>;
	/** Absent when the terminal has none of its own: its agent's default (#583). */
	shell?: string;
	args?: string[];
	cwd?: string;
	cols: number;
	rows: number;
	directProcess?: boolean;
	dynamicTitle: string | null;
	processTitle: string | null;
	displayTitle: string;
	/**
	 * Its working directory as its agent last said it (CWD_CHANGE, #834).
	 * Kept in memory only, and never in `cwd`, which stays the directory it
	 * starts in. Absent until the agent says it, and once the terminal ends.
	 */
	liveCwd?: LiveCwd;
	/**
	 * The `channelClock` reading when this terminal last started, as its
	 * SPAWN_OK arrived. Absent for one this run did not start: restored from
	 * meta.db, it started before anything was asked (#599).
	 */
	startedAt?: number;
	/**
	 * Set when a live restart of this run failed after its DESTROY before the
	 * run's exit was heard (#1113): the next exit of this entry is taken as the
	 * terminal's end and says the hub ended it (`killed`, or `stopped` while
	 * its agent is stopped or the hub quits). That is the destroyed run's exit,
	 * unless the DESTROY's teardown failed or a replacement started after the
	 * restart's timeout, when it is that live shell's. It goes with this entry:
	 * a new run replaces it, and a reconnect's or a restart's SPAWN_OK clears it.
	 */
	restartFailed?: true;
}

/** Host id → target route → fingerprint trusted for this hub run. */
export type TrustedOnceFingerprints = Map<string, Map<string, string>>;

/** The key trusted once for this host on this route in this hub run, if any. */
export function trustedOnceFor(
	cache: TrustedOnceFingerprints,
	hostId: string,
	route: string,
): string | undefined {
	return cache.get(hostId)?.get(route);
}

/** Trust `fingerprint` for this host on this route for the rest of the hub run. */
export function trustOnce(
	cache: TrustedOnceFingerprints,
	hostId: string,
	route: string,
	fingerprint: string,
): void {
	const routes = cache.get(hostId);
	if (routes === undefined) cache.set(hostId, new Map([[route, fingerprint]]));
	else routes.set(route, fingerprint);
}

export interface SessionState {
	id: string;
	hostId: string;
	status: SessionStatus;
	/** Whether this hub last reached this session's terminals through a remote daemon. */
	sshTerminalsKept?: boolean;
	sshDaemonPeer?: SshDaemonPeer;
}

/** The authenticated SSH account and server that hold a session's terminals. */
export interface SshDaemonPeer {
	readonly username: string;
	readonly fingerprint: string;
}

/** A new transport must reach the daemon that may still hold these terminals. */
export function holdsSshDaemonTerminals(
	ctx: Pick<SharedSessionContext, "channels">,
	session: SessionState | undefined,
): boolean {
	return session?.sshTerminalsKept === true && hasLiveHostTerminals(ctx, session.hostId);
}

export function hasLiveHostTerminals(
	ctx: Pick<SharedSessionContext, "channels">,
	hostId: string,
): boolean {
	for (const channel of ctx.channels.values()) {
		if (channel.hostId === hostId && channel.status !== "dead") return true;
	}
	return false;
}

export interface SharedSessionContext {
	/** Hub-owned latch. Once QUITTING, revival work can never be committed again. */
	quitState: "RUNNING" | "QUITTING";
	/** Incremented synchronously with quitState so async revival work can fence itself. */
	quitEpoch: number;
	/**
	 * Set for good when the hub stops, a quit's teardown or not (#1415). Its
	 * agents' connections end because it closes them, and meta.db closes next:
	 * from then on nothing is started or reconnected, and no session is closed,
	 * so the next hub finds its terminals. Apart from `quitState`: without a
	 * quit, the terminals of a daemon run on, and their ends are not the hub's.
	 */
	stopping: boolean;
	/** hostId → AgentConnection */
	agents: CommitProtectedMap<string, AgentConnection>;
	/** hostId → SessionState */
	sessions: CommitProtectedMap<string, SessionState>;
	/** The only route by which a local revival becomes externally visible. */
	commits: RevivalCommits;
	/** channelId → ChannelState */
	channels: Map<string, ChannelState>;
	/** clientId → WsClient */
	clients: Map<string, WsClient>;
	/** hostId → pending reconnect timer */
	reconnectTimers: Map<string, ReturnType<typeof setTimeout>>;
	/**
	 * hostId → AbortController for the in-flight reconnect attempt.
	 * Stored so closeSession() can abort a start() that is awaiting SSH handshake.
	 * The controller is created when the reconnect timer fires and cleared when the
	 * attempt settles (success or failure) or is aborted.
	 */
	reconnectAbortControllers: Map<string, AbortController>;
	/** Crash-loop tracking for local agent restarts: hostId → { count, windowStart } */
	restartTracking: Map<string, { count: number; windowStart: number }>;
	/**
	 * Hosts whose agent this hub is stopping on purpose, to replace it. Their
	 * terminals that end meanwhile were ended by the hub: `stopped` (#580, #592).
	 */
	stoppingAgents: Set<string>;
	/**
	 * Hosts their user disconnected (#648). The hub does not reach for one of
	 * them again by itself — no reconnect after a lost link, none for a window
	 * attaching, no start nobody asked for — until someone acts on it: Connect,
	 * Reconnect, a terminal opened or restarted there. Kept in memory only: a
	 * hub that restarts has forgotten it, and reaches its hosts as it always did.
	 */
	userDisconnectedHosts: Set<string>;
	/**
	 * Hosts whose SSH server refused the socket forwarding a remote daemon is
	 * reached through (#765), each with the route it was seen on. The hub
	 * reaches that host's daemon through the relay from the start (#755) until
	 * the route changes or a person's Connect or Reconnect asks the server
	 * again. Kept in memory only: a hub that restarts tries again.
	 */
	socketForwardingRefusals: import("./remote-daemon.js").SocketForwardingRefusals;
	/**
	 * Dead channels a SPAWN is bringing back under their own id, from the
	 * moment it was accepted until the hub has its answer. A second one naming
	 * the same channel meanwhile is refused: two windows following "When a
	 * terminal ends" on one terminal must not start it twice (#592).
	 */
	startingChannels: Set<string>;
	/**
	 * Ticks once for each terminal that starts and each question put to an
	 * agent about the terminals it holds (#599). An answer speaks of the
	 * terminals as they were when it was asked, so one started since — its
	 * `startedAt` later than the question — is not the one it speaks of: a
	 * daemon saying it has no such channel was not asked about that shell.
	 */
	channelClock: number;
	/** requestId → callback for pending agent responses */
	pendingRequests: Map<string, (msg: import("@lasterm/shared").ProtocolMessage) => void>;
	/**
	 * Host id → target route → the latest fingerprint trusted once for this hub
	 * run (trust_once, not persisted); a later answer for the same host and route
	 * replaces it. Kept per host: an answer about one saved host is never trust
	 * for another on the same route (#1228). Read and written through
	 * `trustedOnceFor` and `trustOnce`.
	 */
	trustedOnceFingerprints: TrustedOnceFingerprints;
	/** Per-host SHA256 of agent binary trusted for this session only (trust_once). */
	trustedAgentSha256: Map<string, string>;
	/** channelId → timestamps of recent BELL messages (sliding window for rate limiting) */
	bellTimestamps: Map<string, number[]>;
	/** channelId → timestamps of recent NOTIFICATION messages (sliding window for rate limiting) */
	notificationTimestamps: Map<string, number[]>;
	/** hostId → cached elevation secret + expiry (TTL 15 min) */
	elevationCache: Map<string, { secret: string; expiresAt: number }>;
	/** Per-host cached passphrase (opt-in "remember for session"). Cleared on hub restart. */
	passphraseCache: Map<string, { secret: string; expiresAt: number }>;
	/** channelId → pending title debounce timer for DB writes */
	titleDebounceTimers: Map<string, ReturnType<typeof setTimeout>>;
	/** channelId → pending process title debounce timer for DB writes */
	processTitleDebounceTimers: Map<string, ReturnType<typeof setTimeout>>;
	/** Optional callback to resolve the current write-lock holder for a channel */
	getWriteLockHolder: ((channelId: string) => string | null) | null;
	/** Terminal recordings (#80); set by SessionManager. */
	recorder: import("./recorder.js").SessionRecorder | null;
	/** Pastes on their way from a window to an agent (#1014); set by SessionManager. */
	pastes: import("./paste-relay.js").PasteRelay | null;
	/** DALs */
	metaDal: SessionMetaDAL;
	spoolDal: SpoolDAL;
	/** Scheduler, chunker */
	scheduler: SnapshotScheduler;
	chunker: OutputChunker;
	/** Config */
	agentConfig: AgentConfig;
	configResolver: ConfigResolver | null;
	/** Per-channel logger registry */
	loggerRegistry: import("../logging/index.js").LoggerRegistry | null;
	/** Structured logger for hub operations (injected by SessionManager constructor) */
	hubLogger: import("../logging/hub-logger.js").HubLogger | null;
	/** Detailed logging, per machine (#1339). Null without a logs folder, as some tests run. */
	logDetail: LogDetail | null;
	/** The security events of SECURITY.md § 7.1; SSH connects and disconnects are recorded here. */
	security: import("../logging/security-log.js").SecurityLog;
	/** Primary auth token for daemon agent authentication */
	primaryToken: string | null;
	/**
	 * This hub's key, from `hub-key` in its state directory: sent in the AUTH of
	 * every daemon connection so the daemon gives this hub its own channels
	 * (#127). Null for a manager built without one, as tests do: its AUTH then
	 * carries an empty key, which every daemon refuses. Never logged.
	 */
	hubKey: string | null;
	/**
	 * Session-acquisition state machine (P1/P2/P3 redesign — invariants 1–9).
	 * Replaces the old acquiringSessions + sessionWaiters pair.
	 *
	 * hostId → SessionAcquisition (exists only while CONNECTING or RECONNECTING).
	 * Identity rule: every removal/abort is guarded
	 *   `if (ctx.acquisitions.get(hostId) === acq) …`
	 * Leases replace the old sessionWaiters counter; refCount = acq.leases.size.
	 */
	acquisitions: Map<string, SessionAcquisition>;
	/**
	 * Unified pending-prompt registry: promptId → PendingPrompt.
	 * Covers host-key verify, agent-verify, and passphrase prompts.
	 * Each entry carries ownerAcqId for cleanup by owner identity (invariant 5).
	 */
	pendingPrompts: Map<string, PendingPrompt>;
	// ── PromptContext routing layer ───────────────────────────────────────────
	/**
	 * contextId → PromptContext.
	 * The new routing model: each connect/test/elevation flow owns one context.
	 *
	 * Required — initialized in SessionManager constructor.
	 */
	promptContexts: Map<string, PromptContext>;
	/**
	 * elevation PromptContext id → owning session/channel operation.
	 * Used by closeSession()/destroyChannel() to cancel pending elevation prompts
	 * without clearing independent test-connect contexts for the same host.
	 */
	elevationPromptOwners?: Map<string, ElevationPromptOwner>;
	/**
	 * promptId → contextId reverse index for O(1) response routing.
	 * Populated by prompt(), cleared by respond() / clearContext().
	 *
	 * Required — initialized in SessionManager constructor.
	 */
	promptIndex: Map<string, string>;
}
