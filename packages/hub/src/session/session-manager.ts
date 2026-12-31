import { sameSshTarget, sshAddress, targetRoute } from "../ssh-route.js";
import { diagnose, noteDetail } from "./diagnose.js";
import { agentAdaptsInput, agentStreamsPaste } from "./input-modes.js";
import { PasteRelay } from "./paste-relay.js";
/**
 * SessionManager — coordinator for hub session management.
 *
 * Owns all runtime state (sessions, channels, agents, clients maps) via a
 * SharedSessionContext and delegates work to four focused sub-managers:
 *
 *   StateBroadcaster        — WS state sync, title management, rate-limiting
 *   ChannelLifecycleManager — spawn, restart, destroy, respawn, spool
 *   SshConnectionManager    — auth prompts, host-key verify, reconnect, test-connect
 *   AgentConnectionManager  — agent wiring, daemon attach, warm restart, startup
 *
 * The public API of SessionManager is unchanged — all callers (ws-handler, REST routes)
 * continue to talk to SessionManager exclusively.
 */

import type {
	AgentAttachMessage,
	AgentAttachOkMessage,
	AgentChannelStateMessage,
	AgentConfig,
	AgentCwdQueryMessage,
	AgentEnvMessage,
	AgentEnvQueryMessage,
	AgentSpawnMessage,
	AgentSyncedMessage,
	AuthPromptMessage,
	AuthPromptResponseMessage,
	ChannelEndReason,
	ChannelSizeMessage,
	ElevationMethod,
	EndedOutput,
	EnvMode,
	ErrorMessage,
	Host,
	HostConnectingMessage,
	InputMessage,
	LiveCwd,
	PasteCancelMessage,
	PasteMessage,
	ProtocolMessage,
	ResizeMessage,
	StateSyncMessage,
	StopKeepingAgentResponse,
	TestConnectMessage,
	TransferSyncEntry,
	UiAttachOkMessage,
	UiSpawnMessage,
} from "@lasterm/shared";
import {
	buildChannel,
	DEFAULT_AGENT_CONFIG,
	ErrorCode,
	generateId,
	isValidUlid,
	validateCustomCommand,
} from "@lasterm/shared";
import { terminalsText, transfersText } from "../api/host-connection.js";
import { HUB_VERSION } from "../build-version.js";
import type { ConfigResolver, GcConfig } from "../config.js";
import { DetailFiles } from "../logging/detail-files.js";
import { programName } from "../logging/detail-values.js";
import type { HubLogger } from "../logging/hub-logger.js";
import type { LoggerRegistry } from "../logging/index.js";
import { LogDetail } from "../logging/log-detail.js";
import { discardingSecurityLog, type SecurityLog } from "../logging/security-log.js";
import {
	findKnownHostKeys,
	judgeAgainstKnownHosts,
	readUserKnownHosts,
} from "../ssh/known-hosts.js";
import type { DatabaseManager } from "../storage/db.js";
import { LogDetailDAL } from "../storage/log-detail-dal.js";
import { MetaDAL } from "../storage/meta.js";
import { RecordingsDAL } from "../storage/recordings.js";
import type { SshDaemonEndpoint } from "../storage/sessions-dal.js";
import { SpoolDAL } from "../storage/spool.js";
import type { TransferConnectOutcome } from "../transfers/transfer-service.js";
import { type AgentConnection, AgentRefusedHub } from "./agent-connection.js";
import { AgentConnectionManager, SshTargetChangedError } from "./agent-connection-manager.js";
import { AgentBinaryDecisionNeeded, DeployError, getBinaryCacheDir } from "./agent-deployer.js";
import { stopLocalAgent } from "./agent-launcher.js";
import { AgentRetirement, isOlderVersion } from "./agent-retirement.js";
import { HostKeyRejectedError, notResumedReason, sshConnectErrorCode } from "./auth-cancelled.js";
import {
	ChannelLifecycleManager,
	HOST_NOT_FOUND_MESSAGE,
	SshDaemonInventoryError,
} from "./channel-lifecycle-manager.js";
import { inventoryFacts } from "./daemon-inventory.js";
import { requestDaemonStop } from "./daemon-stop.js";
import { DownloadHolds } from "./download-holds.js";
import {
	type HostConnectionFacts,
	terminalsEndedByDisconnect,
	terminalsEndedByReconnect,
	terminalsOutliveConnection,
} from "./host-connection.js";
import { hostDefaultProfile, resolveHostOs } from "./host-profile-menu.js";
import {
	hostDisconnectedMessage,
	hostReconnecting,
	hostUnreachableMessage,
} from "./host-reachability.js";
import { liveCwdOf } from "./live-cwd.js";
import { OutputChunker } from "./output-chunker.js";
import {
	clearContext,
	clearElevationContextsForSession,
	openContext,
	clientDisconnect as promptClientDisconnect,
	prompt as promptCtx,
	reconnectContextId,
	trackElevationContext,
} from "./prompt-context.js";
import { pinJumpKey, type ResolvedJump, resolveJump } from "./proxy-jump.js";
import {
	assertQuitFence,
	captureQuitFence,
	HubQuittingError,
	type QuitFence,
} from "./quit-fence.js";
import { SessionRecorder } from "./recorder.js";
import {
	DaemonUnreachable,
	hostKeepsDaemon,
	InstalledRelayMismatch,
	NoRunningDaemon,
	REMOTE_STATE_DIR_COMMAND,
	rememberSocketForwardingRefused,
	remoteDaemonPaths,
	remoteDaemonStopCommand,
	socketForwardingRefusedForRoute,
	windowsDaemonStopCommand,
} from "./remote-daemon.js";
import * as Acq from "./session-acquisition.js";
import {
	agentLaunchConfig,
	type ChannelState,
	hasLiveHostTerminals,
	holdsSshDaemonTerminals,
	type Lease,
	type SessionAcquisition,
	type SessionMetaDAL,
	type SessionState,
	type SharedSessionContext,
	trustedOnceFor,
	trustOnce,
} from "./session-context.js";
import { SnapshotScheduler } from "./snapshot-scheduler.js";
import {
	envNamesIgnoreCase,
	reportDirectoryField,
	resolveEnvironmentChanges,
	spawnEnvironmentFields,
	spawnEnvMode,
	wantsLoginShell,
} from "./spawn-environment.js";
import { type GcPassStats, SpoolGarbageCollector } from "./spool-gc.js";
import type { SshAgentDeployOptions } from "./ssh-agent.js";
import { SshAgent } from "./ssh-agent.js";
import { SshConnectionManager } from "./ssh-connection-manager.js";
import { selectSshDaemon, sshDaemonRoute } from "./ssh-daemon-selection.js";
import { posixAbsolutePath } from "./ssh-file-transport.js";
import { SshPortForwarding } from "./ssh-port-forwarding.js";
import { StateBroadcaster } from "./state-broadcaster.js";

/** What a dead terminal brought back by a SPAWN has of its own (#583). */
interface ReusedTerminal {
	cwd?: string;
	shell?: string;
	args?: string[];
	/** The launch profile it was first started from. */
	launchProfileId?: string;
	/** Started as a process of its own rather than a shell. */
	directProcess?: boolean;
	/** The method it was elevated with, when it was started elevated. */
	elevationMethod?: ElevationMethod;
	/** Its size, as a restart sends it. */
	cols: number;
	rows: number;
}

export interface WsClient {
	id: string;
	send: (msg: ProtocolMessage) => void;
	attachedChannels: Set<string>;
}

/**
 * `client` as a SPAWN naming itself `requestId` is answered through it: the
 * SPAWN_OK and every ERROR sent through it carry that id (#777).
 *
 * A window's socket carries every ERROR the hub has for it, an ATTACH refused
 * or a write lock denied among them, and most name no host: the id is what
 * tells the SPAWN's answer from the rest. Everything that answers one goes
 * through the client its SPAWN is handled with, so this marks all of them,
 * however deep in the spawn they are sent. Prompts go through it untouched.
 */
export function answeringSpawn(client: WsClient, requestId: string | undefined): WsClient {
	if (requestId === undefined) return client;
	return {
		id: client.id,
		attachedChannels: client.attachedChannels,
		send: (msg) =>
			client.send(
				msg.type === "ERROR" || msg.type === "SPAWN_OK" || msg.type === "HOST_CONNECTING"
					? { ...msg, requestId }
					: msg,
			),
	};
}

const ATTACH_TIMEOUT_MS = 5_000;
const ATTACH_RECONNECT_BUDGET_MS = 6_000;

class PublishedDaemonInventoryLost extends Error {
	private readonly notifiedWindows = new Set<string>();

	constructor() {
		super("The agent connection closed while reading its terminals.");
	}

	notify(client: WsClient, hostId: string, deduplicate: boolean): void {
		if (deduplicate) {
			if (this.notifiedWindows.has(client.id)) return;
			this.notifiedWindows.add(client.id);
		}
		client.send({ type: "ERROR", code: "SSH_CONNECT_FAILED", message: this.message, hostId });
	}
}

interface ReachHostOptions {
	readonly onFailure?: ((error: unknown) => void) | undefined;
	readonly daemonOnly?: { readonly onHostStored?: (() => void) | undefined };
	readonly authorizeSshPorts?: boolean | undefined;
	readonly resumeTerminal?: boolean | undefined;
	readonly recoverDaemon?: boolean;
	readonly migrationClientId?: string | undefined;
	readonly notifyJoinedInventoryLoss?: boolean;
	readonly implicitTerminalOpen?: boolean;
}

interface SharedRelayRetry {
	readonly result: Promise<{
		connected: boolean;
		agent: SshAgent | null;
		error: unknown;
		notification: ErrorMessage | undefined;
	}>;
	readonly notified: Set<string>;
}
/** Both phases fit before the pane's twelve-second reply deadline. */
const ATTACH_RESPONSE_BUDGET_MS = ATTACH_RECONNECT_BUDGET_MS + ATTACH_TIMEOUT_MS;
const AGENT_CLOSE_TIMEOUT_MS = 2_000;
/** How long an agent has to say what its environment is (#576). */
const ENV_QUERY_TIMEOUT_MS = 5_000;

/** What came of asking a host's agent for its environment (#576). */
export type AgentEnvironmentOutcome =
	| { readonly kind: "ok"; readonly env: Record<string, string>; readonly os: string }
	/** No agent of this host is connected to this hub. */
	| { readonly kind: "not-connected" }
	/** The agent did not answer in time. */
	| { readonly kind: "timeout" };

/** How long an agent has to read a terminal's directory afresh (#834). */
const CWD_QUERY_TIMEOUT_MS = 2_000;

/**
 * What came of asking a terminal's agent for its working directory, read
 * afresh (#834). Where it could not be asked, or did not answer in time,
 * `last` is what it said last, which the asker may use as it sees fit.
 */
export type ChannelCwdOutcome =
	| { readonly kind: "ok"; readonly live: LiveCwd }
	/** No terminal by that id is running here, or its agent no longer has it. */
	| { readonly kind: "not-found" }
	/** No agent of its host is connected to this hub. */
	| { readonly kind: "not-connected"; readonly last: LiveCwd | null }
	/** The agent did not answer in time. */
	| { readonly kind: "timeout"; readonly last: LiveCwd | null };

/** What came of asking to replace the agent serving a host. */
export type ReplaceAgentOutcome =
	| { readonly replaced: true; readonly message: string }
	| {
			readonly replaced: false;
			readonly message: string;
			/**
			 * Set when the agent refused because other hubs hold channels there
			 * (#127): asking again with `force` ends them too.
			 */
			readonly code?:
				| typeof ErrorCode.OTHER_HUBS_HOLD_CHANNELS
				| typeof ErrorCode.HOST_BUSY
				| typeof ErrorCode.TRANSFERS_WOULD_STOP
				| typeof ErrorCode.OTHER_HOST_TERMINALS
				| typeof ErrorCode.NO_DAEMON_CONNECTION
				| typeof ErrorCode.AGENT_UPDATE_STORE_ONLY
				| typeof ErrorCode.AGENT_INVENTORY_UNKNOWN
				| typeof ErrorCode.TERMINALS_SHOWN_ENDED;
			/** How many, when the agent said. */
			readonly otherOwnerChannels?: number;
			/** With TRANSFERS_WOULD_STOP: the transfers of the host that would stop (#833). */
			readonly transfers?: number;
			/** How many of `transfers` are downloads (#840). */
			readonly downloads?: number;
	  };

/** The uploads to each host, as the session manager weighs them (#833). */
export interface HostTransfers {
	/** How many uploads to this host are running or queued: they hold its connection. */
	activeOn(hostId: string): number;
	/** Its connection is being closed on purpose: they stop, interrupted, and resume on a retry. */
	interruptOn(hostId: string): void;
	/** A remote host's agent connected, whoever connected it: what waited for that goes on (#860). */
	hostConnected?(hostId: string): void;
	/** Write to meta.db what the uploads hold, before the agents stop: the hub quits (#860). */
	saveNow?(): void;
	/**
	 * The interrupted uploads, for STATE_SYNC (#860), as a window of `viewerTokenId` reads them:
	 * whether each is from its device (#837).
	 */
	interruptedUploads?(viewerTokenId?: string | null): TransferSyncEntry[];
}

/** What came of DELETE /api/sessions/:id. */
export type CloseSessionOutcome =
	| "closed"
	| "busy"
	/**
	 * Transfers of the host would stop, and `force` did not say to: nothing was
	 * done. `downloads`: how many of them are downloads (#840), when any.
	 */
	| { readonly transfersWouldStop: number; readonly downloads?: number };

/** What came of asking to connect, reconnect or disconnect a host (#648). */
export type HostConnectionOutcome =
	/** The local host: it has no connection to act on. */
	| { readonly kind: "not-ssh" }
	| { readonly kind: "quitting" }
	| { readonly kind: "busy" }
	/** Another connection of the host is being made, which a daemon-only one never joins (#701). */
	| { readonly kind: "connecting-already" }
	/** `daemon_only` on a host whose stored OS is not linux or darwin (#701). */
	| { readonly kind: "daemon-not-possible" }
	/** `daemon_only` on a host connected otherwise than through its daemon (#701). */
	| { readonly kind: "no-daemon-connection" }
	/**
	 * Closing the connection would end terminals, and `force` did not say to:
	 * nothing was done. `transfers`: the uploads it would stop too, when any.
	 */
	| {
			readonly kind: "terminals-would-end";
			readonly terminals: number;
			readonly transfers?: number;
			/** How many of `transfers` are downloads (#840). */
			readonly downloads?: number;
	  }
	/** Closing the connection would stop transfers to or from the host (#833, #840), and `force` did not say to. */
	| {
			readonly kind: "transfers-would-stop";
			readonly transfers: number;
			readonly downloads?: number;
	  }
	/** Connected already. */
	| { readonly kind: "connected" }
	/**
	 * Being reached. The host's session says how that ends, and so does
	 * `done`, true once connected; it never rejects. `ended` terminals ended
	 * with the connection a Reconnect closed first.
	 */
	| { readonly kind: "connecting"; readonly ended: number; readonly done: Promise<boolean> }
	| { readonly kind: "disconnected"; readonly ended: number };

function isAgentChannelNotFoundError(err: unknown, channelId: string): err is ErrorMessage {
	if (typeof err !== "object" || err === null) return false;
	const maybeErr = err as Partial<ErrorMessage>;
	if (maybeErr.type !== "ERROR") return false;
	if (maybeErr.channelId !== undefined && maybeErr.channelId !== channelId) return false;
	if (maybeErr.code === "CHANNEL_NOT_FOUND") return true;
	return typeof maybeErr.message === "string" && /channel .*not found/i.test(maybeErr.message);
}

export type StopKeepingAgentOutcome =
	| { kind: "done"; response: StopKeepingAgentResponse }
	| {
			kind: "error";
			status: number;
			code: string;
			message: string;
			terminals?: number;
			otherOwnerChannels?: number;
			transfers?: number;
			/** How many of `transfers` are downloads (#840). */
			downloads?: number;
	  };

/** The refusal of a `localOnly` SPAWN for a host that is not local (#1236). */
export const LOCAL_ONLY_REFUSAL = "This folder can only open on this computer's local host.";

const EXPLORER_PROFILE_UNAVAILABLE =
	"The selected launch profile is no longer available on the local host.";

function validExplorerProfileRequest(msg: UiSpawnMessage): boolean {
	const cwd = msg.cwd;
	// This is the lexical Windows rule in the Explorer command. Existence is checked by Desktop.
	return (
		msg.explorerProfile === true &&
		msg.localOnly === true &&
		isValidUlid(msg.launchProfileId) &&
		typeof cwd === "string" &&
		cwd.length <= 258 &&
		/^[A-Za-z]:\\/.test(cwd) &&
		![...cwd].some((character) => {
			const codepoint = character.codePointAt(0) ?? 0;
			return codepoint < 0x20 || codepoint === 0x7f || (codepoint >= 0xd800 && codepoint <= 0xdfff);
		}) &&
		!cwd.includes("${") &&
		!cwd.includes("\\\\") &&
		msg.shell === undefined &&
		msg.args === undefined &&
		msg.env === undefined &&
		msg.directProcess === undefined &&
		msg.elevated === undefined &&
		msg.reuseChannelId === undefined
	);
}

export class SessionManager {
	// ─── Shared runtime state ─────────────────────────────────────────────────
	private readonly ctx: SharedSessionContext;
	/** Full DAL facade stays private; shared and public paths cannot create sessions unfenced. */
	private readonly metaDal: MetaDAL;
	readonly sshPorts: SshPortForwarding;

	// ─── Sub-managers ─────────────────────────────────────────────────────────
	private readonly broadcaster: StateBroadcaster;
	private readonly lifecycle: ChannelLifecycleManager;
	private readonly sshMgr: SshConnectionManager;
	private readonly agentMgr: AgentConnectionManager;
	/** The uploads to each host (#833): they hold its connection as its terminals do. */
	private transfers: HostTransfers | null = null;
	/** The downloads that read from each host (#840). */
	private readonly downloads = new DownloadHolds((hostId) => {
		// An upload still running says when it ends.
		if (this.transfersOn(hostId) === 0) this.transfersEnded(hostId);
	});
	/** Replaces an agent older than this hub once it holds nothing of it (#805). */
	private readonly retirement: AgentRetirement;
	/**
	 * Hosts whose acquisition reaches a daemon and nothing else (#701): no
	 * other Connect joins it, since none asked for that.
	 */
	private readonly daemonOnlyReaches = new Set<string>();
	private readonly relayRetryBindings = new WeakMap<Error, SshDaemonEndpoint>();
	private readonly relayRetries = new WeakMap<SessionAcquisition, SharedRelayRetry>();
	private readonly implicitRelayOpens = new WeakSet<SessionAcquisition>();

	// ─── Spool GC (owned by coordinator) ─────────────────────────────────────
	private readonly gc: SpoolGarbageCollector;

	constructor(
		private readonly dbManager: DatabaseManager,
		gcConfig?: GcConfig,
		agentConfig?: AgentConfig,
		configResolver?: ConfigResolver,
		hubLogger?: HubLogger,
		loggerRegistry?: LoggerRegistry,
		logsDir?: string,
		securityLog?: SecurityLog,
	) {
		const metaDal = new MetaDAL(dbManager.meta);
		this.metaDal = metaDal;
		const spoolDal = new SpoolDAL(dbManager.spool);
		const resolvedAgentConfig: AgentConfig = agentConfig ?? { ...DEFAULT_AGENT_CONFIG };

		const scheduler = new SnapshotScheduler((channelId) => {
			const ch = ctx.channels.get(channelId);
			return ch ? ctx.agents.get(ch.hostId) : undefined;
		});
		const chunker = new OutputChunker(spoolDal);

		const agents = new Map<string, import("./agent-connection.js").AgentConnection>();
		const sessions = new Map<string, import("./session-context.js").SessionState>();

		// Build the shared context — all sub-managers share these Maps
		const ctx: SharedSessionContext = {
			quitState: "RUNNING",
			quitEpoch: 0,
			stopping: false,
			agents,
			sessions,
			commits: {
				adoptAgent: (fence, hostId, agent) => {
					assertQuitFence(ctx, fence);
					if (ctx.stoppingAgents.has(hostId)) {
						void agent.close();
						throw new Error("This host's agent is being stopped.");
					}
					if (agent instanceof SshAgent && agent.usedRemoteDaemon && agent.selectedDaemonRoute) {
						const host = ctx.metaDal.getHost(hostId);
						if (!host || sshDaemonRoute(ctx.metaDal, host) !== agent.selectedDaemonRoute) {
							void agent.close();
							throw new SshTargetChangedError();
						}
					}
					const previous = agents.get(hostId);
					if (previous && previous !== agent) this.sshPorts.release(hostId, previous);
					agents.set(hostId, agent);
					const session = sessions.get(hostId);
					// Uploads that waited for this host's connection go on (#860), told
					// once the commit is done, whoever made the connection.
					const transfers = this.transfers;
					if (
						transfers?.hostConnected !== undefined &&
						agent.connected &&
						ctx.metaDal.getHost(hostId)?.type === "ssh"
					) {
						setImmediate(() => {
							if (ctx.agents.get(hostId) === agent && agent.connected)
								transfers.hostConnected?.(hostId);
						});
					}
					// The session went active before this agent was the host's: what
					// only it knows is said again now (#79, #722, #765, #755).
					if (
						agent instanceof SshAgent &&
						agent.connected &&
						(agent.usedRemoteDaemon ||
							agent.sftpSupport?.offered === false ||
							agent.socketForwardingRefused ||
							agent.remoteDaemonUnavailable !== null) &&
						session?.status === "active"
					) {
						this.broadcaster.announceSessionState(hostId);
					}
					// Preserve the previous transport and peer if publishing this connection fails.
					if (session !== undefined && agent.connected) {
						if (agent instanceof SshAgent) session.sshTerminalsKept = agent.usedRemoteDaemon;
						else delete session.sshTerminalsKept;
						if (
							agent instanceof SshAgent &&
							agent.usedRemoteDaemon &&
							agent.authenticatedPeer !== undefined
						) {
							session.sshDaemonPeer = agent.authenticatedPeer;
							if (agent.remoteDaemonPaths !== undefined) {
								const host = ctx.metaDal.getHost(hostId);
								if (host !== undefined) {
									const route = sshDaemonRoute(ctx.metaDal, host);
									const existing = ctx.metaDal.sessions.sshDaemonEndpoint(hostId);
									const sameEndpoint =
										existing?.route === route &&
										existing.dir === agent.remoteDaemonPaths.dir &&
										existing.channel === agent.remoteDaemonChannel;
									ctx.metaDal.sessions.saveSshDaemonEndpoint(hostId, {
										sessionId: session.id,
										route,
										...agent.authenticatedPeer,
										channel: agent.remoteDaemonChannel,
										dir: agent.remoteDaemonPaths.dir,
										recovering:
											agent.recoveringRemoteDaemon || (sameEndpoint && existing.recovering === 2)
												? 2
												: 0,
										...(sameEndpoint &&
											existing.binarySha256 != null && {
												binarySha256: existing.binarySha256,
											}),
										migrationState: sameEndpoint ? (existing.migrationState ?? null) : null,
									});
								}
							}
						} else {
							delete session.sshDaemonPeer;
							if (
								agent instanceof SshAgent &&
								ctx.metaDal.sessions.sshDaemonEndpoint(hostId)?.recovering === 2
							) {
								ctx.metaDal.sessions.forgetSshDaemonSession(hostId, session.id);
							}
						}
					}
				},
				persistSession(fence, hostId, state) {
					assertQuitFence(ctx, fence);
					sessions.set(hostId, state);
				},
				createSession(fence, input) {
					assertQuitFence(ctx, fence);
					metaDal.createSession(input);
				},
			},
			channels: new Map(),
			clients: new Map(),
			reconnectTimers: new Map(),
			reconnectAbortControllers: new Map(),
			restartTracking: new Map(),
			stoppingAgents: new Set(),
			userDisconnectedHosts: new Set(),
			socketForwardingRefusals: new Map(),
			startingChannels: new Set(),
			channelClock: 0,
			pendingRequests: new Map(),
			trustedOnceFingerprints: new Map(),
			trustedAgentSha256: new Map(),
			bellTimestamps: new Map(),
			notificationTimestamps: new Map(),
			elevationCache: new Map(),
			passphraseCache: new Map(),
			titleDebounceTimers: new Map(),
			processTitleDebounceTimers: new Map(),
			// P1/P2/P3 state machine — replaces acquiringSessions + sessionWaiters
			acquisitions: new Map(),
			pendingPrompts: new Map(),
			// PromptContext routing layer — required, initialized here.
			promptContexts: new Map(),
			elevationPromptOwners: new Map(),
			promptIndex: new Map(),
			getWriteLockHolder: null,
			recorder: null,
			pastes: null,
			metaDal,
			spoolDal,
			scheduler,
			chunker,
			agentConfig: resolvedAgentConfig,
			configResolver: configResolver ?? null,
			loggerRegistry: loggerRegistry ?? null,
			hubLogger: hubLogger ?? null,
			logDetail: null,
			// createServer always passes the hub's; only a manager built on its own,
			// as tests do, records nothing.
			security: securityLog ?? discardingSecurityLog(),
			primaryToken: null,
			hubKey: null,
		};
		this.ctx = ctx;
		ctx.pastes = new PasteRelay(ctx);

		this.broadcaster = new StateBroadcaster(ctx);
		this.sshPorts = new SshPortForwarding(
			metaDal,
			(hostId) =>
				this.hostIsBeingStopped(hostId) || this.isQuitting()
					? null
					: this.connectedSshAgent(hostId),
			(hostId, label) =>
				this.broadcaster.broadcastToAllClients({
					type: "ERROR",
					code: ErrorCode.SSH_PORTS_ROUTE_CHANGED,
					hostId,
					message: `SSH ports for ${label} stopped after its SSH route changed. Connect or reconnect the host to resume them.`,
				}),
			(hostId) => diagnose(this.ctx, "warn", "Could not update SSH ports", { hostId }),
		);
		this.lifecycle = new ChannelLifecycleManager(ctx, this.broadcaster);
		this.agentMgr = new AgentConnectionManager(ctx, this.broadcaster, this.lifecycle);
		this.sshMgr = new SshConnectionManager(
			ctx,
			this.broadcaster,
			this.lifecycle,
			this.agentMgr,
			(hostId, agent) => this.acceptSshPorts(hostId, agent),
		);
		// Break the circular reference: AgentConnectionManager needs SshConnectionManager
		this.agentMgr.sshMgr = this.sshMgr;

		this.retirement = new AgentRetirement(ctx, {
			release: (hostId, agent) => this.releaseAgent(hostId, agent),
			startLocalAgent: (hostId, sessionId) => this.startLocalAgentAgain(hostId, sessionId),
			transfersOn: (hostId) => this.transfersOn(hostId),
			downloadHolds: (hostId) => this.downloads.holds(hostId),
			reconnectIfDropped: (hostId) => this.reconnectAfterUnconfirmedStop(hostId),
		});
		this.lifecycle.onAgentMayBeIdle = (hostId) => {
			void this.retirement.retireIfIdle(hostId);
		};

		// Wire reconnect callback for restartChannel on SSH hosts
		this.lifecycle.onReconnectAgent = async (hostId: string): Promise<boolean> => {
			if (this.hostIsBeingStopped(hostId)) return false;
			const reconnectFence = captureQuitFence(ctx);
			const host = ctx.metaDal.getHost(hostId);
			if (host?.type !== "ssh") return false;

			// A reconnect publishes its agent before the daemon's list is taken up
			// (#1169): until then that agent is not the host's yet, so this waits
			// for it, and judges what is there once it is over.
			if (this.lifecycle.adoptionSettled(hostId) !== undefined) {
				if ((await this.adoptionRefusal(hostId)) !== undefined) return false;
				if (this.hostIsBeingStopped(hostId)) return false;
			}

			// A live agent is the connection to use, not a reason to open another.
			// A remote daemon serves one connection at a time and quietly displaces
			// the rest, so a second one leaves the hub writing into a socket
			// nothing reads any more: output still arrives on the connection the
			// daemon kept, and every keystroke goes nowhere.
			const reachable = ctx.agents.get(hostId);
			if (reachable?.connected === true) return true;

			// A connection already on its way, for a terminal or asked for from the
			// host's menu (#648): its outcome is this one's. Dialling beside it
			// would be the second connection to one daemon described above.
			const connecting = ctx.acquisitions.get(hostId);
			if (connecting !== undefined) {
				try {
					await connecting.connectPromise;
				} catch {
					return false;
				}
				return !this.hostIsBeingStopped(hostId) && ctx.agents.get(hostId)?.connected === true;
			}

			// Snapshot the session entry BEFORE any await so we can currency-check it
			// after start() returns (mirrors the invariant-10 guard in scheduleReconnect).
			const sessionBefore = ctx.sessions.get(hostId);
			if (!sessionBefore) return false;
			const sessionId = sessionBefore.id;

			// The same route as the first connection: a host behind a bastion is
			// reached no other way (#609). Nothing new is pinned on the way.
			const route = resolveJump(
				host,
				ctx.metaDal,
				ctx.configResolver?.sshConfig?.trustKnownHosts === true,
			);
			if (route.kind === "refused") {
				console.error(`[lasterm-ssh] cannot reconnect ${hostId}: ${route.message}`);
				ctx.logDetail?.recorder.refused(hostId, "jump_host");
				return false;
			}

			// Need a WS client to construct prompt/deploy callbacks. The reconnect
			// PromptContext routes by live ctx.clients at prompt time, not this captured client.
			const firstClientId = [...ctx.clients.keys()].sort()[0];
			const firstClient = firstClientId ? ctx.clients.get(firstClientId) : undefined;
			if (!firstClient) return false;
			const reconnectCtxId = reconnectContextId(sessionId);
			const sendPromptCancel = (routeClientId: string, msg: Record<string, unknown>) => {
				ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
			};

			// Mirror scheduleReconnect's abort model: create an AbortController and
			// register it so closeSession() (which aborts reconnectAbortControllers) can
			// cancel an in-flight passphrase/TOFU prompt or SSH handshake, preventing a
			// stale prompt from caching a secret for an already-closed session.
			// Identity-guarded on settle so a concurrent newer attempt is not clobbered.
			//
			// Abort-before-overwrite: if scheduleReconnect already registered a controller
			// for this host, abort it before overwriting — so its pending auth prompt is
			// cleared at handoff time rather than left orphaned in PromptContext state.
			const existingAcOnReconnect = ctx.reconnectAbortControllers.get(hostId);
			if (existingAcOnReconnect) existingAcOnReconnect.abort();
			const ac = new AbortController();
			ctx.reconnectAbortControllers.set(hostId, ac);

			try {
				const promptAuth = this.sshMgr.buildPromptAuth(firstClient, ac.signal, reconnectCtxId);
				const deployOpts = this._buildDeployOpts(hostId, host);
				const keepsDaemon = hostKeepsDaemon(
					host,
					ctx.configResolver?.sshConfig?.remoteDaemon === true,
				);
				const { selection, peer, reachOnly, changed } = selectSshDaemon(
					ctx,
					host,
					sessionBefore,
					keepsDaemon,
				);
				if (changed && selection.isolated) return false;
				const sshAgent = new SshAgent(
					host,
					promptAuth,
					deployOpts,
					agentLaunchConfig(ctx),
					keepsDaemon,
					reachOnly,
					peer,
					false,
					selection,
				);
				sshAgent.detail = ctx.logDetail?.recorder.connection(host.id) ?? null;

				const hostKey = targetRoute(host, (id) => sshAddress(ctx.metaDal.getHost(id)));
				const storedFp = ctx.metaDal.getHostFingerprint(hostId, hostKey);
				const sessionTrustedFp =
					hostKey === null
						? undefined
						: trustedOnceFor(ctx.trustedOnceFingerprints, hostId, hostKey);

				await sshAgent.start(
					storedFp,
					sessionTrustedFp,
					ac.signal,
					route.kind === "jump" ? route.jump : undefined,
				);

				// Post-await currency re-check (mirrors scheduleReconnect invariant 10):
				// closeSession() may have deleted the session entry while start() was
				// awaiting the SSH handshake. If the session is gone or was replaced
				// (different id), close the fresh agent and bail — do NOT wire/store/revive.
				if (
					this.hostIsBeingStopped(hostId) ||
					ac.signal.aborted ||
					ctx.reconnectAbortControllers.get(hostId) !== ac ||
					ctx.sessions.get(hostId)?.id !== sessionId
				) {
					sshAgent.close();
					return false;
				}

				const finishing = this.agentMgr.finishSshConnection(
					host,
					sessionId,
					sshAgent,
					true,
					reconnectFence,
					ac.signal,
				);
				if (finishing !== undefined) await finishing;
				await this.lifecycle.adoptWhatTheDaemonHolds(hostId, sshAgent);
				if (!ac.signal.aborted) this.acceptSshPorts(hostId, sshAgent);
				return true;
			} catch {
				return false;
			} finally {
				if (ctx.reconnectAbortControllers.get(hostId) === ac) {
					ctx.reconnectAbortControllers.delete(hostId);
				}
				clearContext(ctx, reconnectCtxId, sendPromptCancel);
			}
		};

		const recordingsDal = new RecordingsDAL(dbManager.spool);
		this.gc = new SpoolGarbageCollector(spoolDal, metaDal, gcConfig, {
			logger: hubLogger ?? null,
			recordings: recordingsDal,
			beforePass: () => ctx.recorder?.retryPendingEnds(),
		});
		ctx.recorder = new SessionRecorder({
			dal: recordingsDal,
			now: () => performance.now(),
			wallNow: () => new Date(),
			capBytes: (gcConfig?.recordingMaxTotalMb ?? 1024) * 1024 * 1024,
			broadcast: (msg) => this.broadcaster.broadcastToAllClients(msg),
			log: (level, msg, detail, channelId, fields) => {
				if (hubLogger) hubLogger.log(level, msg, fields);
				else console.warn(msg);
				noteDetail(ctx, level, detail, undefined, channelId);
			},
			sendAttach: (hostId, channelId, requestId) => {
				const agent = ctx.agents.get(hostId);
				if (!agent?.connected) return false;
				agent.send({ type: "ATTACH", channelId, requestId });
				return true;
			},
			agentMatchesHub: (hostId) =>
				ctx.agents.get(hostId)?.helloMessage?.agentVersion === HUB_VERSION,
			pendingRequests: ctx.pendingRequests,
			titleOf: (channelId) => this.broadcaster.resolveDisplayTitle(channelId),
			purge: (ids) => {
				void this.gc.purgeRecordings(ids);
			},
		});
		if (logsDir !== undefined && configResolver !== undefined) {
			ctx.logDetail = new LogDetail({
				dal: new LogDetailDAL(dbManager.meta),
				files: new DetailFiles(logsDir, {
					onLoss: () => {
						// The hub's own output, which every way of starting it has. Not a
						// log file: that folder is what fails.
						console.error(
							"[lasterm] ERROR detailed logging: lines are being lost, their files cannot be written",
						);
					},
				}),
				logsDir,
				hubVersion: HUB_VERSION,
				level: configResolver.logConfig.level,
				quietConfig: () => configResolver.stopAskingForDetail(),
				isCurrent: (hostId, agent) => agents.get(hostId) === agent,
				announce: () =>
					this.broadcaster.broadcastToAllClients({ type: "CONFIG_CHANGED", scope: "logging" }),
			});
		}
		// Before any channel is adopted: rows a crash left open, deletions a stop cut short.
		ctx.recorder.recoverAtStart();
		this.gc.start();
	}

	// ─── Lifecycle ────────────────────────────────────────────────────────────

	setGetWriteLockHolder(fn: (channelId: string) => string | null): void {
		this.ctx.getWriteLockHolder = fn;
	}

	async ensureLocalHost(): Promise<string> {
		return this.agentMgr.ensureLocalHost();
	}

	async startup(): Promise<void> {
		return this.agentMgr.startup();
	}

	/**
	 * Atomically latch this hub against revival, then abort work which was already
	 * acquiring a session or reconnecting. The latch is deliberately owned by the
	 * hub/session supervisor, never by the agent it is about to stop.
	 */
	beginQuit(): void {
		if (this.ctx.quitState === "QUITTING") return;
		// What the uploads hold reaches meta.db before anything stops (#860).
		this.transfers?.saveNow?.();
		this.ctx.quitState = "QUITTING";
		this.ctx.quitEpoch++;
		this.lifecycle.stopInventoryEndRetries();
		Acq.shutdownAll(this.ctx);
		for (const timer of this.ctx.reconnectTimers.values()) clearTimeout(timer);
		this.ctx.reconnectTimers.clear();
		for (const controller of this.ctx.reconnectAbortControllers.values()) controller.abort();
		this.ctx.reconnectAbortControllers.clear();
	}

	async stopLocalAgent(): Promise<import("./agent-launcher.js").AgentStopResult> {
		return stopLocalAgent(this.ctx.agentConfig.socketPath);
	}

	isQuitting(): boolean {
		return this.ctx.quitState === "QUITTING";
	}

	async shutdown(): Promise<void> {
		// Latched first: the close of an agent below reads as its loss, and a
		// reconnection, that one or one under way, would outlive this hub.
		this.ctx.stopping = true;
		this.ctx.quitState = "QUITTING";
		this.ctx.quitEpoch++;
		this.lifecycle.stopInventoryEndRetries();
		this.downloads.shutdown();
		// Abort all in-flight acquisitions before awaiting agent close so no
		// connect/start continuation can outlive a slow agent teardown.
		Acq.shutdownAll(this.ctx);
		for (const timer of this.ctx.reconnectTimers.values()) clearTimeout(timer);
		this.ctx.reconnectTimers.clear();
		for (const ac of this.ctx.reconnectAbortControllers.values()) ac.abort();
		this.ctx.reconnectAbortControllers.clear();
		for (const timer of this.ctx.titleDebounceTimers.values()) clearTimeout(timer);
		this.ctx.titleDebounceTimers.clear();
		for (const timer of this.ctx.processTitleDebounceTimers.values()) clearTimeout(timer);
		this.ctx.processTitleDebounceTimers.clear();
		for (const contextId of [...this.ctx.promptContexts.keys()]) {
			clearContext(this.ctx, contextId);
		}
		// Defensive sweep for any malformed pending prompt that is missing its context.
		for (const [, p] of this.ctx.pendingPrompts) {
			if (p.timer !== null) clearTimeout(p.timer);
			p.resolve(null);
		}
		this.ctx.pendingPrompts.clear();
		this.ctx.elevationCache.clear();
		this.ctx.scheduler.shutdown();
		this.ctx.chunker.shutdown();
		this.ctx.recorder?.shutdown();
		this.gc.stop();
		await this.sshPorts.shutdown();
		const closing = [...this.ctx.agents];
		const agentCloseResults = await Promise.allSettled(
			closing.map(([, agent]) => closeAgentWithTimeout(agent)),
		);
		for (const [i, result] of agentCloseResults.entries()) {
			if (result.status === "rejected") {
				diagnose(this.ctx, "warn", "agent close failed during shutdown", {
					hostId: (closing[i] as (typeof closing)[number])[0],
					err: result.reason instanceof Error ? result.reason.message : String(result.reason),
				});
			}
		}
		this.ctx.agents.clear();
		this.ctx.clients.clear();
		this.ctx.channels.clear();
		this.ctx.sessions.clear();
		await this.ctx.logDetail?.close();
	}

	// ─── DAL accessors ────────────────────────────────────────────────────────

	/** Detailed logging, per machine (#1339); null without a logs folder. */
	get logDetail(): LogDetail | null {
		return this.ctx.logDetail;
	}

	setPrimaryToken(token: string): void {
		this.ctx.primaryToken = token;
	}

	setHubKey(key: string): void {
		this.ctx.hubKey = key;
	}

	/**
	 * Name who is told once the hub changed a host on its own (#789): its OS
	 * detected, its shells discovered, a key or an agent hash pinned, the local
	 * host created again, a setting stored on it. Every such write goes through
	 * this manager's DAL, which tells only of one that changed something.
	 */
	onHostChanged(listener: () => void): void {
		this.metaDal.hosts.onHostChanged(listener);
	}

	onLaunchProfilesChanged(listener: () => void): void {
		this.metaDal.launchProfiles.onChanged(listener);
	}

	getMetaDal(): SessionMetaDAL {
		return this.metaDal;
	}

	/**
	 * Whether a SPAWN or a restart is starting this terminal again: claimed
	 * before its SPAWN goes and until the agent answers (#592). Its row stays
	 * dead meanwhile, and no purge may delete it (#1118).
	 */
	isChannelStarting(channelId: string): boolean {
		return this.ctx.startingChannels.has(channelId);
	}

	/**
	 * Delete the output of channels just deleted from meta.db, in the spool
	 * GC's bounded batches (#786). Resolves once it is gone; never rejects.
	 */
	purgeChannelOutput(channelIds: readonly string[]): Promise<GcPassStats> {
		this.lifecycle.forgetPurgedInventoryEnds(channelIds);
		return this.gc.purge(channelIds);
	}

	// ─── Client registry ──────────────────────────────────────────────────────

	addClient(client: WsClient): void {
		this.broadcaster.addClient(client);
	}

	removeClient(clientId: string): void {
		try {
			this.ctx.pastes?.clientGone(clientId);
			promptClientDisconnect(this.ctx, clientId, (newClientId, msg) => {
				const newClient = this.ctx.clients.get(newClientId);
				newClient?.send(msg as unknown as ProtocolMessage);
			});
		} finally {
			// broadcaster.removeClient runs LAST — after all retargeting — so that
			// ctx.clients still contains the departing client while PromptContext ops
			// send PROMPT_CANCEL and retarget prompts. It runs even when those threw:
			// a client left in ctx.clients is counted as still connected.
			this.broadcaster.removeClient(clientId);
		}
	}

	getOthersCount(callerClientId?: string): number {
		let others = 0;
		for (const [clientId, client] of [...this.ctx.clients.entries()]) {
			if (!client || typeof client.send !== "function") {
				this.ctx.clients.delete(clientId);
				continue;
			}
			if (clientId !== callerClientId) others++;
		}
		return others;
	}

	getClientsForChannel(channelId: string): WsClient[] {
		return this.broadcaster.getClientsForChannel(channelId);
	}

	// ─── State broadcast ──────────────────────────────────────────────────────

	/** STATE_SYNC, for a window of `viewerTokenId`: the uploads say whether they are from its device. */
	getStateSnapshot(viewerTokenId: string | null = null): StateSyncMessage {
		const snapshot = this.broadcaster.getStateSnapshot();
		// What a restart, a window that left or a closed connection interrupted (#860).
		const transfers = this.transfers?.interruptedUploads?.(viewerTokenId) ?? [];
		return transfers.length > 0 ? { ...snapshot, transfers } : snapshot;
	}

	broadcastToAllClients(msg: ProtocolMessage): void {
		this.broadcaster.broadcastToAllClients(msg);
	}

	notifyChannelRenamed(channelId: string): void {
		this.broadcaster.notifyChannelRenamed(channelId);
	}

	broadcastDisplayTitles(): void {
		this.broadcaster.broadcastDisplayTitles();
	}

	resolveDisplayTitle(channelId: string): string {
		return this.broadcaster.resolveDisplayTitle(channelId);
	}

	// ─── Recordings (#80) ─────────────────────────────────────────────────────

	/** The recorder; set in the constructor. */
	get recorder(): SessionRecorder {
		const recorder = this.ctx.recorder;
		if (!recorder) throw new Error("recorder not set");
		return recorder;
	}

	/** The answer to a start whose metadata or storage could not be read. */
	private recordingStorageError(): { ok: false; status: 500; code: string; message: string } {
		return {
			ok: false,
			status: 500,
			code: "RECORDING_STORAGE_ERROR",
			message: "The recording could not be stored",
		};
	}

	/** The open recording of a terminal, or null. */
	recordingIdOf(channelId: string): string | null {
		return this.ctx.recorder?.recordingIdOf(channelId) ?? null;
	}

	/**
	 * Start recording a terminal now: it must be live in this hub and its
	 * host's agent connected. The screen is asked of the agent.
	 */
	startRecording(
		channelId: string,
	):
		| { ok: true; id: string }
		| { ok: false; status: 404 | 409 | 500; code: string; message: string; openId?: string } {
		let known: boolean;
		try {
			known = this.ctx.metaDal.getChannel(channelId) !== undefined;
		} catch {
			return this.recordingStorageError();
		}
		if (!known) {
			return { ok: false, status: 404, code: "CHANNEL_NOT_FOUND", message: "Channel not found" };
		}
		const ch = this.ctx.channels.get(channelId);
		const agent = ch ? this.ctx.agents.get(ch.hostId) : undefined;
		if (ch?.status !== "live" || !agent?.connected) {
			return {
				ok: false,
				status: 409,
				code: "CHANNEL_NOT_LIVE",
				message: "Only a running terminal whose host is connected can be recorded",
			};
		}
		let hostLabel: string;
		try {
			hostLabel = this.ctx.metaDal.getHost(ch.hostId)?.label ?? ch.hostId;
		} catch {
			return this.recordingStorageError();
		}
		const result = this.recorder.startManual({
			channelId,
			hostId: ch.hostId,
			hostLabel,
			cols: ch.cols,
			rows: ch.rows,
		});
		if ("id" in result) return { ok: true, id: result.id };
		switch (result.refused) {
			case "ALREADY_RECORDING":
				return {
					ok: false,
					status: 409,
					code: "ALREADY_RECORDING",
					message: "This terminal is already being recorded",
					...(result.openId !== undefined && { openId: result.openId }),
				};
			case "RECORDING_CAP":
				return {
					ok: false,
					status: 409,
					code: "RECORDING_CAP",
					message: "Recordings already take all the space allowed: save or discard some first",
				};
			default:
				return {
					ok: false,
					status: 500,
					code: "RECORDING_STORAGE_ERROR",
					message: "The recording could not be stored",
				};
		}
	}

	// ─── Channel operations ───────────────────────────────────────────────────

	destroyChannel(channelId: string): boolean {
		return this.lifecycle.destroyChannel(channelId);
	}

	/**
	 * What to answer a restart of this terminal with while its host is away
	 * (#605): the hub lost it and is reaching for it again. Null when it is
	 * not, or the terminal is unknown.
	 */
	hostUnreachableFor(channelId: string): ErrorMessage | null {
		const info = this.ctx.metaDal.getChannelWithHost(channelId);
		if (!info) return null;
		const status = hostReconnecting(this.ctx, info.hostId);
		if (status === null) return null;
		const label = this.ctx.metaDal.getHost(info.hostId)?.label;
		return hostUnreachableMessage(info.hostId, label, status, channelId);
	}

	async restartChannel(
		channelId: string,
		requestingClientId?: string,
	): Promise<boolean | "busy" | "saved-output"> {
		const saved = this.ctx.metaDal.getChannelWithHost(channelId);
		if (saved?.channel.endReason === "ssh_daemon_detached") return "saved-output";
		const hostId = saved?.hostId;
		// An outdated agent being replaced there (#805): the restart waits, and
		// lands on the one that replaces it.
		if (hostId !== undefined && this.retirement.isUnderWay(hostId)) {
			await this.retirement.settled(hostId);
		}
		// Its host's daemon list being taken up (#1113): the restart waits, so
		// that no exit of the run its DESTROY ends reaches that adoption, which
		// takes exits up outside the restart's hold.
		const adoption = hostId === undefined ? undefined : this.lifecycle.adoptionSettled(hostId);
		if (adoption !== undefined) {
			try {
				await adoption;
			} catch (err) {
				if (
					err instanceof AgentRefusedHub ||
					err instanceof SshDaemonInventoryError ||
					err instanceof SshTargetChangedError ||
					(err instanceof Error && err.name === "AbortError")
				)
					return false;
				throw err;
			}
		}
		if (hostId !== undefined && this.hostIsBeingStopped(hostId)) return "busy";
		if (this.isQuitting()) return false;
		// Its host is away: the reconnect has the next attempt, and a restart
		// would start one of its own beside it, aborting the reconnect's if one
		// was under way. `hostUnreachableFor` says why (#605).
		if (this.hostUnreachableFor(channelId) !== null) return false;
		// A restart asked for is someone acting on its host, which reconnects
		// it if they had disconnected it (#648).
		const restartTarget = this.ctx.metaDal.getChannelWithHost(channelId);
		const restartHostId = restartTarget?.hostId;
		if (this.ctx.startingChannels.has(channelId)) return false;
		let hostToReach: Host | undefined;
		if (restartHostId !== undefined) {
			let host = this.ctx.metaDal.getHost(restartHostId);
			if (host !== undefined && this.hostIsLocalWithHeldSshTerminals(host)) return false;
			this.userActsOnHost(restartHostId, true);
			if (host !== undefined) {
				// Let recovery finish its inventory attempt before deciding whether
				// to destroy the old run. Use the last known state if the list times out.
				const recovery = this.reachHeldDaemonForTerminal(host, requestingClientId);
				if (recovery !== undefined) {
					if (!(await recovery)) return false;
					if (this.ctx.metaDal.getChannelWithHost(channelId)?.hostId !== restartHostId)
						return false;
					if (this.hostIsBeingStopped(restartHostId)) return "busy";
					if (this.isQuitting()) return false;
					const currentHost = this.ctx.metaDal.getHost(restartHostId);
					if (currentHost === undefined || !sameSshTarget(host, currentHost)) return false;
					host = currentHost;
				}
				const transport = this.prepareTerminalTransport(host);
				if (transport === "busy") return "busy";
				if (
					transport === "released" ||
					(host.type === "ssh" &&
						this.ctx.clients.size === 0 &&
						restartTarget?.channel.status === "dead" &&
						this.ctx.agents.get(host.id)?.connected !== true)
				) {
					hostToReach = host;
				}
			}
		}
		// Two restarts may reach the same host together. Claim the channel
		// from here through the start, as a SPAWN claims it (#592).
		if (this.ctx.startingChannels.has(channelId)) return false;
		this.ctx.startingChannels.add(channelId);
		let endStart: (() => void) | undefined;
		try {
			if (hostToReach !== undefined) {
				const { id, type } = hostToReach;
				if (type === "ssh") {
					if (!(await this.reachHostOnRequest(id, hostToReach, requestingClientId))) return false;
				} else {
					const session = this.ctx.sessions.get(id);
					if (session === undefined) return false;
					try {
						await this.agentMgr.connectDaemonAgent(id, session.id);
					} catch {
						return false;
					}
				}
				if (!sameSshTarget(hostToReach, this.ctx.metaDal.getHost(id))) return false;
			}
			if (restartHostId !== undefined) {
				// Nothing restarts on an agent older than this hub that holds
				// nothing of it: it is replaced first (#805).
				await this.retirement.retireIfIdle(restartHostId);
				const agent = this.ctx.agents.get(restartHostId);
				if (agent instanceof SshAgent && agent.sharesLegacyDaemon) return "busy";
				endStart = this.retirement.startOn(restartHostId);
			}
			if (this.ctx.metaDal.getChannel(channelId)?.endReason === "ssh_daemon_detached") {
				return "saved-output";
			}
			return await this.lifecycle.restartChannel(channelId, requestingClientId);
		} finally {
			this.ctx.startingChannels.delete(channelId);
			endStart?.();
		}
	}

	async closeSession(
		sessionId: string,
		options: { readonly force?: boolean } = {},
	): Promise<CloseSessionOutcome> {
		const recorded = this.ctx.metaDal.getSession(sessionId);
		if (recorded && this.retirement.isUnderWay(recorded.hostId)) {
			await this.retirement.settled(recorded.hostId);
		}
		if (recorded && this.hostIsBeingStopped(recorded.hostId)) return "busy";
		// Uploads to a remote host go over its connection, which this closes
		// (#833); the local host's go through the hub's own file system.
		if (recorded && this.ctx.metaDal.getHost(recorded.hostId)?.type === "ssh") {
			const transfers = this.transfersOn(recorded.hostId);
			if (transfers > 0 && options.force !== true) {
				const downloads = this.downloadsOn(recorded.hostId);
				return { transfersWouldStop: transfers, ...(downloads > 0 ? { downloads } : {}) };
			}
			if (transfers > 0) this.transfers?.interruptOn(recorded.hostId);
		}
		let hostId: string | undefined;
		for (const [hId, state] of this.ctx.sessions.entries()) {
			if (state.id === sessionId) {
				hostId = hId;
				break;
			}
		}

		if (!hostId) {
			if (recorded) {
				this.ctx.metaDal.sessions.forgetSshDaemonSession(recorded.hostId, sessionId);
			}
			this.ctx.metaDal.updateSessionStatus(sessionId, "closed");
			return "closed";
		}

		// Let go of first, and closed once the terminals are killed, below.
		const agent = this.ctx.agents.get(hostId);
		if (agent) {
			this.ctx.agents.delete(hostId);
			this.sshPorts.release(hostId, agent);
		}

		// P1: Abort in-flight acquisition synchronously via state-machine primitive.
		// close() sets CLOSING before abort — joins are refused from that moment.
		// Does NOT consume leases; waiters' outer finally still calls release() harmlessly.
		// Returns the closed acq so we can clear its prompts by ownerAcqId (invariant 5).
		const closedAcq = Acq.close(this.ctx, hostId);

		const clearSend = (routeClientId: string, msg: Record<string, unknown>) => {
			this.ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
		};

		// Acquisition-owned prompts are cleared by the acquisition id. Reconnect
		// prompts are owned by the live session id and cleared separately.
		if (closedAcq) {
			clearContext(this.ctx, closedAcq.id, clearSend);
		}
		clearContext(this.ctx, reconnectContextId(sessionId), clearSend);
		clearElevationContextsForSession(this.ctx, sessionId, clearSend);

		// Asked for (DELETE /api/sessions/:id): its terminals are killed, and a
		// pane over one must not bring it back, now or later (#580, #592).
		if (agent?.connected) {
			for (const [channelId, channel] of this.ctx.channels) {
				if (channel.hostId === hostId && channel.status !== "dead") {
					agent.send({ type: "DESTROY", channelId });
				}
			}
		}
		this.lifecycle.closeSession(hostId, sessionId, "killed");
		this.ctx.metaDal.sessions.forgetSshDaemonSession(hostId, sessionId);
		// A daemon older than this hub, which now holds nothing of it, is
		// stopped rather than left running with nothing to do (#805); the next
		// terminal there starts the current one. A remote daemon whose list
		// still names the terminals just destroyed is not yet idle by it: its
		// connection is closed, and it is retired at the next connection's
		// adoption, or ends at its idle timeout (#701). Any other connection is
		// closed, the daemon left as it is.
		if (agent && !this.retirement.retireDetached(hostId, agent)) void agent.close();
		return "closed";
	}

	// ─── WS message handlers ──────────────────────────────────────────────────

	/**
	 * Build SshAgentDeployOptions for a host.
	 *
	 * No client here any more: the one question this used to route — whether a
	 * remote binary is trusted — is asked by the caller, once the connection
	 * that found it has been closed (#444).
	 */
	private _buildDeployOpts(
		hostId: string,
		host: Host,
		approvedAgentSha?: string,
	): SshAgentDeployOptions {
		const sshHostname = host.sshHost?.includes("@")
			? (host.sshHost.split("@")[1] ?? host.sshHost)
			: (host.sshHost ?? host.label);
		const binaryCache = getBinaryCacheDir();
		const pinnedSha256 = this.ctx.metaDal.getHostAgentSha256(hostId);
		const sessionTrustedAgentSha = this.ctx.trustedAgentSha256.get(hostId);
		return {
			binaryCache,
			hostname: sshHostname,
			...(pinnedSha256 != null ? { pinnedSha256 } : {}),
			...(sessionTrustedAgentSha != null ? { sessionTrustedSha256: sessionTrustedAgentSha } : {}),
			onOsDetected: (hid, os, arch) => {
				this.ctx.metaDal.updateHostOsArch(hid, os, arch);
			},
			...(approvedAgentSha !== undefined ? { approvedSha256: approvedAgentSha } : {}),
			onAgentPinned: (hid, sha256) => {
				this.ctx.metaDal.updateHostAgentSha256(hid, sha256);
			},
			onSocketForwardingRefused: (reached) => {
				rememberSocketForwardingRefused(this.ctx.socketForwardingRefusals, reached);
			},
			relayFirst: (reached) =>
				socketForwardingRefusedForRoute(reached, this.ctx.socketForwardingRefusals),
			onAgentUpdated: (hid, { besideRunningDaemon }) => {
				diagnose(
					this.ctx,
					"info",
					"session-manager: remote agent re-uploaded after SHA256 mismatch",
					{ hostId: hid, hostname: sshHostname, besideRunningDaemon },
				);
				this.broadcaster.broadcastToAllClients({
					type: "AGENT_SYNCED",
					hostId: hid,
					hostname: sshHostname,
					// Beside a daemon that was already running, the new agent is on
					// disk and the old one still answers: the host shows it outdated,
					// and offers to replace it (#456, #559).
					message: besideRunningDaemon
						? `New agent installed on ${sshHostname}; replace the running one to use it`
						: `Agent on ${sshHostname} updated to the current version`,
				} satisfies AgentSyncedMessage);
			},
		};
	}

	private failConnectingAcq(
		acq: SessionAcquisition,
		err: unknown,
		lease?: Lease | null,
		hasChannels: () => boolean = () => false,
	): void {
		const error = err instanceof Error ? err : new Error(String(err));
		Acq.fail(this.ctx, acq, error);
		const clearSend = (routeClientId: string, msg: Record<string, unknown>) => {
			this.ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
		};
		clearContext(this.ctx, acq.id, clearSend);
		if (lease !== null && lease !== undefined && !lease.released) {
			Acq.release(this.ctx, lease, hasChannels);
		}
	}

	async handleSpawn(clientId: string, msg: UiSpawnMessage): Promise<string | null> {
		this.ctx.hubLogger?.log("debug", "handleSpawn: start", { clientId, hostId: msg.hostId });
		const connected = this.ctx.clients.get(clientId);
		if (!connected) {
			this.ctx.hubLogger?.log("debug", "handleSpawn: client not found", { clientId });
			return null;
		}
		const client = answeringSpawn(connected, msg.requestId);
		if (
			msg.explorerProfile !== undefined &&
			msg.explorerProfile !== false &&
			!validExplorerProfileRequest(msg)
		) {
			client.send({
				type: "ERROR",
				code: "INVALID_INPUT",
				message: "Invalid Explorer profile request.",
			});
			return null;
		}
		let spawnFence: QuitFence;
		try {
			spawnFence = captureQuitFence(this.ctx);
		} catch (err) {
			if (!(err instanceof HubQuittingError)) throw err;
			client.send({
				type: "ERROR",
				code: "HUB_QUITTING",
				message: "Hub is quitting; local work cannot be started or restarted",
			} satisfies ErrorMessage);
			return null;
		}

		const hostId = await this.agentMgr.resolveHostId(msg.hostId);
		// A folder from File Explorer is this computer's path: refused, before
		// any session is acquired, unless the host's stored type is `local`. The
		// connection used next is not checked again (accepted in #1236).
		if (msg.localOnly === true && this.ctx.metaDal.getHost(hostId)?.type !== "local") {
			client.send({
				type: "ERROR",
				code: "INVALID_INPUT",
				message: LOCAL_ONLY_REFUSAL,
			} satisfies ErrorMessage);
			return null;
		}
		// A terminal being brought back names itself. Only a dead channel of this
		// very host qualifies: anything else would have this spawn take over a
		// terminal that is someone's, or one that is still running.
		let reuseChannelId: string | undefined;
		// What the terminal being brought back has of its own, if anything.
		let reused: ReusedTerminal | undefined;
		if (msg.reuseChannelId !== undefined) {
			const existing = this.ctx.metaDal.getChannelWithHost(msg.reuseChannelId);
			const savedOutput = existing?.channel.endReason === "ssh_daemon_detached";
			// A dead entry still in the live map is not a terminal running: it is
			// one the hub has not finished burying. Reading it as "still running"
			// is what made Restart impossible on the very terminals that need it.
			const tracked = this.ctx.channels.get(msg.reuseChannelId);
			const live = tracked !== undefined && tracked.status !== "dead" ? tracked : undefined;
			// Another SPAWN is already bringing it back, and is not live yet: two
			// windows following "When a terminal ends" over the same terminal, or
			// a Restart pressed twice (#592).
			const starting = this.ctx.startingChannels.has(msg.reuseChannelId);
			if (
				existing &&
				existing.hostId === hostId &&
				live === undefined &&
				!starting &&
				!savedOutput
			) {
				reuseChannelId = msg.reuseChannelId;
				reused = {
					...(existing.channel.cwd !== undefined && { cwd: existing.channel.cwd }),
					...(existing.channel.shell !== undefined && { shell: existing.channel.shell }),
					...(existing.channel.args !== undefined && { args: existing.channel.args }),
					...(existing.channel.launchProfileId !== undefined && {
						launchProfileId: existing.channel.launchProfileId,
					}),
					...(existing.channel.directProcess === true && { directProcess: true }),
					// Elevated as a restart reads it: the flag and its method together.
					...(existing.channel.elevated === true &&
						existing.channel.elevationMethod !== undefined && {
							elevationMethod: existing.channel.elevationMethod as ElevationMethod,
						}),
					cols: existing.channel.cols,
					rows: existing.channel.rows,
				};
			} else {
				// Spawning a stranger instead would put a terminal on screen that
				// nobody asked for, beside the one that was meant to come back.
				const reason = !existing
					? "it is not a terminal this hub knows"
					: existing.hostId !== hostId
						? "it belongs to another host"
						: savedOutput
							? "it only shows saved output; open a new terminal on this host"
							: live !== undefined
								? "it is still running"
								: "it is already starting";
				diagnose(this.ctx, "warn", "handleSpawn: refusing to reuse that channel", {
					channelId: msg.reuseChannelId,
					reason,
				});
				client.send({
					type: "ERROR",
					code: "CHANNEL_NOT_REUSABLE",
					message: `Cannot bring that terminal back: ${reason}.`,
					// Several may be brought back at once, when their host returns: the
					// refusal names the one it is about (#605).
					channelId: msg.reuseChannelId,
				} satisfies ErrorMessage);
				return null;
			}
		}
		if (reuseChannelId === undefined) {
			return this.spawnOnHost(clientId, client, msg, hostId, spawnFence, undefined, undefined);
		}
		// Claimed with no await since the check above, so that a second SPAWN
		// naming it finds it taken. It stays claimed until this one has its
		// answer: by then the terminal is live in `channels`, which refuses the
		// next one in its turn, or it did not start and may be asked for again.
		this.ctx.startingChannels.add(reuseChannelId);
		try {
			return await this.spawnOnHost(
				clientId,
				client,
				msg,
				hostId,
				spawnFence,
				reuseChannelId,
				reused,
			);
		} finally {
			this.ctx.startingChannels.delete(reuseChannelId);
		}
	}

	/**
	 * The rest of a SPAWN, once its host is known and the terminal it brings
	 * back, if any, is claimed: reach the host, then start the terminal there.
	 */
	private async spawnOnHost(
		clientId: string,
		client: WsClient,
		msg: UiSpawnMessage,
		hostId: string,
		spawnFence: QuitFence,
		reuseChannelId: string | undefined,
		reused: ReusedTerminal | undefined,
	): Promise<string | null> {
		// An outdated agent being replaced there (#805): this terminal waits,
		// and starts on the one that replaces it. Only a stop someone asked for
		// turns it away.
		if (this.retirement.isUnderWay(hostId)) await this.retirement.settled(hostId);
		if (this.hostIsBeingStopped(hostId)) {
			client.send({
				type: "ERROR",
				code: ErrorCode.HOST_BUSY,
				message: "This host's agent is being stopped.",
				hostId,
				...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
			});
			return null;
		}
		this.ctx.hubLogger?.log("debug", "handleSpawn: resolvedHostId", { hostId });
		const resolvedHost = this.ctx.metaDal.getHost(hostId);
		if (!resolvedHost) {
			diagnose(this.ctx, "warn", "handleSpawn: host not found", { hostId });
			const errorMsg: ErrorMessage = {
				type: "ERROR",
				code: "HOST_NOT_FOUND",
				message: HOST_NOT_FOUND_MESSAGE,
				hostId,
			};
			client.send(errorMsg);
			return null;
		}
		let host = resolvedHost;
		if (this.hostIsLocalWithHeldSshTerminals(host)) {
			client.send({
				type: "ERROR",
				code: ErrorCode.HOST_CHANGED,
				message: "This host still has saved SSH terminals. Restore its SSH settings to use them.",
				hostId,
				...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
			} satisfies ErrorMessage);
			return null;
		}

		this.ctx.hubLogger?.log("debug", "handleSpawn: host found", {
			hostId,
			type: host.type,
			label: host.label,
		});

		// A connected agent whose daemon's list is being taken up, with no
		// acquisition open: a reconnect's (#1169). It is not the host's yet, so
		// this waits for the adoption, and reads the agent after it. A daemon
		// that refused this hub in it is answered as such.
		// Nothing is awaited when none is under way: the acquisition below is
		// claimed within the same turn as before.
		if (
			!this.ctx.acquisitions.has(hostId) &&
			this.lifecycle.adoptionSettled(hostId) !== undefined
		) {
			const refusal = await this.adoptionRefusal(hostId);
			if (refusal !== undefined) {
				client.send({
					type: "ERROR",
					code:
						refusal instanceof AgentRefusedHub ? ErrorCode.AGENT_REFUSED_HUB : "SSH_CONNECT_FAILED",
					message: refusal.message,
					hostId,
					...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
				} satisfies ErrorMessage);
				return null;
			}
			// A replacement of an outdated agent that the list started: this
			// start goes on the agent that replaces it, as one asked earlier does.
			if (this.retirement.isUnderWay(hostId)) await this.retirement.settled(hostId);
			const currentHost = this.ctx.metaDal.getHost(hostId);
			if (currentHost === undefined || !sameSshTarget(host, currentHost)) {
				client.send({
					type: "ERROR",
					code: ErrorCode.HOST_CHANGED,
					message: "The host changed while connecting. Try opening the terminal again.",
					hostId,
					...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
				} satisfies ErrorMessage);
				return null;
			}
			host = currentHost;
		}

		// Its user disconnected it (#648). A start nobody asked for waits for
		// them, as it would for a host that is away; any other is them acting
		// on it, and reaches it again.
		if (this.ctx.userDisconnectedHosts.has(hostId)) {
			if (msg.automatic === true) {
				diagnose(this.ctx, "info", "handleSpawn: host disconnected by its user, refused", {
					hostId,
				});
				client.send(
					hostDisconnectedMessage(
						hostId,
						host.label,
						this.ctx.sessions.get(hostId)?.status ?? "closed",
						reuseChannelId,
					),
				);
				return null;
			}
			this.userActsOnHost(hostId, true);
		}

		// The hub lost this host and is reaching for it again: its reconnect has
		// the next attempt. Refused at once rather than open a second connection
		// beside that one, or wait out a host that does not answer, and said so:
		// the terminal did not fail, its host is away (#605).
		const reconnecting = hostReconnecting(this.ctx, hostId);
		if (reconnecting !== null) {
			diagnose(this.ctx, "info", "handleSpawn: host is away, refused", {
				hostId,
				hostStatus: reconnecting,
			});
			client.send(hostUnreachableMessage(hostId, host.label, reconnecting, reuseChannelId));
			return null;
		}

		let recoveryFailure: unknown;
		let recoveryAnswered = false;
		const recoveryClient: WsClient = {
			...client,
			send: (frame) => {
				if (frame.type === "ERROR") recoveryAnswered = true;
				client.send(frame);
			},
		};
		const recovery = this.reachHeldDaemonForTerminal(
			host,
			recoveryClient,
			(error) => {
				recoveryFailure = error;
			},
			true,
		);
		if (recovery !== undefined) {
			client.send({ type: "HOST_CONNECTING", hostId } satisfies HostConnectingMessage);
			if (!(await recovery)) {
				if (recoveryAnswered) return null;
				if (recoveryFailure instanceof AgentRefusedHub) {
					client.send({
						type: "ERROR",
						code: ErrorCode.AGENT_REFUSED_HUB,
						message: recoveryFailure.message,
						hostId,
						...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
					} satisfies ErrorMessage);
				} else if (this.ctx.userDisconnectedHosts.has(hostId)) {
					client.send(
						hostDisconnectedMessage(
							hostId,
							host.label,
							this.ctx.sessions.get(hostId)?.status ?? "closed",
							reuseChannelId,
						),
					);
				} else {
					client.send({
						type: "ERROR",
						code: sshConnectErrorCode(recoveryFailure),
						message:
							recoveryFailure instanceof Error ? recoveryFailure.message : "SSH connection failed",
						hostId,
						...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
					} satisfies ErrorMessage);
				}
				return null;
			}
			const currentHost = this.ctx.metaDal.getHost(hostId);
			if (currentHost === undefined || !sameSshTarget(host, currentHost)) {
				client.send({
					type: "ERROR",
					code: "SSH_CONNECT_FAILED",
					message: "The host changed while connecting. Try opening the terminal again.",
					hostId,
				} satisfies ErrorMessage);
				return null;
			}
			host = currentHost;
		}
		const stopping = this.hostIsBeingStopped(hostId);
		if (stopping || this.prepareTerminalTransport(host) === "busy") {
			client.send({
				type: "ERROR",
				code: ErrorCode.HOST_BUSY,
				message: stopping
					? "This host's agent is being stopped."
					: "Finish the current activity on this host before opening another terminal.",
				hostId,
				...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
			});
			return null;
		}
		let agent = this.ctx.agents.get(hostId);
		this.ctx.hubLogger?.log("debug", "handleSpawn: existing agent", {
			connected: agent?.connected ?? false,
		});

		// ── Acquire or join the session-acquisition state machine ─────────────────
		// For SSH hosts with no live agent: coalesce via the acquisition map.
		// P1: the slot is claimed SYNCHRONOUSLY (no await between the map check and
		//     the map.set) so two concurrent SPAWNs cannot both see empty and each
		//     create their own "starting" session.
		// biome-ignore lint/style/noNonNullAssertion: assigned before use on all non-null-returning paths
		let session: import("./session-context.js").SessionState = undefined!;
		// lease is held until the outer finally runs — invariant 2.
		let lease: Lease | null = null;
		// acq reference kept for identity re-validation after awaits — invariant 7.
		let acq: SessionAcquisition | null = null;
		// This start, counted once its agent is chosen, until the outer finally (#805).
		let endStart: (() => void) | null = null;

		// ── Single outer try/finally — release the lease on EVERY exit path ─────────
		// Invariant 2: the try wraps the entire acquisition + spawn body so all early
		// returns (follower error, leader error, session-currency checks, guard fails)
		// pass through the finally.  release() is idempotent (invariant 6), so
		// pre-commit failure paths can release early and the outer finally will no-op.
		// Invariant 3: release checks leases.size===0 && no channels → reap if needed.
		try {
			// B1: outer try wraps all paths that hold a lease (B1 fix — every early return hits this finally)
			// A connected agent whose acquisition is still open has its daemon list being
			// taken up (#1165): it is not the host's yet, so this SPAWN joins the acquisition.
			if ((!agent?.connected || this.ctx.acquisitions.has(hostId)) && host.type === "ssh") {
				// ── SSH: no live agent — use acquisition state machine ────────────────
				const wasStdio = this.ctx.sessions.get(hostId)?.sshTerminalsKept === false;
				const existing = this.ctx.acquisitions.get(hostId);

				if (existing !== undefined) {
					// ── Follower: join the in-flight acquisition ───────────────────────
					// P1: join() is synchronous; returns null if CLOSING/FAILED (invariant 9).
					const joined = Acq.join(existing, clientId);
					if (joined !== null) {
						// Follower successfully joined — hold the lease.
						lease = joined;
						acq = existing;
						this.ctx.hubLogger?.log("debug", "handleSpawn: follower joining in-flight acquire", {
							hostId,
							acqId: acq.id,
						});
						// The pane stops its own clock until the hub answers (#1034).
						client.send({ type: "HOST_CONNECTING", hostId } satisfies HostConnectingMessage);
						try {
							session = await acq.connectPromise;
						} catch (err) {
							// Leader reported failure — relay to this client too, a
							// cancelled prompt as what it is (#812).
							client.send({
								type: "ERROR",
								code: sshConnectErrorCode(err),
								message: err instanceof Error ? err.message : "SSH connection failed",
							} satisfies ErrorMessage);
							return null;
						}
						// Re-validate: session must still be current after the await (invariant 7).
						if (this.ctx.sessions.get(hostId) !== session) {
							client.send({
								type: "ERROR",
								code: "SSH_CONNECT_FAILED",
								message: "SSH session was closed during connect",
							} satisfies ErrorMessage);
							return null;
						}
						// Fall through to the spawn section with lease held.
					}
				}

				// Leader branch: either no existing acq, or follower join was refused (terminal acq).
				if (lease === null) {
					// P1: acquire() sets ctx.acquisitions[hostId] = acq SYNCHRONOUSLY, before any
					// await — this is the critical section that prevents double-session creation.
					const acquired = Acq.acquire(this.ctx, hostId, clientId);
					this.implicitRelayOpens.add(acquired.acq);
					acq = acquired.acq;
					lease = acquired.lease;

					this.ctx.hubLogger?.log("debug", "handleSpawn: leader acquiring SSH session", {
						hostId,
						acqId: acq.id,
					});

					const connectingAcq = acq; // capture for identity checks below
					const releaseConnectingLease = () =>
						[...this.ctx.channels.values()].some(
							(ch) => session != null && ch.sessionId === session.id,
						);
					try {
						// getOrCreateSession is async; the session object is created here.
						const sessionState = await this.agentMgr.getOrCreateSession(hostId, true, spawnFence);
						const neverConnected =
							sessionState.status === "starting" && sessionState.sshTerminalsKept === undefined;
						const ownsSession = (): boolean =>
							this.ctx.acquisitions.get(hostId) === connectingAcq &&
							connectingAcq.state === "CONNECTING" &&
							!connectingAcq.controller.signal.aborted &&
							this.ctx.sessions.get(hostId) === sessionState;
						// The pane stops its own clock until the hub answers: each wait of
						// the connection below has its own bound, and the host's may be
						// longer than the pane's 15 s (#1034). Every way out of the
						// connection below answers it.
						client.send({ type: "HOST_CONNECTING", hostId } satisfies HostConnectingMessage);
						// B4 fix: _connectSshAgent returns the wired agent WITHOUT setting
						// ctx.agents — we set it here, inside the commit guard. The agent is
						// live while the acq stays open through the adoption; a SPAWN seeing
						// both joins the acq (#1165).
						let connectedAgent: import("./agent-connection.js").AgentConnection;
						try {
							connectedAgent = await this._connectSshAgent(
								hostId,
								host,
								client,
								sessionState.id,
								connectingAcq.controller.signal,
								connectingAcq.id, // B3: ownerAcqId for prompt identity tracking
								undefined,
								"new-terminal",
							);
						} catch (err) {
							// On connect failure: remove the session if it was freshly started.
							if (neverConnected && ownsSession()) {
								this.settleFailedConnect(hostId, sessionState, neverConnected);
							}
							this.failConnectingAcq(
								connectingAcq,
								err instanceof Error ? err : new Error("SSH connection failed"),
								lease,
								releaseConnectingLease,
							);
							// A cancelled connection is answered nowhere else
							// (`_connectSshAgent` sends nothing once its signal is aborted),
							// and this pane, told HOST_CONNECTING, waits for an answer (#1034).
							if (connectingAcq.controller.signal.aborted) {
								client.send(
									this.ctx.userDisconnectedHosts.has(hostId)
										? hostDisconnectedMessage(
												hostId,
												host.label,
												this.ctx.sessions.get(hostId)?.status ?? "closed",
												reuseChannelId,
											)
										: ({
												type: "ERROR",
												code: "SSH_CONNECT_FAILED",
												message: `The connection to ${host.label} was cancelled.`,
											} satisfies ErrorMessage),
								);
							} else if (err instanceof AgentRefusedHub) {
								client.send({
									type: "ERROR",
									code: ErrorCode.AGENT_REFUSED_HUB,
									hostId,
									message: err.message,
								} satisfies ErrorMessage);
							}
							return null;
						}

						// Connect succeeded — commit: P1 synchronous guarded step (invariant 7).
						// Guard: map identity + state + signal + session currency.
						// B4 fix: ctx.agents.set is done HERE, inside the guard; the acq is
						// deleted by commit() after the daemon's list is taken up (#1165).
						if (ownsSession()) {
							// P2: the agent is visible (connected) while the adoption below runs and
							// the acq stays open until it is over: a SPAWN meeting both joins the
							// acq instead of taking the fast path (#1165).
							this.ctx.commits.adoptAgent(spawnFence, hostId, connectedAgent);
							try {
								await this.lifecycle.adoptWhatTheDaemonHolds(
									hostId,
									connectedAgent,
									connectingAcq.controller.signal,
								);
							} catch (err) {
								if (err instanceof AgentRefusedHub) {
									this.releaseAgent(hostId, connectedAgent);
									void connectedAgent.close();
									if (ownsSession()) this.settleFailedConnect(hostId, sessionState, neverConnected);
								}
								throw err;
							}
						}
						if (!ownsSession()) {
							// Guard failed — session aborted/replaced during connect (invariant 7).
							// connectedAgent was wired but the acq is stale — close it.
							void connectedAgent.close();
							this.failConnectingAcq(
								connectingAcq,
								new Error("SSH connect aborted"),
								lease,
								releaseConnectingLease,
							);
							client.send(
								this.ctx.userDisconnectedHosts.has(hostId)
									? hostDisconnectedMessage(
											hostId,
											host.label,
											this.ctx.sessions.get(hostId)?.status ?? "closed",
											reuseChannelId,
										)
									: ({
											type: "ERROR",
											code: "SSH_CONNECT_FAILED",
											message: "SSH session was closed during connect",
										} satisfies ErrorMessage),
							);
							return null;
						}
						if (
							connectedAgent instanceof SshAgent &&
							connectedAgent.usedRemoteDaemon &&
							(this.ctx.agents.get(hostId) !== connectedAgent || !connectedAgent.connected)
						) {
							throw new PublishedDaemonInventoryLost();
						}
						Acq.commit(this.ctx, connectingAcq, sessionState);
						if (connectedAgent instanceof SshAgent) this.acceptSshPorts(hostId, connectedAgent);
						clearContext(this.ctx, connectingAcq.id);
						session = sessionState;
					} catch (err) {
						this.failConnectingAcq(connectingAcq, err, lease, releaseConnectingLease);
						if (err instanceof PublishedDaemonInventoryLost) {
							err.notify(client, hostId, false);
						} else if (err instanceof AgentRefusedHub || err instanceof SshDaemonInventoryError) {
							client.send({
								type: "ERROR",
								code:
									err instanceof AgentRefusedHub
										? ErrorCode.AGENT_REFUSED_HUB
										: "SSH_CONNECT_FAILED",
								message: err.message,
								hostId,
								...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
							} satisfies ErrorMessage);
						}
						return null;
					}

					// Re-validate after leader's own await (invariant 7 belt-and-suspenders).
					if (this.ctx.sessions.get(hostId) !== session) {
						client.send({
							type: "ERROR",
							code: "SSH_CONNECT_FAILED",
							message: "SSH session was closed during connect",
						} satisfies ErrorMessage);
						return null;
					}
				}
				// Whether this SPAWN led or joined, a daemon has only now established
				// which terminals it keeps. Choose again using the saved preference.
				agent = this.ctx.agents.get(hostId);
				if (
					(wasStdio || (agent instanceof SshAgent && agent.recoveringRemoteDaemon)) &&
					session.sshTerminalsKept === true &&
					this.ctx.clients.has(clientId)
				) {
					if (!sameSshTarget(host, this.ctx.metaDal.getHost(hostId))) {
						client.send({
							type: "ERROR",
							code: ErrorCode.HOST_CHANGED,
							message: "The host changed while connecting. Try opening the terminal again.",
							hostId,
							...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
						});
						return null;
					}
					return this.spawnOnHost(
						clientId,
						client,
						msg,
						hostId,
						spawnFence,
						reuseChannelId,
						reused,
					);
				}
				if (!agent?.connected) {
					client.send({
						type: "ERROR",
						code: "SSH_CONNECT_FAILED",
						message: "SSH connection failed",
					} satisfies ErrorMessage);
					return null;
				}
			} else {
				// ── Non-SSH or SSH with live agent — fast path ────────────────────────
				try {
					session = await this.agentMgr.getOrCreateSession(hostId, host.type === "ssh", spawnFence);
				} catch (err) {
					if (err instanceof HubQuittingError) {
						client.send({
							type: "ERROR",
							code: err.code,
							message: err.message,
						} satisfies ErrorMessage);
						return null;
					}
					throw err;
				}
			}

			// ── Post-acquisition spawn body ───────────────────────────────────────────
			if (agent instanceof SshAgent && agent.sharesLegacyDaemon) {
				client.send({
					type: "ERROR",
					code: ErrorCode.HOST_BUSY,
					hostId,
					message:
						"Finish the terminals on the previous Dev connection before opening a new terminal on this host.",
				});
				return null;
			}
			{
				// ── Client-disconnect guard ───────────────────────────────────────────────
				if (!this.ctx.clients.has(clientId)) {
					// An upload running to the host holds it as a terminal does (#833).
					const sessionHasChannels =
						[...this.ctx.channels.values()].some((ch) => ch.sessionId === session.id) ||
						this.transfersOn(hostId) > 0;
					if (lease !== null && !lease.released) {
						// SSH path: attempt reap via the lease. If the acq was already committed
						// (P2 — deleted from map), release() returns false; Fix A guarantees it
						// STILL removes this lease from acq.leases so the size is accurate.
						const reaped = Acq.release(this.ctx, lease, () => sessionHasChannels);
						lease = null; // outer finally will no-op
						if (reaped) {
							// Reap fired (abort signal set) — the abort listener in _connectSshAgent
							// will close the agent when it observes the signal. No extra close needed.
							return null;
						}
						// release() returned false: acq was committed (P2, not in map). Fix A:
						// release() already removed this lease from acq.leases, so acq.leases.size
						// now reflects only the remaining in-flight followers.  If size > 0, at
						// least one follower is still holding its lease — do not close the session.
						if (acq !== null && acq.leases.size > 0) {
							// Followers in-flight — do NOT close the session under them.
							return null;
						}
					}
					// Sole-requester close: acq was committed (agent wired) but the requesting
					// client is gone and no channels/followers exist — close the agent + session.
					if (!sessionHasChannels && this.ctx.sessions.get(hostId)?.id === session.id) {
						const agentToClose = this.ctx.agents.get(hostId);
						if (agentToClose) {
							agentToClose.close();
							this.ctx.agents.delete(hostId);
						}
						this.broadcaster.updateSessionStatus(hostId, session.id, "closed");
						this.ctx.sessions.delete(hostId);
					}
					return null;
				}

				this.ctx.hubLogger?.log("debug", "handleSpawn: session", {
					sessionId: session.id,
					status: session.status,
				});

				if (!agent?.connected) {
					if (host.type !== "ssh") {
						this.ctx.hubLogger?.log(
							"debug",
							"handleSpawn: local host — connecting to daemon agent",
							{
								hostId,
							},
						);
						try {
							agent = await this.agentMgr.connectDaemonAgent(hostId, session.id);
						} catch (err) {
							if (err instanceof HubQuittingError) {
								client.send({
									type: "ERROR",
									code: err.code,
									message: err.message,
								} satisfies ErrorMessage);
								return null;
							}
							throw err;
						}
						this.ctx.hubLogger?.log("debug", "handleSpawn: daemon agent connected", { hostId });
					}
				}

				// Not on an agent older than this hub that holds nothing of it: it is
				// replaced first, and this terminal starts on the current one (#805).
				// One started there would keep it running, which is how an update
				// left the previous agent serving every new terminal.
				// biome-ignore lint/style/noNonNullAssertion: invariant — all failure paths returned null above
				let readyAgent: AgentConnection | null = agent!;
				const retiring = this.retirement.retireIfIdle(hostId);
				if (retiring !== null) readyAgent = await this.agentAfterRetirement(hostId, retiring);
				if (readyAgent === null) {
					client.send({
						type: "ERROR",
						code: host.type === "ssh" ? "SSH_CONNECT_FAILED" : ErrorCode.AGENT_ERROR,
						message:
							"This host's agent was older than this Lasterm and was stopped, and the current one could not be started.",
						hostId,
						...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
					} satisfies ErrorMessage);
					return null;
				}
				// Counted with nothing awaited since the agent was chosen: no
				// retirement begins under this start.
				endStart = this.retirement.startOn(hostId);

				this.ctx.hubLogger?.log("debug", "handleSpawn: agent ready, building SPAWN message", {
					hostId,
				});
				const requestId = generateId();
				// A terminal brought back keeps its size unless the request names one.
				const cols = msg.cols ?? reused?.cols ?? 80;
				const rows = msg.rows ?? reused?.rows ?? 24;

				// ── Launch profile resolution ─────────────────────────────────────────
				// A terminal brought back with neither a shell nor a profile named
				// starts its own shell and arguments, as a restart sends them (#583).
				// The web names them only for a terminal its list carries: one on a
				// host other than the one in view comes back with its id alone, and
				// started the host's default profile in its place, a shell it never
				// ran, and one its host may not have.
				const ownShell =
					msg.shell === undefined && msg.launchProfileId === undefined ? reused : undefined;
				let resolvedShell = msg.shell ?? ownShell?.shell;
				let resolvedArgs = msg.args ?? ownShell?.args ?? [];
				// The directory, in this order: the request's; the launch profile's,
				// when the request names one (below), as for a new terminal; for a
				// terminal brought back, the one it has of its own, as a restart
				// sends it (#583), since the web brings one back with its shell and
				// arguments only; else none, and its agent starts it in its user's
				// home (#581).
				let resolvedCwd = msg.cwd ?? reused?.cwd;
				let resolvedEnv: Record<string, string> = msg.env ?? {};
				let resolvedDirectProcess = msg.directProcess ?? false;
				let resolvedElevated = msg.elevated ?? false;
				let resolvedLaunchProfileId: string | undefined;

				// The host as its agent's HELLO left it: the one read above predates
				// the connection, and a first one records its shells and marks its
				// default profile (#802).
				const reachedHost = this.ctx.metaDal.getHost(hostId) ?? host;
				// What a new terminal on this host starts when it names nothing: its
				// default profile, as the profile menu lists it first (#802).
				const defaultProfile = msg.explorerProfile
					? undefined
					: hostDefaultProfile(reachedHost, this.ctx.metaDal);

				// ── The launch profile it starts ──────────────────────────────────────
				// The profile the request names; for a terminal brought back naming
				// none, which is how a window brings an ended one back, the profile
				// it was first started from, as a restart reads it (#858); with
				// neither a shell nor a profile named, the host's default one,
				// started as the menu would start it, whether the user chose it or
				// the hub marked it for the agent's default (#802). With no profile
				// at all, none: the agent starts its own default shell.
				const ownProfile =
					msg.launchProfileId === undefined && reused?.launchProfileId !== undefined
						? this.ctx.metaDal.getLaunchProfile(reused.launchProfileId)
						: undefined;
				const profile = msg.explorerProfile
					? this.ctx.metaDal.launchProfiles.findHostMenuProfile(
							hostId,
							resolveHostOs(reachedHost),
							msg.launchProfileId ?? "",
						)
					: ((msg.launchProfileId
							? this.ctx.metaDal.getLaunchProfile(msg.launchProfileId)
							: undefined) ??
						ownProfile ??
						(resolvedShell === undefined ? defaultProfile : undefined));
				if (msg.explorerProfile && !profile) {
					client.send({
						type: "ERROR",
						code: "INVALID_INPUT",
						message: EXPLORER_PROFILE_UNAVAILABLE,
					});
					return null;
				}
				if (profile) {
					// A terminal brought back keeps the shell, arguments and directory
					// it has of its own, as a restart sends them: its profile gives its
					// environment, as the profile says it now.
					if (profile !== ownProfile) {
						// The host's default one, for a terminal with no shell of its
						// own: what that terminal was given comes first (#1497).
						const ownArgs = ownShell?.args?.length ? ownShell.args : undefined;
						resolvedShell = msg.shell ?? profile.shell;
						resolvedArgs = msg.args ?? ownArgs ?? profile.args ?? [];
						resolvedCwd = msg.cwd ?? ownShell?.cwd ?? profile.cwd ?? resolvedCwd;
					}
					resolvedEnv = { ...(profile.env ?? {}), ...(msg.env ?? {}) };
					resolvedDirectProcess = msg.directProcess ?? profile.mode === "process";
					resolvedElevated = msg.elevated ?? profile.elevated;
					resolvedLaunchProfileId = profile.id;
				}
				// A terminal brought back naming no profile keeps its mode and its
				// elevation as it was started, as a restart reads them, whether its
				// profile still exists or not; elevated, it is elevated with the
				// method it was elevated with.
				let ownElevationMethod: ElevationMethod | undefined;
				if (reused !== undefined && msg.launchProfileId === undefined) {
					resolvedDirectProcess = msg.directProcess ?? reused.directProcess === true;
					resolvedElevated = msg.elevated ?? reused.elevationMethod !== undefined;
					ownElevationMethod = reused.elevationMethod;
				}

				// ── Elevation checks ──────────────────────────────────────────────────
				if (resolvedElevated) {
					if (host.type === "ssh") {
						diagnose(
							this.ctx,
							"warn",
							"ERR-04: elevation not supported over SSH, spawning without elevation",
							{ hostId },
						);
						resolvedElevated = false;
					}
				}

				// A terminal brought back has scope settings of its own: its channel
				// profile is read with its host's, as a restart reads them.
				const terminalProfile = this.ctx.configResolver
					? this.ctx.configResolver.resolve(hostId, reuseChannelId)
					: null;
				// What the scopes change is the ground the rest stands on: a launch
				// profile speaks for the terminal it launches, and the request for
				// this one terminal, so each overrides what came before it. A scope's
				// null reaches the agent as a removal (#576).
				const environment = resolveEnvironmentChanges(
					[
						...(this.ctx.configResolver?.environmentLayers(hostId, reuseChannelId) ?? []),
						resolvedEnv,
					],
					envNamesIgnoreCase(host),
				);

				const baseSpawnMsg: AgentSpawnMessage = {
					type: "SPAWN",
					requestId,
					...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
					...(resolvedShell !== undefined ? { shell: resolvedShell } : {}),
					...(resolvedArgs.length > 0 && { args: resolvedArgs }),
					...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
					cols,
					rows,
					...(resolvedDirectProcess && { directProcess: true }),
					...spawnEnvironmentFields(
						environment,
						spawnEnvMode(terminalProfile?.envMode),
						wantsLoginShell(
							reachedHost,
							defaultProfile?.shell,
							resolvedShell,
							resolvedArgs,
							resolvedDirectProcess,
						),
					),
					// The profile this spawn starts, a terminal brought back's own
					// included: bringing it back keeps the switch's effect (#839).
					...reportDirectoryField(profile),
				};

				// ── Elevated spawn ────────────────────────────────────────────────────
				if (resolvedElevated) {
					const rawMethod =
						ownElevationMethod ??
						(this.ctx.configResolver
							? this.ctx.configResolver.resolveElevationMethod(host.elevationMethod)
							: process.platform === "win32"
								? "gsudo"
								: "sudo");
					const elevCfg = this._resolveElevationConfig(host.customCommand, rawMethod);
					if ("validationError" in elevCfg) {
						client.send(elevCfg.validationError);
						return null;
					}
					const { method, customCommand } = elevCfg;

					const agentSpawn: AgentSpawnMessage = {
						...baseSpawnMsg,
						elevated: true,
						elevationMethod: method,
						...(customCommand !== undefined && { customCommand }),
					};

					const cacheKey = `${hostId}:${clientId}`;
					const cached = this.ctx.elevationCache.get(cacheKey);
					if (cached && cached.expiresAt > Date.now()) {
						agentSpawn.elevationSecret = cached.secret;
						return (
							await this.lifecycle.sendSpawnAndWait({
								agent: readyAgent,
								spawnMsg: agentSpawn,
								clientId,
								hostId,
								session,
								client,
								resolvedShell,
								resolvedArgs,
								resolvedCwd,
								resolvedDirectProcess,
								resolvedLaunchProfileId,
								cols,
								rows,
								...(reuseChannelId !== undefined && { reuseChannelId }),
								resolvedElevated: true,
								resolvedElevationMethod: method,
							})
						).channelId;
					}

					const firstResult = await this.lifecycle.sendSpawnAndWait({
						agent: readyAgent,
						spawnMsg: agentSpawn,
						clientId,
						hostId,
						session,
						client,
						resolvedShell,
						resolvedArgs,
						resolvedCwd,
						resolvedDirectProcess,
						resolvedLaunchProfileId,
						cols,
						rows,
						// Only a missing password is answered here, with the prompt.
						withheldErrorCode: "ELEVATION_PASSWORD_REQUIRED",
						...(reuseChannelId !== undefined && { reuseChannelId }),
						resolvedElevated: true,
						resolvedElevationMethod: method,
					});

					if (
						firstResult.channelId !== null ||
						firstResult.errCode !== "ELEVATION_PASSWORD_REQUIRED"
					) {
						return firstResult.channelId;
					}

					// ── Task 3: Elevation retry — "elevation" PromptContext (guard E) ────────
					// Open a dedicated elevation context owned by the spawn operation.
					// Route = the requesting client. Always cleared on every terminal path.
					const elevCtx = openContext(this.ctx, "elevation", hostId, clientId);
					const elevCtxId = elevCtx.id;
					trackElevationContext(this.ctx, elevCtxId, {
						hostId,
						sessionId: session.id,
						owner: "spawn",
						operationId: requestId,
					});
					const elevSend = (routeClientId: string, msg: Record<string, unknown>) => {
						const target = this.ctx.clients.get(routeClientId);
						if (!target) throw new Error("prompt route client disconnected");
						target.send(msg as unknown as AuthPromptMessage);
					};
					const hostname = host.sshHost ?? host.label ?? hostId;
					const elevPayload: Omit<AuthPromptMessage, "promptId" | "deliveryEpoch"> = {
						type: "AUTH_PROMPT",
						hostId,
						promptType: "elevation",
						message: `Enter password for elevated shell on ${hostname}`,
					};
					const elevPromise = promptCtx(
						this.ctx,
						elevCtxId,
						"elevation",
						elevPayload,
						elevSend,
						60_000,
					);
					let secret: string | null;
					if (elevPromise === null) {
						secret = null;
					} else {
						secret = (await elevPromise) as string | null;
					}
					// Guard E: always clear the elevation context.
					clearContext(this.ctx, elevCtxId, elevSend);
					if (secret === null) {
						client.send({
							type: "ERROR",
							code: "ELEVATION_CANCELLED",
							message: "Elevation cancelled by user",
						});
						return null;
					}

					this.ctx.elevationCache.set(cacheKey, {
						secret,
						expiresAt: Date.now() + 300_000,
					});

					const retrySpawn: AgentSpawnMessage = {
						...agentSpawn,
						requestId: generateId(),
						elevationSecret: secret,
					};
					return (
						await this.lifecycle.sendSpawnAndWait({
							agent: readyAgent,
							spawnMsg: retrySpawn,
							clientId,
							hostId,
							session,
							client,
							resolvedShell,
							resolvedArgs,
							resolvedCwd,
							resolvedDirectProcess,
							resolvedLaunchProfileId,
							cols,
							rows,
							...(reuseChannelId !== undefined && { reuseChannelId }),
							resolvedElevated: true,
							resolvedElevationMethod: method,
						})
					).channelId;
				}

				// ── Non-elevated spawn ─────────────────────────────────────────────────
				this.ctx.hubLogger?.log("debug", "handleSpawn: sending non-elevated SPAWN", {
					requestId: baseSpawnMsg.requestId,
					shell: baseSpawnMsg.shell === undefined ? undefined : programName(baseSpawnMsg.shell),
				});
				const spawnResult = await this.lifecycle.sendSpawnAndWait({
					agent: readyAgent,
					spawnMsg: baseSpawnMsg,
					clientId,
					hostId,
					session,
					client,
					resolvedShell,
					resolvedArgs,
					resolvedCwd,
					resolvedDirectProcess,
					resolvedLaunchProfileId,
					cols,
					rows,
					...(reuseChannelId !== undefined && { reuseChannelId }),
				});
				this.ctx.hubLogger?.log("debug", "handleSpawn: sendSpawnAndWait returned", {
					channelId: spawnResult.channelId,
					errCode: spawnResult.errCode,
				});
				return spawnResult.channelId;
			} // end inner bare block
		} finally {
			// Started or not, this start is over: a failed one may leave the host idle.
			endStart?.();
			// ── Single outer finally — release lease exactly once ─────────────────
			// Invariant 2: covers ALL exit paths (success, failure, early return, throw).
			// release() is idempotent (invariant 6).
			// Invariant 3: triggers reap if leases.size===0 && no channels.
			if (lease !== null && !lease.released) {
				// `session` is unassigned on follower failure paths (e.g. acq.connectPromise
				// rejected before a session resolved). Guard the deref so the finally never
				// throws on `session.id` — that would mask the original error and skip release.
				Acq.release(
					this.ctx,
					lease,
					() =>
						[...this.ctx.channels.values()].some(
							(ch) => session != null && ch.sessionId === session.id,
						) || this.transfersOn(hostId) > 0,
				);
			}
		}
	}

	async handleAttach(
		clientId: string,
		channelId: string,
		deadline = performance.now() + ATTACH_RESPONSE_BUDGET_MS,
	): Promise<boolean> {
		const client = this.ctx.clients.get(clientId);
		if (!client) return false;
		if (this.isQuitting()) {
			client.send({
				type: "ERROR",
				code: "HUB_QUITTING",
				message: "Hub is quitting; channels cannot be revived",
			} satisfies ErrorMessage);
			return false;
		}

		const channel = this.ctx.channels.get(channelId);
		// A terminal that has ended is answered as ended: whether this hub still
		// holds it in memory or only in meta.db, and whether its host is
		// connected or not. Bringing it back is Restart, and Restart is the
		// user's to press (#559).
		//
		// An ATTACH used to bring it back by itself when its host was connected,
		// and to answer "Not connected" from the spool when it was not. The pane
		// that sent it did not know the terminal had ended — one over another
		// host's terminal after a reload, or one attaching again after its socket
		// came back — so a reload restarted terminals nobody had asked for, and a
		// pane mounted after a CHANNEL_EXIT offered to reconnect to a shell that
		// no longer existed.
		//
		// What it ended on goes with the answer (#927): the pane shows it under
		// its exit card. Reading the spool is all this adds; the terminal is
		// neither attached nor started.
		if (channel === undefined || channel.status === "dead") {
			const recorded = this.ctx.metaDal.getChannel(channelId);
			const kept = recorded?.status === "dead" ? recorded : undefined;
			const ended = channel ?? kept;
			const errorMsg: ErrorMessage =
				ended === undefined
					? {
							type: "ERROR",
							code: "CHANNEL_NOT_FOUND",
							message:
								"This terminal no longer exists — it may have been deleted from another window.",
							channelId,
						}
					: {
							type: "ERROR",
							code: "CHANNEL_DEAD",
							// The id is in the field beside this and in the log. A sentence
							// carrying it says nothing to the person reading it, and says it
							// in twenty-six characters of noise.
							message: "This terminal has ended.",
							channelId,
							// Only for a terminal meta.db still holds: one deleted is
							// being purged, and nothing reads its output any more,
							// even while this hub still holds it in memory.
							...(kept !== undefined && this.endedOutputOf(channelId, ended)),
							// Which end this is, and its code and reason (#932).
							...this.recordedEndOf(channelId),
						};
			client.send(errorMsg);
			return false;
		}

		const wasOrphan = channel.status === "orphan";
		const remaining = (): number => Math.max(0, deadline - performance.now());
		const waitForRecovery = async (recovery: Promise<unknown>): Promise<void> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					recovery,
					new Promise((resolve) => {
						timer = setTimeout(resolve, Math.min(ATTACH_RECONNECT_BUDGET_MS, remaining()));
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		};
		channel.clients.add(clientId);
		client.attachedChannels.add(channelId);

		if (wasOrphan) {
			this.broadcaster.updateChannelStatus(channelId, channel.sessionId, "live");
			this.broadcaster.reactivateDetachedSession(channel.hostId);
		}

		// A reconnect's agent is published before its daemon's list is taken up
		// (#1169), and that list may end this terminal: wait for it, within what
		// the pane gives an attach. This client is subscribed meanwhile, so a
		// DETACH during the wait takes effect, and the terminal is read again
		// after it, as after a reconnect below.
		const adoption = this.lifecycle.adoptionSettled(channel.hostId);
		if (adoption !== undefined) {
			await waitForRecovery(adoption.catch(() => undefined));
			const current = this.ctx.channels.get(channelId);
			if (current !== channel || current.status === "dead") {
				this.letGoOfStaleAttach(client, channel, channelId);
				return this.handleAttach(clientId, channelId, deadline);
			}
			if (!this.ctx.clients.has(clientId) || !client.attachedChannels.has(channelId)) return false;
		}

		let agent = this.ctx.agents.get(channel.hostId);

		const dbChannelForTitle = this.ctx.metaDal.getChannel(channelId);
		const dynamicTitle = dbChannelForTitle?.dynamicTitle;
		const processTitle = dbChannelForTitle?.processTitle;

		if (dynamicTitle !== undefined && channel.dynamicTitle === null) {
			channel.dynamicTitle = dynamicTitle;
		}
		if (processTitle !== undefined && channel.processTitle === null) {
			channel.processTitle = processTitle;
		}

		const displayTitle = this.broadcaster.resolveDisplayTitle(channelId);

		// A terminal a remote daemon is still holding is worth reaching for
		// before falling back to what the spool remembers. This is where the
		// reconnection happens after a hub restart: at startup nobody is there
		// to answer for a password, and here someone just asked for this
		// terminal (#79).
		if (!agent?.connected && remaining() > 0) {
			// Recovery shares the pane's response budget with the remote Attach.
			await waitForRecovery(this.reconnectForAttach(channel.hostId));
			// Reaching the host took up what its daemon holds, and judged this
			// terminal with the rest: ended and forgotten, if the daemon no
			// longer had it, and every window told. A pane that heard it may
			// already be bringing it back under this id. Asking the daemon about
			// it now would be asking about a terminal already judged, and the
			// answer, "no such channel", could land after that respawn and end
			// the new shell (#599). So the attach starts over, on whatever is
			// tracked under this id now.
			const current = this.ctx.channels.get(channelId);
			if (current !== channel || current.status === "dead") {
				this.letGoOfStaleAttach(client, channel, channelId);
				return this.handleAttach(clientId, channelId, deadline);
			}
			if (!this.ctx.clients.has(clientId) || !client.attachedChannels.has(channelId)) return false;
			agent = this.ctx.agents.get(channel.hostId);
		}

		if (!agent?.connected || remaining() === 0) {
			const { snapshot, tail, truncated } = this.lifecycle.buildAttachPayload(channelId);
			const attachOk: UiAttachOkMessage = {
				type: "ATTACH_OK",
				channelId,
				snapshot,
				tail,
				writeLockHolder: this.ctx.getWriteLockHolder?.(channelId) ?? null,
				cached: true,
				...(truncated && { truncated: true }),
				...(dynamicTitle !== undefined && { dynamicTitle }),
				...(processTitle !== undefined && { processTitle }),
				displayTitle,
				...this.sizeOf(channel, channelId),
				...this.broadcaster.cwdFieldsOf(channelId),
				filesPanel: this.broadcaster.filesPanelOf(channelId),
				adaptsInput: agentAdaptsInput(this.ctx.agents, channel.hostId),
				streamsPaste: agentStreamsPaste(this.ctx.agents, channel.hostId),
			};
			client.send(attachOk);
			return true;
		}

		// The agent echoes the request id in what answers this ATTACH, and only
		// there: an ERROR naming the same channel for another reason, an INPUT
		// dropped or sent to a terminal it no longer has, is not the answer
		// (#767). An agent older than that answers without it, and its ATTACH_OK
		// is matched by channel, under the second key (agent-connection-manager).
		const requestId = generateId();
		const agentAttach: AgentAttachMessage = { type: "ATTACH", channelId, requestId };
		const askedAt = this.lifecycle.askingAgent();
		agent.send(agentAttach);

		// The pane's answer, from the screen the agent rendered for this ATTACH.
		//
		// No tail on this path, and none is missing. The agent sends its
		// ATTACH_OK behind every OUTPUT its screen holds, and what the terminal
		// prints after it as ordinary OUTPUT on the same connection, in order
		// (#931); the pane writes that next. There is no gap between the two to
		// fill.
		//
		// What used to fill it compared two different numbering spaces: the
		// hub's spool sequence is its own counter (`OutputChunker`, resuming
		// from the spool), while `lastSeq` is the agent's. They only ever
		// matched by accident, and once a daemon adopted a channel and started
		// its own count at zero, `afterSeq: 0` meant "every chunk ever" — 6 MB
		// for a full-screen program, past what the transport accepts (#457).
		const answerLive = (agentResponse: AgentAttachOkMessage): void => {
			this.lifecycle.storeSnapshot(channelId, agentResponse.snapshot);
			const attachOk: UiAttachOkMessage = {
				type: "ATTACH_OK",
				channelId,
				snapshot: agentResponse.snapshot,
				tail: [],
				writeLockHolder: this.ctx.getWriteLockHolder?.(channelId) ?? null,
				cached: false,
				...(dynamicTitle !== undefined && { dynamicTitle }),
				...(processTitle !== undefined && { processTitle }),
				displayTitle,
				...this.sizeOf(channel, channelId),
				...this.broadcaster.cwdFieldsOf(channelId),
				filesPanel: this.broadcaster.filesPanelOf(channelId),
				adaptsInput: agentAdaptsInput(this.ctx.agents, channel.hostId),
				streamsPaste: agentStreamsPaste(this.ctx.agents, channel.hostId),
			};
			client.send(attachOk);
		};

		const byChannel = `attach:${channelId}`;
		try {
			await new Promise<void>((resolve, reject) => {
				const settle = (): void => {
					clearTimeout(timer);
					this.ctx.pendingRequests.delete(requestId);
					// Another ATTACH on this channel may have taken the key since.
					if (this.ctx.pendingRequests.get(byChannel) === answer) {
						this.ctx.pendingRequests.delete(byChannel);
					}
				};
				const timer = setTimeout(
					() => {
						settle();
						reject(new Error("Agent ATTACH timeout"));
					},
					Math.min(ATTACH_TIMEOUT_MS, remaining()),
				);

				const answer = (incoming: ProtocolMessage): void => {
					if (incoming.type === "ATTACH_OK") {
						settle();
						// Answered now, while the read that carried it is handled, and
						// not once this promise resumes: every frame of that read is
						// handled before then. The OUTPUT the agent sent after its
						// ATTACH_OK would reach the pane first, which drops it until its
						// ATTACH_OK comes, and the spool before the snapshot (#931).
						try {
							answerLive(incoming as AgentAttachOkMessage);
							resolve();
						} catch (err) {
							reject(err);
						}
					} else if (incoming.type === "ERROR") {
						settle();
						reject(incoming);
					}
				};
				this.ctx.pendingRequests.set(requestId, answer);
				this.ctx.pendingRequests.set(byChannel, answer);
			});
		} catch (err) {
			if (isAgentChannelNotFoundError(err, channelId)) {
				// The agent did not have the terminal it was asked about. By the
				// time that is read here it may have been judged by someone else,
				// or started again under this id — and every frame of one read
				// is handled before this line runs, the new one's SPAWN_OK
				// included. Ending whatever is tracked now would end a shell the
				// question never saw (#599): the attach starts over on it instead.
				if (!this.lifecycle.answerStillApplies(channelId, askedAt)) {
					this.letGoOfStaleAttach(client, channel, channelId);
					return this.handleAttach(clientId, channelId, deadline);
				}
				this.lifecycle.retireChannel(channelId, channel.sessionId);
				channel.clients.delete(clientId);
				client.attachedChannels.delete(channelId);
				client.send({
					type: "ERROR",
					code: "CHANNEL_DEAD",
					message: "This terminal is no longer running on its host.",
					channelId,
					...this.endedOutputOf(channelId, channel),
					...this.recordedEndOf(channelId),
				} satisfies ErrorMessage);
				return false;
			}

			const { snapshot, tail, truncated } = this.lifecycle.buildAttachPayload(channelId);
			const attachOk: UiAttachOkMessage = {
				type: "ATTACH_OK",
				channelId,
				snapshot,
				tail,
				writeLockHolder: this.ctx.getWriteLockHolder?.(channelId) ?? null,
				cached: true,
				...(truncated && { truncated: true }),
				...(dynamicTitle !== undefined && { dynamicTitle }),
				...(processTitle !== undefined && { processTitle }),
				displayTitle,
				...this.sizeOf(channel, channelId),
				...this.broadcaster.cwdFieldsOf(channelId),
				filesPanel: this.broadcaster.filesPanelOf(channelId),
				adaptsInput: agentAdaptsInput(this.ctx.agents, channel.hostId),
				streamsPaste: agentStreamsPaste(this.ctx.agents, channel.hostId),
			};
			client.send(attachOk);
		}
		return true;
	}

	/**
	 * The end meta.db records for a dead channel, for its CHANNEL_DEAD: its id,
	 * exit code and reason, each when set (#932). Nothing for a row that is not
	 * dead, or gone.
	 */
	private recordedEndOf(channelId: string): Pick<ErrorMessage, "endId" | "exitCode" | "endReason"> {
		const row = this.ctx.metaDal.getChannel(channelId);
		if (row?.status !== "dead") return {};
		return {
			...(row.endId !== undefined && { endId: row.endId }),
			...(row.exitCode !== undefined && { exitCode: row.exitCode }),
			...(row.endReason !== undefined && { endReason: row.endReason }),
		};
	}

	/**
	 * What an ended terminal last printed, for its CHANNEL_DEAD (#927), or
	 * nothing when the spool cannot be read: the refusal goes all the same, as
	 * an older hub's, since delivering it must depend on nothing it did not
	 * depend on before. The failure is logged with the terminal's id and the
	 * error's code, never any output.
	 */
	private endedOutputOf(
		channelId: string,
		size: { cols: number; rows: number },
	): { lastOutput?: EndedOutput } {
		try {
			return {
				lastOutput: this.lifecycle.buildEndedOutput(channelId, {
					cols: size.cols,
					rows: size.rows,
				}),
			};
		} catch (err) {
			diagnose(this.ctx, "warn", "could not read an ended terminal's last output", {
				channelId,
				code: (err as { code?: unknown } | null)?.code ?? "unknown",
			});
			return {};
		}
	}

	/**
	 * A terminal's size as an ATTACH_OK gives it: its PTY's, which every pane
	 * but the deciding one draws it at (#831). Read as it is now, since a resize
	 * may have come in while the agent answered the attach.
	 */
	private sizeOf(channel: ChannelState, channelId: string): { cols: number; rows: number } {
		const current = this.ctx.channels.get(channelId) ?? channel;
		return { cols: current.cols, rows: current.rows };
	}

	/**
	 * Undo what an attach did to a terminal that is no longer the one tracked
	 * under its id, before the attach starts over. The client stays attached
	 * to the id when the terminal tracked there now holds it: the window that
	 * brought it back is attached to it by its SPAWN.
	 */
	private letGoOfStaleAttach(client: WsClient, stale: ChannelState, channelId: string): void {
		stale.clients.delete(client.id);
		if (this.ctx.channels.get(channelId)?.clients.has(client.id) !== true) {
			client.attachedChannels.delete(channelId);
		}
	}

	handleDetach(clientId: string, channelId: string): void {
		this.broadcaster.detachClient(clientId, channelId);
	}

	/** A PASTE from the window holding the write lock, fields checked (#1014). */
	handlePaste(clientId: string, msg: PasteMessage): void {
		this.ctx.pastes?.relay(clientId, msg);
	}

	/** A PASTE_CANCEL from a window (#1014). */
	handlePasteCancel(clientId: string, msg: PasteCancelMessage): void {
		this.ctx.pastes?.cancelFromClient(clientId, msg);
	}

	/** A terminal's write lock changed hands: a paste its owner no longer holds stops (#1014). */
	pasteLockChanged(channelId: string): void {
		this.ctx.pastes?.lockChanged(channelId);
	}

	handleInput(_clientId: string, channelId: string, data: Uint8Array): void {
		const channel = this.ctx.channels.get(channelId);
		if (!channel) return;
		const agent = this.ctx.agents.get(channel.hostId);
		if (!agent) return;
		const inputMsg: InputMessage = { type: "INPUT", channelId, data };
		agent.send(inputMsg);
	}

	/**
	 * Set a terminal's size, as the client deciding it asked: the WS handler
	 * lets through only the one holding the write lock (#831).
	 *
	 * Every client attached to the terminal is told the new size, that one
	 * included, before any output the program draws for it: the others draw the
	 * terminal at that size rather than at their own, and the one deciding it
	 * learns the size the PTY has, which it falls back to once someone else
	 * decides.
	 */
	handleResize(_clientId: string, channelId: string, cols: number, rows: number): void {
		const channel = this.ctx.channels.get(channelId);
		if (!channel) return;
		const agent = this.ctx.agents.get(channel.hostId);
		if (!agent) return;
		const resizeMsg: ResizeMessage = { type: "RESIZE", channelId, cols, rows };
		agent.send(resizeMsg);
		this.ctx.scheduler.onResize(channelId);
		const changed = channel.cols !== cols || channel.rows !== rows;
		channel.cols = cols;
		channel.rows = rows;
		// Recorded as soon as the PTY has it, before a meta.db write that can fail.
		if (changed) this.ctx.recorder?.onResize(channelId, cols, rows);
		this.ctx.metaDal.updateChannelDimensions(channelId, cols, rows);
		if (changed) {
			this.broadcaster.broadcastToChannel(channelId, {
				type: "CHANNEL_SIZE",
				channelId,
				cols,
				rows,
			} satisfies ChannelSizeMessage);
		}
	}

	/**
	 * Record whether the writer's files panel is open on a terminal (#838): the
	 * WS handler lets through only the write lock's holder. Every client
	 * attached to it is told when it changes.
	 */
	setFilesPanel(channelId: string, open: boolean): void {
		this.broadcaster.setFilesPanel(channelId, open);
	}

	handleAuthPromptResponse(
		clientId: string,
		response: Omit<AuthPromptResponseMessage, "type">,
	): void {
		this.sshMgr.handleAuthPromptResponse(clientId, response);
	}

	handleHostVerifyResponse(
		promptId: string,
		action: "trust_permanent" | "trust_once" | "reject",
		clientId: string,
	): void {
		this.sshMgr.handleHostVerifyResponse(promptId, action, clientId);
	}

	handleAgentVerifyResponse(
		promptId: string,
		action: "trust_permanent" | "trust_once" | "reject",
		clientId: string,
	): void {
		this.sshMgr.handleAgentVerifyResponse(promptId, action, clientId);
	}

	handleDaemonMigrationResponse(
		client: WsClient,
		message: import("@lasterm/shared").SshDaemonMigrationResponseMessage,
	): void {
		this.sshMgr.handleDaemonMigrationResponse(client, message);
	}

	async handleTestConnect(clientId: string, msg: TestConnectMessage): Promise<void> {
		return this.sshMgr.handleTestConnect(clientId, msg);
	}

	// ─── Test-surface accessors (delegating to ctx / sub-managers) ───────────
	// Tests access internal state via type-casts like:
	//   (sm as unknown as { agents: Map<…> }).agents
	// These getters make those casts resolve correctly without changing behaviour.

	get agents(): SharedSessionContext["agents"] {
		return this.ctx.agents;
	}

	get sessions(): SharedSessionContext["sessions"] {
		return this.ctx.sessions;
	}

	get channels(): SharedSessionContext["channels"] {
		return this.ctx.channels;
	}

	get restartTracking(): SharedSessionContext["restartTracking"] {
		return this.ctx.restartTracking;
	}

	get pendingRequests(): SharedSessionContext["pendingRequests"] {
		return this.ctx.pendingRequests;
	}

	get elevationCache(): SharedSessionContext["elevationCache"] {
		return this.ctx.elevationCache;
	}

	/** Proxy used by tests that call sm._resolveDisplayTitle(channelId) */
	_resolveDisplayTitle(channelId: string): string {
		return this.broadcaster.resolveDisplayTitle(channelId);
	}

	/** Proxy used by tests that call sm._spawnChannelsForHost(...) */
	_spawnChannelsForHost(
		hostId: string,
		agent: unknown,
		onOk: (id: string, ch: unknown) => void,
		onErr: (id: string, ch: unknown) => void,
	): Promise<void> {
		return this.lifecycle.spawnChannelsForHost(
			hostId,
			agent as Parameters<typeof this.lifecycle.spawnChannelsForHost>[1],
			onOk as Parameters<typeof this.lifecycle.spawnChannelsForHost>[2],
			onErr as Parameters<typeof this.lifecycle.spawnChannelsForHost>[3],
		);
	}

	/** Proxy used by tests that call sm._warmRestartLocal(hostId, sessionId) */
	_warmRestartLocal(hostId: string, sessionId: string): Promise<void> {
		return this.agentMgr.warmRestartLocal(hostId, sessionId);
	}

	get acquisitions(): SharedSessionContext["acquisitions"] {
		return this.ctx.acquisitions;
	}

	get pendingPrompts(): SharedSessionContext["pendingPrompts"] {
		return this.ctx.pendingPrompts;
	}

	// ─── Internal: SSH connect (used by handleSpawn coalescing) ──────────────

	/**
	 * Perform the full SSH connect sequence for a host: create SshAgent, call
	 * sshAgent.start(), handle TOFU / mismatch retries.  On success the agent
	 * is wired into ctx.agents.  On failure an ERROR is sent to `client` and
	 * the promise rejects so the caller can clean up.
	 *
	 * This method is extracted from handleSpawn so that concurrent SPAWNs for
	 * the same host can share a single in-flight promise via ctx.connectingAgents.
	 *
	 * @param signal - AbortSignal from the coalescing AbortController. When
	 *   aborted (via closeSession/shutdown), the SSH connect is cancelled and
	 *   the promise rejects — preventing revival of an explicitly closed session.
	 */
	/**
	 * One reconnection per host, however many panes ask at once.
	 *
	 * Opening a window with five tabs on the same host attaches five times in
	 * the same breath; each one finding no agent and dialling out would be five
	 * SSH connections, and five password prompts.
	 */
	private reconnectForAttachInFlight = new Map<string, Promise<boolean>>();

	/**
	 * How long an attach waits for a host to be reached before answering from
	 * what the spool remembers.
	 *
	 * Comfortably under the client's own attach deadline: an answer that
	 * arrives late is worse than a cached one, because the pane that gave up
	 * never becomes ready and refuses input with nothing on screen to say so.
	 */

	/**
	 * Ask a host's agent which variables a terminal would start with in `mode`,
	 * before the profile changes anything (#576).
	 *
	 * Over this hub's own connection, which the agent has authenticated: the
	 * answer is what the owner could read by typing `env` in a terminal there.
	 * It can hold secrets, so it is handed to the caller and nothing else — not
	 * stored, and not logged at any level.
	 */
	async queryAgentEnvironment(
		hostId: string,
		mode: EnvMode,
		timeoutMs = ENV_QUERY_TIMEOUT_MS,
	): Promise<AgentEnvironmentOutcome> {
		const agent = this.ctx.agents.get(hostId);
		if (!agent?.connected) return { kind: "not-connected" };
		const requestId = generateId();
		return new Promise<AgentEnvironmentOutcome>((resolve) => {
			let settled = false;
			const finish = (outcome: AgentEnvironmentOutcome): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				agent.off("message", onMessage);
				agent.off("close", onClose);
				resolve(outcome);
			};
			const onMessage = (incoming: ProtocolMessage): void => {
				if (incoming.type !== "ENV" || incoming.requestId !== requestId) return;
				const answer = incoming as AgentEnvMessage;
				const env: Record<string, string> = {};
				if (answer.env !== null && typeof answer.env === "object") {
					for (const [name, value] of Object.entries(answer.env)) {
						if (typeof value === "string") env[name] = value;
					}
				}
				finish({ kind: "ok", env, os: typeof answer.os === "string" ? answer.os : "" });
			};
			const onClose = (): void => finish({ kind: "not-connected" });

			const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
			agent.on("message", onMessage);
			agent.on("close", onClose);
			agent.send({ type: "ENV_QUERY", requestId, mode } satisfies AgentEnvQueryMessage);
		});
	}

	/**
	 * A terminal's working directory, read afresh by its agent (#834): what a
	 * listing of the terminal's folder opens at (#832).
	 *
	 * The agent answers CWD_QUERY with a CWD_CHANGE, which also goes the way
	 * every CWD_CHANGE goes: kept for ATTACH_OK and STATE_SYNC, relayed to the
	 * attached clients. The first CWD_CHANGE for this terminal after the
	 * question is its answer. The directory is user content: handed to the
	 * caller, never logged.
	 */
	async queryChannelCwd(
		channelId: string,
		timeoutMs = CWD_QUERY_TIMEOUT_MS,
	): Promise<ChannelCwdOutcome> {
		const channel = this.ctx.channels.get(channelId);
		if (channel === undefined || channel.status === "dead") return { kind: "not-found" };
		const last = (): LiveCwd | null => this.ctx.channels.get(channelId)?.liveCwd ?? null;
		const agent = this.ctx.agents.get(channel.hostId);
		if (!agent?.connected) return { kind: "not-connected", last: last() };
		return new Promise<ChannelCwdOutcome>((resolve) => {
			let settled = false;
			const finish = (outcome: ChannelCwdOutcome): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				agent.off("message", onMessage);
				agent.off("close", onClose);
				resolve(outcome);
			};
			const onMessage = (incoming: ProtocolMessage): void => {
				if (incoming.type === "CWD_CHANGE" && incoming.channelId === channelId) {
					const live = liveCwdOf(incoming as unknown as Record<string, unknown>);
					if (live !== null) finish({ kind: "ok", live });
				} else if (
					incoming.type === "ERROR" &&
					incoming.code === ErrorCode.CHANNEL_NOT_FOUND &&
					incoming.channelId === channelId &&
					incoming.requestId === undefined
				) {
					finish({ kind: "not-found" });
				}
			};
			const onClose = (): void => finish({ kind: "not-connected", last: last() });

			const timer = setTimeout(() => finish({ kind: "timeout", last: last() }), timeoutMs);
			agent.on("message", onMessage);
			agent.on("close", onClose);
			agent.send({ type: "CWD_QUERY", channelId } satisfies AgentCwdQueryMessage);
		});
	}

	hostIsBeingStopped(hostId: string): boolean {
		return this.ctx.stoppingAgents.has(hostId);
	}

	/** The uploads to each host (#833), which hold its connection. */
	setTransfers(transfers: HostTransfers): void {
		this.transfers = transfers;
	}

	/**
	 * Connect an SSH host for an upload (#833), as the host menu's Connect does:
	 * through the acquisition a SPAWN uses, its questions put to `clientId`.
	 * Connected once its agent is; otherwise why not, for an upload that could
	 * not resume to say (#860): a passphrase or a password asked for and not
	 * given, a host key not accepted, or any other failure. Never rejects. An
	 * upload is someone acting on the host, so one its user disconnected is
	 * reached again.
	 */
	async connectForTransfer(hostId: string, clientId: string): Promise<TransferConnectOutcome> {
		let failure: unknown;
		const outcome = this.connectHost(hostId, {
			clientId,
			notifyJoinedInventoryLoss: false,
			onFailure: (error) => {
				failure = error;
			},
		});
		if (outcome.kind === "connected") return { connected: true };
		if (outcome.kind === "connecting" && (await outcome.done)) return { connected: true };
		return { connected: false, reason: notResumedReason(failure) };
	}

	/** A host's last running upload ended, or its last download's hold: an outdated agent that waited for it may go now (#805). */
	transfersEnded(hostId: string): void {
		void this.retirement.retireIfIdle(hostId);
	}

	/** A host's agent, local or remote, while it is connected; null otherwise (#1201). */
	connectedAgent(hostId: string): AgentConnection | null {
		const agent = this.ctx.agents.get(hostId);
		return agent?.connected ? agent : null;
	}

	/**
	 * The SSH agent through which this hub reaches a remote host, while it is
	 * connected: its connection carries the hub's own requests on the host, such
	 * as browsing its files (#832). Null for the local host, and for a host with
	 * no agent connected to this hub.
	 */
	connectedSshAgent(hostId: string): SshAgent | null {
		const agent = this.ctx.agents.get(hostId);
		return agent instanceof SshAgent && agent.connected ? agent : null;
	}

	private acceptSshPorts(
		hostId: string,
		agent: SshAgent,
		requestedRoute: string | null = null,
	): void {
		// Every accepted SSH connection comes through here, after its agent said
		// which terminals it holds.
		this.ctx.logDetail?.adopted(hostId, agent);
		// Inventory can start an automatic retirement just before the connection is
		// accepted. A refused stop keeps this transport. Recheck ownership after it
		// settles, so a kept agent can accept ports and a retired one is ignored.
		if (this.retirement.isUnderWay(hostId)) {
			void this.retirement
				.settled(hostId)
				.then(() => this.sshPorts.accept(hostId, agent, requestedRoute));
			return;
		}
		this.sshPorts.accept(hostId, agent, requestedRoute);
	}

	private connectedThroughRemoteDaemon(hostId: string): boolean {
		const agent = this.ctx.agents.get(hostId);
		return agent instanceof SshAgent && agent.connected && agent.usedRemoteDaemon;
	}

	daemonPolicyWouldBeRevoked(host: Host, updated: Pick<Host, "os" | "sshRemoteDaemon">): boolean {
		const globalDefault = this.ctx.configResolver?.sshConfig?.remoteDaemon === true;
		return (
			hostKeepsDaemon(host, globalDefault) &&
			!hostKeepsDaemon(updated, globalDefault) &&
			this.connectedThroughRemoteDaemon(host.id)
		);
	}

	async stopKeepingAgent(
		hostId: string,
		options: {
			readonly endTerminals: boolean;
			readonly force: boolean;
			/** The uploads to the host stop too, the person having been told how many (#833). */
			readonly stopTransfers?: boolean;
		},
	): Promise<StopKeepingAgentOutcome> {
		const error = (status: number, code: string, message: string): StopKeepingAgentOutcome => ({
			kind: "error",
			status,
			code,
			message,
		});
		const host = this.ctx.metaDal.getHost(hostId);
		if (!host) return error(404, "NOT_FOUND", "Host not found");
		if (host.type !== "ssh")
			return error(400, ErrorCode.NOT_SSH_HOST, "This host is not an SSH host.");
		// An outdated agent being replaced there finishes first (#805).
		if (this.retirement.isUnderWay(hostId)) await this.retirement.settled(hostId);
		if (this.isQuitting()) return error(409, "HUB_QUITTING", "The hub is quitting.");
		if (this.ctx.stoppingAgents.has(hostId) || this.ctx.acquisitions.has(hostId)) {
			return error(409, ErrorCode.HOST_BUSY, "This host is busy.");
		}
		this.ctx.stoppingAgents.add(hostId);
		let stopStarted = false;
		try {
			const agent = this.ctx.agents.get(hostId);
			if (!agent?.connected)
				return error(409, ErrorCode.HOST_NOT_CONNECTED, "This host has no connected agent.");
			if (!(agent instanceof SshAgent) || !agent.usedRemoteDaemon) {
				return error(
					409,
					ErrorCode.NO_DAEMON_CONNECTION,
					"This connection does not reach a remote daemon.",
				);
			}
			// A terminal starting there is in no count yet, or a Restart's
			// replacement is on its way: a stop now would end it uncounted (#701).
			if (this.retirement.isStarting(hostId)) {
				return error(409, ErrorCode.HOST_BUSY, "A terminal is starting on this host.");
			}
			const daemonRefusal = this.daemonStopRefusal(hostId, agent, "stop-keeping");
			if ("code" in daemonRefusal) {
				return error(409, daemonRefusal.code, daemonRefusal.message);
			}
			const ended = this.connectionFacts(hostId, host).liveTerminals + daemonRefusal.shownEnded;
			if (ended > 0 && !options.endTerminals) {
				return {
					kind: "error",
					status: 409,
					code: ErrorCode.TERMINALS_WOULD_END,
					message: "Send end_terminals: true to end this hub's terminals.",
					terminals: ended,
				};
			}
			const transfers = this.transfersOn(hostId);
			if (transfers > 0 && options.stopTransfers !== true) {
				return {
					kind: "error",
					status: 409,
					code: ErrorCode.TRANSFERS_WOULD_STOP,
					message:
						this.downloadsOn(hostId) > 0
							? `Send stop_transfers: true to stop the ${this.transfersWords(hostId, transfers)} this host.`
							: "Send stop_transfers: true to stop the uploads to this host.",
					transfers,
					...(this.downloadsOn(hostId) > 0 ? { downloads: this.downloadsOn(hostId) } : {}),
				};
			}
			const interruptUploads = this.uploadsInterrupter(hostId, transfers);
			stopStarted = true;
			const stop = await requestDaemonStop(agent, {
				force: options.force,
				isHubQuitting: () => this.isQuitting(),
				onStopped: () => {
					interruptUploads();
					agent.closedByHub = true;
					this.releaseAgent(hostId, agent);
				},
			});
			if (stop.kind === "refused") {
				return {
					kind: "error",
					status: 409,
					code: ErrorCode.OTHER_HUBS_HOLD_CHANNELS,
					message: stop.message,
					...(stop.otherOwnerChannels !== null && {
						otherOwnerChannels: stop.otherOwnerChannels,
					}),
				};
			}
			interruptUploads();
			let stopped = stop.kind === "stopped";
			// A STOP with no connection to say it on cannot be refused, so it
			// cannot say whether other hubs hold terminals there: only a forced
			// request goes on to the agent's own `--stop`, over SSH.
			if (stop.kind === "unsent" && options.force && !this.isQuitting()) {
				stopped = (await this.runDaemonStopCommand(hostId, agent)).kind === "stopped";
			}
			if (this.isQuitting()) return error(409, "HUB_QUITTING", "The hub is quitting.");
			if (stopped) this.ctx.metaDal.sessions.forgetSshDaemonEndpoint(hostId);
			let updated: Host | undefined;
			try {
				updated = this.ctx.metaDal.updateHost(hostId, { sshRemoteDaemon: false });
				if (!updated) throw new Error("Host disappeared while saving its setting.");
			} catch (cause) {
				diagnose(this.ctx, "error", "stop-keeping: setting write failed", {
					hostId,
					cause: String(cause),
				});
				if (stopped) {
					this.ctx.userDisconnectedHosts.add(hostId);
					this.endHostSession(hostId, "stopped");
				}
				return error(
					500,
					"INTERNAL_ERROR",
					stopped
						? "The agent was stopped, but the setting could not be saved."
						: "The setting could not be saved; the agent was not confirmed stopped.",
				);
			}
			this.ctx.userDisconnectedHosts.add(hostId);
			this.cancelReconnect(hostId);
			if (stopped) {
				this.endHostSession(hostId, "stopped");
				return { kind: "done", response: { outcome: "stopped", ended, host: updated } };
			}
			this.dropConnection(hostId, agent);
			return {
				kind: "done",
				response: {
					outcome: "disabled_not_stopped",
					host: updated,
					message:
						"Lasterm will no longer keep an agent running here. The agent may still be running on the host.",
				},
			};
		} finally {
			this.ctx.stoppingAgents.delete(hostId);
			const session = this.ctx.sessions.get(hostId);
			if (
				stopStarted &&
				!this.isQuitting() &&
				session?.status === "disconnected" &&
				!this.ctx.agents.has(hostId) &&
				!this.ctx.reconnectTimers.has(hostId) &&
				!this.ctx.reconnectAbortControllers.has(hostId) &&
				!this.ctx.acquisitions.has(hostId) &&
				!this.ctx.userDisconnectedHosts.has(hostId)
			) {
				this.sshMgr.scheduleReconnect(hostId, session.id, 0, Date.now());
			}
		}
	}

	/**
	 * What a remote daemon's own list forbids a stop asked from `hostId`
	 * (#701): a list that never came, terminals another host record tracks,
	 * and for Replace, which counts nothing, terminals shown as ended. Else
	 * how many of those stop-keeping counts.
	 */
	private daemonStopRefusal(
		hostId: string,
		agent: SshAgent,
		asking: "stop-keeping" | "replace",
	):
		| {
				readonly code:
					| typeof ErrorCode.NO_DAEMON_CONNECTION
					| typeof ErrorCode.AGENT_UPDATE_STORE_ONLY
					| typeof ErrorCode.AGENT_INVENTORY_UNKNOWN
					| typeof ErrorCode.OTHER_HOST_TERMINALS
					| typeof ErrorCode.TERMINALS_SHOWN_ENDED;
				readonly message: string;
		  }
		| { readonly shownEnded: number } {
		if (agent.sharesLegacyDaemon) {
			if (asking === "replace") {
				return {
					code: ErrorCode.AGENT_UPDATE_STORE_ONLY,
					message:
						"The agent is connected. Only the Microsoft Store version of Lasterm can update it. Updating ends all terminals held by this agent.",
				};
			}
			return {
				code: ErrorCode.NO_DAEMON_CONNECTION,
				message:
					"This Dev connection is resuming terminals on the legacy socket. Stop its agent from the release build.",
			};
		}
		const inventory = agent.daemonInventory;
		if (inventory === undefined) {
			return {
				code: ErrorCode.AGENT_INVENTORY_UNKNOWN,
				message: "This agent has not said which terminals it holds. Reconnect, then try again.",
			};
		}
		const facts = inventoryFacts(inventory, this.ctx.channels, hostId, (channelId) =>
			this.ctx.metaDal.isDetachedSshTerminal(channelId),
		);
		const [other] = facts.elsewhere;
		if (other !== undefined) {
			const label = this.ctx.metaDal.getHost(other)?.label ?? other;
			return {
				code: ErrorCode.OTHER_HOST_TERMINALS,
				message: `Terminals of ${label} run on this agent. Stop it from that host, or end them first.`,
			};
		}
		if (asking === "replace" && facts.shownEnded > 0) {
			const n = facts.shownEnded;
			return {
				code: ErrorCode.TERMINALS_SHOWN_ENDED,
				message: `This agent still runs ${n} terminal${n === 1 ? "" : "s"} shown as ended. Stop keeping an agent here counts them.`,
			};
		}
		return { shownEnded: facts.shownEnded };
	}

	/**
	 * After a stop that was not confirmed, dial an SSH host again when its
	 * connection dropped while the host was held: what Replace does when it
	 * lets go of the host, for the retirement, which held it too (#700).
	 */
	private reconnectAfterUnconfirmedStop(hostId: string): void {
		const session = this.ctx.sessions.get(hostId);
		if (
			!this.isQuitting() &&
			this.ctx.metaDal.getHost(hostId)?.type === "ssh" &&
			session?.status === "disconnected" &&
			!this.ctx.stoppingAgents.has(hostId) &&
			!this.ctx.agents.has(hostId) &&
			!this.ctx.reconnectTimers.has(hostId) &&
			!this.ctx.reconnectAbortControllers.has(hostId) &&
			!this.ctx.acquisitions.has(hostId) &&
			!this.ctx.userDisconnectedHosts.has(hostId)
		) {
			this.sshMgr.scheduleReconnect(hostId, session.id, 0, Date.now());
		}
	}

	/**
	 * The agent's own `--stop` for the daemon `agent` reached, at `remotePath`:
	 * on a Windows host as is (#755), elsewhere with the socket of the state
	 * directory the host resolves. Null when the host cannot say where that is.
	 */
	private async daemonStopCommand(agent: SshAgent, remotePath: string): Promise<string | null> {
		if (agent.remoteOs === "windows")
			return windowsDaemonStopCommand(remotePath, agent.remoteDaemonChannel);
		if (agent.remoteDaemonPaths !== undefined)
			return remoteDaemonStopCommand(
				remotePath,
				agent.remoteDaemonPaths,
				agent.remoteDaemonChannel,
			);
		if (buildChannel() === "dev") return null;
		const resolved = await agent.execOnHost(REMOTE_STATE_DIR_COMMAND);
		const stateDir = resolved.exitCode === 0 ? posixAbsolutePath(resolved.stdout) : null;
		if (stateDir === null) return null;
		return remoteDaemonStopCommand(remotePath, remoteDaemonPaths(stateDir));
	}

	/**
	 * The agent's own `--stop`, run over the SSH connection, for a daemon its
	 * STOP could not reach. The daemon stopping closes its channel, which ends
	 * the SSH client the `--stop` runs on, so the exec may report a failure or
	 * reject after the daemon is gone: the connection closing during the run
	 * counts as the stop, and is the only thing that does besides a zero exit.
	 *
	 * `unknown_path`: the connection does not know the installed binary's path.
	 * `not_run`: the connection changed or the command could not be built.
	 * `failed`: the command ended without the daemon being confirmed gone, with
	 * its exit code, or null when it did not report one.
	 */
	private async runDaemonStopCommand(
		hostId: string,
		agent: SshAgent,
	): Promise<
		| { readonly kind: "stopped" }
		| { readonly kind: "unknown_path" }
		| { readonly kind: "not_run" }
		| { readonly kind: "failed"; readonly exitCode: number | null }
	> {
		let onClose: () => void = () => {};
		let displaced = false;
		const onMessage = (msg: ProtocolMessage): void => {
			if (msg.type === "ERROR" && msg.code === ErrorCode.DISPLACED) displaced = true;
		};
		if (this.ctx.agents.get(hostId) !== agent || this.isQuitting()) return { kind: "not_run" };
		let stopCommand: string | null;
		try {
			const remotePath =
				agent.remoteAgentPath ??
				(agent.remoteDaemonPaths !== undefined ? await agent.verifiedDaemonControlBinary() : null);
			if (typeof remotePath !== "string") return { kind: "unknown_path" };
			stopCommand = await this.daemonStopCommand(agent, remotePath);
		} catch {
			return { kind: "not_run" };
		}
		if (stopCommand === null || this.ctx.agents.get(hostId) !== agent || this.isQuitting()) {
			return { kind: "not_run" };
		}
		const closed = new Promise<{ readonly kind: "stopped" } | { readonly kind: "failed" }>(
			(resolve) => {
				onClose = () => {
					const stopped = !agent.closedByHub && !displaced && !this.isQuitting();
					if (stopped) {
						agent.closedByHub = true;
						this.releaseAgent(hostId, agent);
					}
					resolve(stopped ? { kind: "stopped" } : { kind: "failed" });
				};
			},
		);
		agent.prependListener("message", onMessage);
		agent.prependListener("close", onClose);
		try {
			const exec = async () => {
				const result = await agent.execOnHost(stopCommand);
				const stopped =
					result.exitCode === 0 && !displaced && !agent.closedByHub && !this.isQuitting();
				return stopped
					? ({ kind: "stopped" } as const)
					: ({ kind: "failed", exitCode: result.exitCode } as const);
			};
			const outcome = await Promise.race([
				closed,
				exec().catch(() => ({ kind: "failed", exitCode: null }) as const),
			]);
			return outcome.kind === "failed"
				? { kind: "failed", exitCode: "exitCode" in outcome ? outcome.exitCode : null }
				: outcome;
		} finally {
			agent.off("message", onMessage);
			agent.off("close", onClose);
		}
	}

	/**
	 * Replace the agent serving a host with the one this hub carries.
	 *
	 * There is no way to do this gently: a PTY belongs to the process that
	 * opened it, so everything that daemon is holding ends here. That is the
	 * price, it is written next to the button that asks for this, and it is the
	 * reason the hub does it on its own only once the agent holds none of its
	 * terminals, and is older than itself (#456, #805).
	 *
	 * The stop goes over the connection already open — opening another would
	 * ask for a password again — and the agent is dropped afterwards, so the
	 * next attach connects fresh and deploys the matching binary.
	 *
	 * The daemon is asked over the protocol (#127), and refuses while other
	 * hubs hold terminals there unless `force` says to end those too. One the
	 * STOP cannot reach is stopped with its own `--stop`, which knows nothing
	 * of other hubs.
	 *
	 * The local host is answered by {@link replaceLocalAgent}.
	 */
	async replaceAgent(
		hostId: string,
		options: {
			readonly force?: boolean;
			/** The uploads to the host stop too, the person having been told how many (#833). */
			readonly stopTransfers?: boolean;
		} = {},
	): Promise<ReplaceAgentOutcome> {
		// An outdated agent being replaced there already finishes first (#805).
		if (this.retirement.isUnderWay(hostId)) await this.retirement.settled(hostId);
		if (this.hostIsBeingStopped(hostId)) {
			return {
				replaced: false,
				code: ErrorCode.HOST_BUSY,
				message: "This host's agent is being stopped.",
			};
		}
		if (this.ctx.metaDal.getHost(hostId)?.type === "local") return this.replaceLocalAgent(hostId);
		this.ctx.stoppingAgents.add(hostId);
		let heldAgent = false;
		try {
			const agent = this.ctx.agents.get(hostId);
			if (!(agent instanceof SshAgent) || !agent.connected) {
				return { replaced: false, message: "This host has no agent connected to replace." };
			}
			if (!agent.usedRemoteDaemon) {
				return {
					replaced: false,
					message:
						"This host's agent runs with its connection, so it is already replaced whenever it reconnects.",
				};
			}
			const daemonRefusal = this.daemonStopRefusal(hostId, agent, "replace");
			if ("code" in daemonRefusal) {
				return { replaced: false, code: daemonRefusal.code, message: daemonRefusal.message };
			}
			heldAgent = true;
			const transfers = this.transfersOn(hostId);
			if (transfers > 0 && options.stopTransfers !== true) {
				return {
					replaced: false,
					code: ErrorCode.TRANSFERS_WOULD_STOP,
					message:
						this.downloadsOn(hostId) > 0
							? `Send stop_transfers: true to stop the ${this.transfersWords(hostId, transfers)} this host.`
							: "Send stop_transfers: true to stop the uploads to this host.",
					transfers,
					...(this.downloadsOn(hostId) > 0 ? { downloads: this.downloadsOn(hostId) } : {}),
				};
			}
			const outcome = await this.stopAgentToReplace(
				hostId,
				agent,
				options,
				this.uploadsInterrupter(hostId, transfers),
			);
			if (outcome.replaced) {
				this.ctx.metaDal.sessions.forgetSshDaemonEndpoint(hostId);
				this.lifecycle.endChannelsOfStoppedAgent(hostId);
			}
			return outcome;
		} finally {
			this.ctx.stoppingAgents.delete(hostId);
			const session = this.ctx.sessions.get(hostId);
			if (
				heldAgent &&
				session?.status === "disconnected" &&
				!this.ctx.agents.has(hostId) &&
				!this.ctx.reconnectTimers.has(hostId) &&
				!this.ctx.reconnectAbortControllers.has(hostId) &&
				!this.ctx.acquisitions.has(hostId) &&
				!this.ctx.userDisconnectedHosts.has(hostId)
			) {
				this.sshMgr.scheduleReconnect(hostId, session.id, 0, Date.now());
			}
		}
	}

	/**
	 * Stop the daemon `agent` reaches, and let go of the connection once it has.
	 * `interruptUploads` runs on every answer but a refusal or an error, which
	 * stop nothing and keep the connection: the agent stopped, its connection
	 * ended (a displaced one included, which this hub closes), the wait ended
	 * with no answer while it may be ending, or the STOP could not be sent,
	 * the link being gone already (#1102).
	 */
	private async stopAgentToReplace(
		hostId: string,
		agent: SshAgent,
		options: { readonly force?: boolean },
		interruptUploads: () => void,
	): Promise<ReplaceAgentOutcome> {
		const stop = await requestDaemonStop(agent, {
			force: options.force === true,
			isHubQuitting: () => this.isQuitting(),
			// Let go first: a stop that was asked for is not a dropped link to
			// dial again, which is what the close handling would otherwise read,
			// and the security log records the disconnect as this hub's doing.
			onStopped: () => {
				interruptUploads();
				agent.closedByHub = true;
				this.releaseAgent(hostId, agent);
			},
		});
		if (stop.kind !== "refused" && stop.kind !== "error") interruptUploads();
		switch (stop.kind) {
			case "displaced":
			case "closed_by_hub":
			case "unconfirmed":
				return {
					replaced: false,
					message: "The connection ended without confirming the agent stopped.",
				};
			case "stopped":
				return {
					replaced: true,
					message: "The agent was stopped. The next terminal on this host starts the current one.",
				};
			case "refused":
				return {
					replaced: false,
					code: ErrorCode.OTHER_HUBS_HOLD_CHANNELS,
					message: stop.message,
					...(stop.otherOwnerChannels !== null && {
						otherOwnerChannels: stop.otherOwnerChannels,
					}),
				};
			case "error":
				return {
					replaced: false,
					message: `The agent would not stop (${stop.code}: ${stop.message}). Nothing was changed.`,
				};
			case "timeout":
				return {
					replaced: false,
					message:
						"The agent did not say it had stopped. Its terminals may be ending; look again before asking twice.",
				};
			case "unsent":
				// No connection to say it on, so the link the uploads used is
				// gone: the out-of-band stop below runs over SSH.
				break;
		}

		const run = await this.runDaemonStopCommand(hostId, agent);
		if (run.kind === "unknown_path") {
			return { replaced: false, message: "This hub does not know where that agent is installed." };
		}
		if (run.kind === "not_run") {
			return { replaced: false, message: "The host could not say where its agent's socket is." };
		}
		if (run.kind === "failed") {
			// Not "nothing was changed": a connection that closed under the
			// command did not confirm the stop either way (#1111).
			return {
				replaced: false,
				message:
					agent.closedByHub || !agent.connected
						? "The connection ended without confirming the agent stopped."
						: run.exitCode === null
							? "The stop command failed without confirming the agent stopped."
							: `The agent would not stop (exit ${run.exitCode}).`,
			};
		}

		// Its terminals ended with it. Letting go of the connection is what makes
		// the next attach deploy and start the version this hub carries.
		agent.close();
		this.releaseAgent(hostId, agent);
		return {
			replaced: true,
			message: "The agent was stopped. The next terminal on this host starts the current one.",
		};
	}

	/**
	 * Interrupt the uploads to `hostId`, once, when the stop they were
	 * consented for goes ahead (#833): never before the STOP is answered,
	 * unanswered in time, or could not be sent, so that a refusal, which stops
	 * nothing, leaves them running (#1102). Each caller says which outcomes
	 * interrupt them; `onStopped` calls it before the hub lets go of the
	 * connection they use.
	 */
	private uploadsInterrupter(hostId: string, transfers: number): () => void {
		let done = transfers === 0;
		return () => {
			if (done) return;
			done = true;
			this.transfers?.interruptOn(hostId);
		};
	}

	/** Stop reaching this host through `agent`, if it still is the way to. */
	private releaseAgent(hostId: string, agent: AgentConnection): void {
		if (this.ctx.agents.get(hostId) === agent) {
			this.ctx.agents.delete(hostId);
			this.sshPorts.release(hostId, agent);
			// Its close comes after, as a stale one: the recordings learn of the loss here (#80).
			this.ctx.recorder?.onAgentLost(hostId);
			if (this.isQuitting()) return;
			// Only what the windows are told. Its read of the host can throw on
			// meta.db, and must not stop the stop or close that let go of the
			// agent, nor the recordings' ends that follow it (#80).
			try {
				this.broadcaster.announceSessionState(hostId);
			} catch (err) {
				diagnose(this.ctx, "warn", "session-manager: session state not announced", {
					hostId,
					code: (err as { code?: unknown } | null)?.code ?? "unknown",
				});
			}
		}
	}

	// ─── An agent older than this hub (#805) ────────────────────────────────

	/**
	 * Replace on the local host: what the hub now does by itself, done now.
	 *
	 * An agent older than the hub is replaced as soon as it holds none of this
	 * hub's terminals, so there is nothing left for a request to do but that.
	 * Ending the local terminals to replace their agent is what Quit completely
	 * is for, and the local host offers no button that asks for it.
	 */
	private async replaceLocalAgent(hostId: string): Promise<ReplaceAgentOutcome> {
		const agent = this.ctx.agents.get(hostId);
		if (agent?.connected !== true) {
			return {
				replaced: false,
				message:
					"This hub is not connected to this host's agent. The next terminal opened here replaces it if it is older than this Lasterm.",
			};
		}
		const running = agent.helloMessage?.agentVersion;
		if (running === undefined || !isOlderVersion(running, HUB_VERSION)) {
			return {
				replaced: false,
				message: `This host's agent (${running ?? "version unknown"}) is not older than this Lasterm (${HUB_VERSION}): there is nothing to replace.`,
			};
		}
		let live = 0;
		for (const channel of this.ctx.channels.values()) {
			if (channel.hostId === hostId && channel.status !== "dead") live++;
		}
		if (live > 0) {
			return {
				replaced: false,
				message: `This host's agent is replaced by itself as soon as none of this hub's terminals runs on it. ${live} still ${live === 1 ? "does" : "do"}.`,
			};
		}
		if (this.retirement.wasRetired(hostId, running)) {
			return {
				replaced: false,
				message: `An agent ${running} was stopped here already, and the one that took its place is ${running} too: replacing it would start the same version again.`,
			};
		}
		const retiring = this.retirement.retireIfIdle(hostId);
		if (retiring === null) {
			return {
				replaced: false,
				message: "A terminal is starting on this host. Its agent is replaced once none runs on it.",
			};
		}
		const outcome = await retiring;
		switch (outcome.kind) {
			case "retired":
				return {
					replaced: true,
					message: "The agent was stopped, and the one this Lasterm carries runs in its place.",
				};
			case "refused": {
				// Not offered with `force`: ending other hubs' terminals to replace
				// the local agent is not this request's to do.
				const held = outcome.otherOwnerChannels;
				const which = held === null ? "terminals" : `${held} terminal${held === 1 ? "" : "s"}`;
				return {
					replaced: false,
					message: `Other Lasterm hubs hold ${which} on this agent, so it is kept until they have ended.`,
				};
			}
			case "unconfirmed":
				return {
					replaced: false,
					message: "The agent did not confirm it had stopped. Nothing was changed.",
				};
		}
	}

	/**
	 * The agent a start goes to once the outdated one it reached has been
	 * dealt with: the host's agent then, or one reached again when there is
	 * none. Null when none could be.
	 *
	 * Locally the retirement has started the agent beside the hub already;
	 * if it could not, it is tried once more here. A remote host is reached
	 * again, which deploys and starts the current agent: the same connection a
	 * restart makes, its questions put to a window.
	 */
	private async agentAfterRetirement(
		hostId: string,
		retiring: Promise<unknown>,
	): Promise<AgentConnection | null> {
		await retiring;
		const current = this.ctx.agents.get(hostId);
		if (current?.connected === true) return current;
		if (this.isQuitting()) return null;
		if (this.ctx.metaDal.getHost(hostId)?.type === "ssh") {
			const reached = (await this.lifecycle.onReconnectAgent?.(hostId)) === true;
			const agent = this.ctx.agents.get(hostId);
			return reached && agent?.connected === true ? agent : null;
		}
		const session = this.ctx.sessions.get(hostId);
		if (session === undefined) return null;
		try {
			return await this.agentMgr.connectDaemonAgent(hostId, session.id);
		} catch {
			return null;
		}
	}

	/**
	 * Start the agent beside this hub for the local host's session, in place
	 * of the outdated one just stopped (#805). Never rejects: one that does not
	 * start leaves the session disconnected, and the next terminal tries again.
	 */
	private async startLocalAgentAgain(hostId: string, sessionId: string): Promise<void> {
		try {
			await this.agentMgr.reconnectDaemon(hostId, sessionId);
		} catch (error) {
			diagnose(this.ctx, "warn", "session-manager: the current local agent did not start", {
				hostId,
				message: error instanceof Error ? error.message : String(error),
			});
			if (!this.isQuitting() && this.ctx.sessions.get(hostId)?.id === sessionId) {
				this.broadcaster.updateSessionStatus(hostId, sessionId, "disconnected");
			}
		}
	}

	// ─── A host's connection, on request (#648) ──────────────────────────────

	/**
	 * Connect an SSH host and make its agent ready, without starting a
	 * terminal: the host menu's Connect.
	 *
	 * The first connection a terminal makes, less the terminal: the same
	 * questions (host key, passphrase, agent binary), put to the window that
	 * asked, and the same errors, sent to it. What a daemon still holds there
	 * is taken up. It answers at once, since a question may stay on screen for
	 * as long as it takes to answer, which no request waits out: the host's
	 * session says the rest, `starting` then `active`.
	 */
	connectHost(
		hostId: string,
		options: {
			readonly clientId?: string;
			readonly authorizeSshPorts?: boolean;
			/** The user asked to resume a terminal from its banner. */
			readonly resumeTerminal?: boolean;
			readonly recoverDaemon?: boolean;
			readonly migrationClientId?: string;
			/** Told why the connection was not made, when it failed (#860). */
			readonly onFailure?: (error: unknown) => void;
			/** Report a shared inventory-link loss to this window as a host action. */
			readonly notifyJoinedInventoryLoss?: boolean;
			/**
			 * Reach the daemon already running there and nothing else, then
			 * store Yes for the host (#701): the host menu's "Keep the agent left
			 * here and connect".
			 */
			readonly daemonOnly?: boolean;
			/** With `daemonOnly`: the host was stored Yes. */
			readonly onHostStored?: () => void;
		} = {},
	): HostConnectionOutcome {
		const host = this.ctx.metaDal.getHost(hostId);
		if (this.hostIsBeingStopped(hostId)) return { kind: "busy" };
		if (host?.type !== "ssh") return { kind: "not-ssh" };
		if (this.isQuitting()) return { kind: "quitting" };
		if (this.daemonOnlyReaches.has(hostId)) return { kind: "connecting-already" };
		if (options.daemonOnly === true) {
			// Deploying nothing, this connection detects nothing, and which way
			// a daemon is reached depends on the system (#701, #755).
			if (host.os === null || host.os === undefined) return { kind: "daemon-not-possible" };
			// An agent published while its acquisition is open is still being taken up
			// (#1165): another connection is under way, whatever the agent says.
			// So is one a reconnect published, whose daemon's list is being taken up (#1169).
			if (
				this.ctx.acquisitions.has(hostId) ||
				this.lifecycle.adoptionSettled(hostId) !== undefined
			) {
				return { kind: "connecting-already" };
			}
			const agent = this.ctx.agents.get(hostId);
			if (agent?.connected === true) {
				if (!(agent instanceof SshAgent) || !agent.usedRemoteDaemon) {
					return { kind: "no-daemon-connection" };
				}
				this.userActsOnHost(hostId, true);
				return { kind: "connected" };
			}
			// Never joined: what it would join may deploy, launch or run stdio.
			if (this.ctx.acquisitions.has(hostId)) return { kind: "connecting-already" };
			this.userActsOnHost(hostId, false);
			return {
				kind: "connecting",
				ended: 0,
				done: this.reachHostOnRequest(hostId, host, options.clientId, {
					onFailure: options.onFailure,
					daemonOnly: { onHostStored: options.onHostStored },
				}),
			};
		}
		const agent = this.ctx.agents.get(hostId);
		// Share a pending stdio replacement only while the host still wants a daemon.
		const adoption = this.pendingStdioReplacement(hostId);
		const switchToStdio =
			adoption !== undefined &&
			!hostKeepsDaemon(host, this.ctx.configResolver?.sshConfig?.remoteDaemon === true);
		if (adoption !== undefined && !switchToStdio && !this.ctx.acquisitions.has(hostId)) {
			return {
				kind: "connecting",
				ended: 0,
				done: adoption.then(
					() => this.ctx.agents.get(hostId)?.connected === true,
					(error: unknown) => {
						options.onFailure?.(error);
						this.notifyStdioReplacementFailure(
							this.promptClientFor(options.clientId),
							hostId,
							error,
						);
						return false;
					},
				),
			};
		}
		const pendingInventory = this.hasPublishedDaemonAcquisition(hostId, agent);
		if (agent?.connected === true && !pendingInventory) {
			this.userActsOnHost(hostId, true);
			return { kind: "connected" };
		}
		if (!pendingInventory) {
			// Said by the `starting` that follows at once, with the flag gone.
			this.userActsOnHost(hostId, false);
			this.askServerAgain(hostId);
		}
		return {
			kind: "connecting",
			ended: 0,
			done: this.reachHostOnRequest(hostId, host, options.clientId, {
				onFailure: options.onFailure,
				authorizeSshPorts: options.authorizeSshPorts,
				resumeTerminal: options.resumeTerminal,
				recoverDaemon: options.recoverDaemon ?? false,
				migrationClientId: options.migrationClientId,
				notifyJoinedInventoryLoss: options.notifyJoinedInventoryLoss ?? true,
			}),
		};
	}

	private hasPublishedDaemonAcquisition(
		hostId: string,
		agent: AgentConnection | undefined,
	): boolean {
		return (
			agent instanceof SshAgent &&
			agent.usedRemoteDaemon &&
			this.ctx.acquisitions.get(hostId)?.state === "CONNECTING"
		);
	}

	private pendingStdioReplacement(hostId: string): Promise<void> | undefined {
		return !this.ctx.agents.has(hostId) && this.ctx.sessions.get(hostId)?.sshTerminalsKept === false
			? this.lifecycle.adoptionSettled(hostId)
			: undefined;
	}

	private notifyStdioReplacementFailure(client: WsClient, hostId: string, error: unknown): void {
		if (
			error instanceof AgentRefusedHub ||
			error instanceof HubQuittingError ||
			(error instanceof Error && error.name === "AbortError")
		) {
			return;
		}
		const expected =
			error instanceof SshDaemonInventoryError || error instanceof SshTargetChangedError;
		if (!expected) {
			diagnose(this.ctx, "warn", "Could not finish connecting to the daemon", {
				hostId,
				message: error instanceof Error ? error.message : String(error),
			});
		}
		client.send({
			type: "ERROR",
			code: error instanceof SshTargetChangedError ? ErrorCode.HOST_CHANGED : "SSH_CONNECT_FAILED",
			hostId,
			message: expected
				? error.message
				: "Could not finish connecting to the daemon. Connect again.",
		});
	}

	/**
	 * Close a host's connection and open it again: the host menu's Reconnect.
	 *
	 * A daemon keeps its terminals across it, and they are taken up on the
	 * new connection. An agent on stdio ends with its connection, and its
	 * terminals with it (`stopped`): that is refused, and nothing is done,
	 * unless `force` says the person was told how many.
	 */
	reconnectHost(
		hostId: string,
		options: {
			readonly clientId?: string;
			readonly force?: boolean;
			readonly recoverDaemon?: boolean;
			readonly migrationClientId?: string;
		} = {},
	): HostConnectionOutcome {
		const host = this.ctx.metaDal.getHost(hostId);
		if (this.hostIsBeingStopped(hostId)) return { kind: "busy" };
		if (host?.type !== "ssh") return { kind: "not-ssh" };
		if (this.isQuitting()) return { kind: "quitting" };
		const facts = this.connectionFacts(hostId, host);
		const ending = terminalsEndedByReconnect(facts);
		const transfers =
			this.ctx.agents.get(hostId)?.connected === true ? this.transfersOn(hostId) : 0;
		const refused = this.wouldStop(
			ending,
			transfers,
			options.force,
			transfers > 0 ? this.downloadsOn(hostId) : 0,
		);
		if (refused !== null) return refused;
		if (transfers > 0) this.transfers?.interruptOn(hostId);
		this.userActsOnHost(hostId, false);
		this.askServerAgain(hostId);
		const agent = this.ctx.agents.get(hostId);
		const pendingInventory = this.hasPublishedDaemonAcquisition(hostId, agent);
		if (pendingInventory) this.closeAcquisition(hostId);
		if (agent !== undefined && (agent.connected || pendingInventory)) {
			if (pendingInventory || terminalsOutliveConnection(facts)) this.dropConnection(hostId, agent);
			else this.endHostSession(hostId, "stopped");
		}
		return {
			kind: "connecting",
			ended: ending,
			done: this.reachHostOnRequest(hostId, host, options.clientId, {
				authorizeSshPorts: true,
				recoverDaemon: options.recoverDaemon ?? false,
				migrationClientId: options.migrationClientId,
				notifyJoinedInventoryLoss: true,
			}),
		};
	}

	/**
	 * Close a host's connection, and leave it closed: the host menu's
	 * Disconnect.
	 *
	 * A daemon's terminals keep running on the host, and its session waits,
	 * `disconnected`, as after a hub restart. On stdio the terminals end with
	 * the connection (`stopped`), which is refused unless `force` says the
	 * person was told how many. Either way the hub reaches for the host no
	 * more (`userDisconnectedHosts`) until someone acts on it again.
	 */
	disconnectHost(
		hostId: string,
		options: { readonly force?: boolean } = {},
	): HostConnectionOutcome {
		const host = this.ctx.metaDal.getHost(hostId);
		if (this.hostIsBeingStopped(hostId)) return { kind: "busy" };
		if (host?.type !== "ssh") return { kind: "not-ssh" };
		if (this.isQuitting()) return { kind: "quitting" };
		const facts = this.connectionFacts(hostId, host);
		const ending = terminalsEndedByDisconnect(facts);
		const transfers = this.transfersOn(hostId);
		const refused = this.wouldStop(ending, transfers, options.force, this.downloadsOn(hostId));
		if (refused !== null) return refused;
		if (transfers > 0) this.transfers?.interruptOn(hostId);
		const session = this.ctx.sessions.get(hostId);
		const agent = this.ctx.agents.get(hostId);
		// Nothing connected, nothing on its way, nothing waiting to come back.
		if (session === undefined && agent === undefined && !this.ctx.acquisitions.has(hostId)) {
			return { kind: "disconnected", ended: 0 };
		}

		// First, so that everything said from here on carries it.
		this.ctx.userDisconnectedHosts.add(hostId);
		this.cancelReconnect(hostId);
		this.closeAcquisition(hostId);
		// A pending Connect may be taking up an existing daemon session.
		if (
			terminalsOutliveConnection(facts) &&
			session !== undefined &&
			(session.status !== "starting" || facts.liveTerminals > 0)
		) {
			if (agent !== undefined) this.dropConnection(hostId, agent);
			else this.broadcaster.updateSessionStatus(hostId, session.id, "disconnected");
		} else {
			this.endHostSession(hostId, "stopped");
		}
		diagnose(this.ctx, "info", "session-manager: host disconnected by its user", {
			hostId,
			ended: ending,
		});
		return { kind: "disconnected", ended: ending };
	}

	/** Delete a host in one turn, after counting what the person must consent to (#910). */
	deleteHost(
		hostId: string,
		options: { readonly force?: boolean } = {},
	):
		| { kind: "deleted" }
		| {
				kind: "refused";
				code: string;
				message: string;
				terminals?: number;
				unreachable?: number;
				transfers?: number;
		  } {
		if (this.isQuitting())
			return { kind: "refused", code: "HUB_QUITTING", message: "The hub is quitting." };
		if (this.ctx.stoppingAgents.has(hostId)) {
			return { kind: "refused", code: "HOST_BUSY", message: "This host's agent is being stopped." };
		}
		if (
			this.ctx.acquisitions.has(hostId) ||
			this.retirement.isStarting(hostId) ||
			this.agentMgr.isDaemonAttachPending(hostId)
		) {
			return {
				kind: "refused",
				code: "HOST_BUSY",
				message:
					"A terminal or a connection is starting on this host. Wait for it, or answer or cancel its question, then delete the host.",
			};
		}
		const transfers = this.transfersOn(hostId);
		if (transfers > 0)
			return {
				kind: "refused",
				code: ErrorCode.TRANSFERS_RUNNING,
				transfers,
				message: `${this.transfersWords(hostId, transfers)} this host ${transfers === 1 ? "is" : "are"} running. Wait for them to end or cancel them, then delete the host.`,
			};
		const terminals = [...this.ctx.channels].filter(
			([, ch]) => ch.hostId === hostId && ch.status !== "dead",
		);
		const unreachable = this.ctx.agents.get(hostId)?.connected === true ? 0 : terminals.length;
		if (terminals.length > 0 && options.force !== true) {
			const singular = terminals.length === 1;
			const text = `${terminalsText(terminals.length)} on this host ${singular ? "has" : "have"} not ended`;
			const message =
				unreachable > 0
					? `${text}, and this hub is not connected to ${singular ? "its" : "their"} agent: nothing can be sent to ${singular ? "it" : "them"}, and ${singular ? "it" : "they"} may keep running.${this.ctx.metaDal.getHost(hostId)?.type === "ssh" ? ` Connecting the host first may reach ${singular ? "it" : "them"}; or send force=true to delete it anyway.` : " Send force=true to delete it anyway."}`
					: `${text}. Send force=true to ask ${singular ? "its" : "their"} agent to end ${singular ? "it" : "them"} and delete the host.`;
			return {
				kind: "refused",
				code: ErrorCode.TERMINALS_WOULD_END,
				message,
				terminals: terminals.length,
				...(unreachable > 0 && { unreachable }),
			};
		}
		this.ctx.stoppingAgents.add(hostId);
		try {
			for (const [channelId] of terminals) this.lifecycle.destroyChannel(channelId);
			this.cancelReconnect(hostId);
			this.endHostSession(hostId, "killed");
			// A disconnected host need not have a session in this hub run.
			for (const [channelId, channel] of this.ctx.channels) {
				if (channel.hostId === hostId) this.lifecycle.forgetChannel(channelId);
			}
			this.dbManager.meta.transaction(() => {
				this.ctx.metaDal.deleteCascadeForHost(hostId);
				this.ctx.metaDal.deleteHost(hostId);
			})();
			this.ctx.logDetail?.hostsChanged();
		} finally {
			this.ctx.stoppingAgents.delete(hostId);
		}
		this.ctx.passphraseCache.delete(hostId);
		for (const key of this.ctx.elevationCache.keys()) {
			if (key.startsWith(`${hostId}:`)) this.ctx.elevationCache.delete(key);
		}
		this.ctx.trustedAgentSha256.delete(hostId);
		this.ctx.trustedOnceFingerprints.delete(hostId);
		diagnose(this.ctx, "info", "session-manager: host deleted", {
			hostId,
			ended: terminals.length - unreachable,
			unreachable,
		});
		return { kind: "deleted" };
	}

	/**
	 * The refusal of a gesture that closes a host's connection, unless `force`
	 * says the person was told: terminals that would end, uploads that would
	 * stop (#833), or both, counted in one answer so that one question asks
	 * about both.
	 */
	private wouldStop(
		terminals: number,
		transfers: number,
		force: boolean | undefined,
		downloads = 0,
	): HostConnectionOutcome | null {
		if (force === true) return null;
		if (terminals > 0) {
			return {
				kind: "terminals-would-end",
				terminals,
				...(transfers > 0 ? { transfers } : {}),
				...(downloads > 0 ? { downloads } : {}),
			};
		}
		if (transfers > 0) {
			return { kind: "transfers-would-stop", transfers, ...(downloads > 0 ? { downloads } : {}) };
		}
		return null;
	}

	/** What decides how many terminals end with a host's connection. */
	private connectionFacts(hostId: string, host: Host): HostConnectionFacts {
		const agent = this.ctx.agents.get(hostId);
		const sshTerminalsKept = this.ctx.sessions.get(hostId)?.sshTerminalsKept;
		let liveTerminals = 0;
		for (const channel of this.ctx.channels.values()) {
			if (channel.hostId === hostId && channel.status !== "dead") liveTerminals++;
		}
		return {
			agent:
				agent === undefined
					? undefined
					: {
							connected: agent.connected,
							usedRemoteDaemon: agent instanceof SshAgent && agent.usedRemoteDaemon,
						},
			hostKeepsDaemon: hostKeepsDaemon(
				host,
				this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
			),
			sshTerminalsKept,
			liveTerminals,
		};
	}

	/**
	 * Someone acted on this host: what they did reaches for it, and the hub
	 * holds back from doing so no more (#648). `announce` tells every window
	 * at once; a caller that is about to say `starting` lets that say it.
	 */
	private userActsOnHost(hostId: string, announce: boolean): void {
		if (!this.ctx.userDisconnectedHosts.delete(hostId)) return;
		if (announce) this.broadcaster.announceSessionState(hostId);
	}

	/**
	 * A person's Connect or Reconnect: the connection it opens tries the
	 * socket's channel again, since the server may allow socket forwarding now
	 * (#765). Nothing else forgets a refusal, short of a change to the route it
	 * was seen on: a terminal opened there goes straight to the relay (#755).
	 */
	private askServerAgain(hostId: string): void {
		this.ctx.socketForwardingRefusals.delete(hostId);
	}

	/**
	 * Close this hub's connection to a host on purpose. It is let go of first,
	 * so that its end is read as the hub's doing, not as a lost link to dial
	 * again.
	 */
	private letGoOfConnection(hostId: string, agent: AgentConnection): void {
		this.releaseAgent(hostId, agent);
		void agent.close();
	}

	/** Close the connection, and keep the session: its terminals are still out there. */
	private dropConnection(hostId: string, agent: AgentConnection): void {
		this.letGoOfConnection(hostId, agent);
		const session = this.ctx.sessions.get(hostId);
		if (session !== undefined) {
			this.broadcaster.updateSessionStatus(hostId, session.id, "disconnected");
		}
	}

	private hostIsLocalWithHeldSshTerminals(host: Host): boolean {
		return (
			host.type === "local" && holdsSshDaemonTerminals(this.ctx, this.ctx.sessions.get(host.id))
		);
	}

	/** Resolve held terminals before a start decides which connection it needs. */
	private reachHeldDaemonForTerminal(
		host: Host,
		requester?: string | WsClient,
		onFailure?: (error: unknown) => void,
		implicitTerminalOpen = false,
	): Promise<boolean> | undefined {
		if (
			host.type !== "ssh" ||
			(this.ctx.agents.get(host.id)?.connected === true && !this.ctx.acquisitions.has(host.id)) ||
			!holdsSshDaemonTerminals(this.ctx, this.ctx.sessions.get(host.id))
		) {
			return undefined;
		}
		return this.reachHostOnRequest(host.id, host, requester, {
			onFailure,
			implicitTerminalOpen,
		}).then(async (reached) => {
			// A completed list can arrange for an outdated daemon to be replaced.
			if (reached && this.retirement.isUnderWay(host.id)) await this.retirement.settled(host.id);
			return reached;
		});
	}

	/** Once no terminal needs its daemon, the next start uses the saved transport. */
	private prepareTerminalTransport(host: Host): "ready" | "busy" | "released" {
		const agent = this.ctx.agents.get(host.id);
		if (
			!(agent instanceof SshAgent) ||
			!agent.connected ||
			!agent.usedRemoteDaemon ||
			(host.type === "ssh" &&
				!agent.sharesLegacyDaemon &&
				hostKeepsDaemon(host, this.ctx.configResolver?.sshConfig?.remoteDaemon === true)) ||
			holdsSshDaemonTerminals(this.ctx, this.ctx.sessions.get(host.id)) ||
			(agent.sharesLegacyDaemon && hasLiveHostTerminals(this.ctx, host.id))
		) {
			return "ready";
		}
		if (
			this.ctx.acquisitions.has(host.id) ||
			this.retirement.isStarting(host.id) ||
			this.transfersOn(host.id) > 0
		) {
			return "busy";
		}
		this.dropConnection(host.id, agent);
		return "released";
	}

	/**
	 * Close the connection and the session with it, its terminals ending for
	 * `endReason`, as `closeSession` does for DELETE /api/sessions/:id.
	 */
	private endHostSession(hostId: string, endReason: ChannelEndReason): void {
		const agent = this.ctx.agents.get(hostId);
		if (agent !== undefined) this.letGoOfConnection(hostId, agent);
		this.closeAcquisition(hostId);
		const session = this.ctx.sessions.get(hostId);
		if (session === undefined) return;
		const clearSend = (routeClientId: string, msg: Record<string, unknown>) => {
			this.ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
		};
		clearContext(this.ctx, reconnectContextId(session.id), clearSend);
		clearElevationContextsForSession(this.ctx, session.id, clearSend);
		this.lifecycle.closeSession(hostId, session.id, endReason);
		this.ctx.metaDal.sessions.forgetSshDaemonSession(hostId, session.id);
	}

	/** Stop the connection a SPAWN or a Connect is making, and its questions. */
	private closeAcquisition(hostId: string): void {
		const closed = Acq.close(this.ctx, hostId);
		if (closed === null) return;
		clearContext(this.ctx, closed.id, (routeClientId, msg) => {
			this.ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
		});
	}

	/** Call off the reconnect a lost link has waiting, or under way. */
	private cancelReconnect(hostId: string): void {
		const timer = this.ctx.reconnectTimers.get(hostId);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.ctx.reconnectTimers.delete(hostId);
		}
		const controller = this.ctx.reconnectAbortControllers.get(hostId);
		if (controller !== undefined) {
			controller.abort();
			this.ctx.reconnectAbortControllers.delete(hostId);
		}
	}

	/**
	 * Whether something of this hub holds the host's connection: a terminal
	 * that has not ended, or an upload running or queued (#833). An
	 * acquisition with only an upload behind it is not abandoned.
	 */
	private holdsHost(hostId: string): boolean {
		return this.hostHasLiveChannels(hostId) || this.transfersOn(hostId) > 0;
	}

	/**
	 * How many transfers hold this host: uploads running or queued (#833), and
	 * downloads with a response being sent (#840).
	 */
	private transfersOn(hostId: string): number {
		return (this.transfers?.activeOn(hostId) ?? 0) + this.downloadsOn(hostId);
	}

	/** How many downloads have a response from this host being sent (#840). */
	private downloadsOn(hostId: string): number {
		return this.downloads.count(hostId);
	}

	/**
	 * Count a download response from a host until the returned function is
	 * called; those of the same `download` count once (#840).
	 */
	downloadOpened(hostId: string, download?: string): () => void {
		return this.downloads.opened(hostId, download);
	}

	/**
	 * Keep the hub from letting go of a host by itself until the returned
	 * function is called: a download response from it is being opened (#840).
	 */
	downloadOpening(hostId: string): () => void {
		return this.downloads.opening(hostId);
	}

	/** "1 upload", "2 downloads", "1 upload and 2 downloads": what would stop on this host. */
	private transfersWords(hostId: string, transfers: number): string {
		const downloads = Math.min(this.downloadsOn(hostId), transfers);
		return `${transfersText(transfers - downloads, downloads)} ${downloads > 0 ? "on" : "to"}`;
	}

	/** Whether this hub holds a terminal on the host that has not ended. */
	private hostHasLiveChannels(hostId: string): boolean {
		for (const channel of this.ctx.channels.values()) {
			if (channel.hostId === hostId && channel.status !== "dead") return true;
		}
		return false;
	}

	/**
	 * The window a connection asked for over REST puts its questions to: the
	 * one it names, while it is here; else the first there is, as for the
	 * reconnect a pane asks for. With none, nothing can be asked, and a host
	 * that needs an answer is not reached.
	 */
	private promptClientFor(clientId: string | undefined): WsClient {
		const named = clientId === undefined ? undefined : this.ctx.clients.get(clientId);
		if (named !== undefined) return named;
		const firstId = [...this.ctx.clients.keys()].sort()[0];
		const first = firstId === undefined ? undefined : this.ctx.clients.get(firstId);
		return first ?? { id: `rest-${generateId()}`, send: () => {}, attachedChannels: new Set() };
	}

	private recordedRelayBinding(host: Host): SshDaemonEndpoint | undefined {
		const endpoint = this.ctx.metaDal.sessions.sshDaemonEndpoint(host.id);
		if (
			endpoint?.recovering !== 0 ||
			endpoint.binarySha256 != null ||
			endpoint.migrationState != null ||
			!endpoint.dir.startsWith("/") ||
			endpoint.route !== sshDaemonRoute(this.ctx.metaDal, host) ||
			this.ctx.sessions.get(host.id)?.id !== endpoint.sessionId
		)
			return undefined;
		for (const channel of this.ctx.channels.values()) {
			if (
				channel.hostId === host.id &&
				channel.sessionId === endpoint.sessionId &&
				channel.status !== "dead"
			) {
				return endpoint;
			}
		}
		return undefined;
	}

	private relayBindingStillCurrent(host: Host, expected: SshDaemonEndpoint): boolean {
		const currentHost = this.ctx.metaDal.getHost(host.id);
		if (currentHost === undefined || !sameSshTarget(host, currentHost)) return false;
		const current = this.recordedRelayBinding(currentHost);
		return (
			current !== undefined &&
			current.sessionId === expected.sessionId &&
			current.route === expected.route &&
			current.dir === expected.dir &&
			current.channel === expected.channel &&
			current.username === expected.username &&
			current.fingerprint === expected.fingerprint
		);
	}

	private async shareRelayRetry(
		previous: SessionAcquisition,
		host: Host,
		client: WsClient,
		options: Pick<ReachHostOptions, "resumeTerminal" | "recoverDaemon" | "onFailure">,
		portsRoute: string | null,
	): Promise<boolean> {
		let retry = this.relayRetries.get(previous);
		if (retry === undefined) {
			let error: unknown;
			let notification: ErrorMessage | undefined;
			const notified = new Set<string>();
			const reportingClient: WsClient = {
				...client,
				send: (frame) => {
					if (frame.type === "ERROR") {
						notified.add(client.id);
						notification = frame;
					}
					client.send(frame);
				},
			};
			// The successor acquires the host synchronously. All waiters on the same
			// failed opening then use its result, even if it has already settled.
			const result = this.reachHostOnRequest(host.id, host, reportingClient, {
				resumeTerminal: options.resumeTerminal,
				...(options.recoverDaemon && { recoverDaemon: true }),
				onFailure: (failure) => {
					error = failure;
				},
			}).then((connected) => ({
				connected,
				agent: this.connectedSshAgent(host.id),
				error,
				notification,
			}));
			retry = { result, notified };
			this.relayRetries.set(previous, retry);
		}
		const { connected, agent, error, notification } = await retry.result;
		if (connected) {
			if (agent !== null && portsRoute !== null) this.acceptSshPorts(host.id, agent, portsRoute);
		} else if (error !== undefined) {
			options.onFailure?.(error);
			if (
				!retry.notified.has(client.id) &&
				this.ctx.clients.get(client.id) === client &&
				!this.ctx.userDisconnectedHosts.has(host.id) &&
				!(error instanceof AgentRefusedHub) &&
				!(error instanceof HubQuittingError) &&
				!(error instanceof Error && error.name === "AbortError")
			) {
				retry.notified.add(client.id);
				if (error instanceof PublishedDaemonInventoryLost) error.notify(client, host.id, true);
				else
					client.send(
						notification ?? {
							type: "ERROR",
							code: sshConnectErrorCode(error),
							hostId: host.id,
							message: error instanceof Error ? error.message : "SSH connection failed",
						},
					);
			}
		}
		return connected;
	}

	/**
	 * Reach an SSH host for someone, and settle true once its agent is ready.
	 *
	 * The way a SPAWN reaches a host it has no connection to, through the
	 * acquisition, so that a SPAWN, a restart or an attach meanwhile waits for
	 * this connection rather than open a second one; less the terminal. A
	 * daemon's terminals are taken up; an agent on stdio starts again those
	 * a lost link left waiting, under their ids, as the reconnect after a
	 * dropped link does. Never rejects: a failure has been said to `client`.
	 */
	private async reachHostOnRequest(
		hostId: string,
		host: Host,
		requester: string | WsClient | undefined,
		{
			onFailure,
			daemonOnly,
			authorizeSshPorts = false,
			resumeTerminal = false,
			recoverDaemon = false,
			migrationClientId,
			notifyJoinedInventoryLoss = false,
			implicitTerminalOpen = false,
		}: ReachHostOptions = {},
	): Promise<boolean> {
		let fence: QuitFence;
		try {
			fence = captureQuitFence(this.ctx);
		} catch {
			return false;
		}
		const client = typeof requester === "object" ? requester : this.promptClientFor(requester);
		// Someone asked: the attempt a lost link had waiting, or under way, gives
		// way to theirs, which may ask what that one could not.
		this.cancelReconnect(hostId);

		const inFlight = this.ctx.acquisitions.get(hostId);
		const pendingStdioReplacement = this.pendingStdioReplacement(hostId) !== undefined;
		if (
			inFlight !== undefined &&
			pendingStdioReplacement &&
			!hostKeepsDaemon(host, this.ctx.configResolver?.sshConfig?.remoteDaemon === true)
		) {
			this.closeAcquisition(hostId);
		} else if (inFlight !== undefined) {
			const joined = Acq.join(inFlight, client.id);
			if (joined !== null) {
				const joinedPortsRoute =
					authorizeSshPorts && this.implicitRelayOpens.has(inFlight)
						? this.sshPorts.routeForAuthorization(host)
						: null;
				try {
					await inFlight.connectPromise;
					return this.ctx.agents.get(hostId)?.connected === true;
				} catch (err) {
					const relayBinding = err instanceof Error ? this.relayRetryBindings.get(err) : undefined;
					if (
						(recoverDaemon || resumeTerminal) &&
						relayBinding !== undefined &&
						inFlight.state === "FAILED" &&
						!inFlight.controller.signal.aborted &&
						!this.ctx.userDisconnectedHosts.has(hostId) &&
						this.relayBindingStillCurrent(host, relayBinding) &&
						(this.relayRetries.has(inFlight) || !this.ctx.acquisitions.has(hostId))
					) {
						return await this.shareRelayRetry(
							inFlight,
							host,
							client,
							{
								resumeTerminal,
								recoverDaemon,
								onFailure,
							},
							joinedPortsRoute,
						);
					}
					const resumeAfterAbsence =
						(recoverDaemon || resumeTerminal) &&
						err instanceof NoRunningDaemon &&
						err.directSilent &&
						inFlight.state === "FAILED" &&
						!inFlight.controller.signal.aborted &&
						!this.ctx.acquisitions.has(hostId) &&
						!this.ctx.userDisconnectedHosts.has(hostId) &&
						sameSshTarget(host, this.ctx.metaDal.getHost(hostId));
					if (!resumeAfterAbsence) {
						onFailure?.(err);
						if (
							notifyJoinedInventoryLoss &&
							err instanceof PublishedDaemonInventoryLost &&
							!inFlight.controller.signal.aborted
						) {
							err.notify(client, hostId, true);
						} else if (
							pendingStdioReplacement &&
							!inFlight.controller.signal.aborted &&
							inFlight.initiatorClientId !== client.id
						) {
							this.notifyStdioReplacementFailure(client, hostId, err);
						}
						return false;
					}
				} finally {
					Acq.release(this.ctx, joined, () => this.holdsHost(hostId));
				}
			}
		}

		const requestedPortsRoute = authorizeSshPorts
			? this.sshPorts.routeForAuthorization(host)
			: null;
		const { acq, lease } = Acq.acquire(this.ctx, hostId, client.id);
		if (implicitTerminalOpen) this.implicitRelayOpens.add(acq);
		if (migrationClientId === client.id && this.ctx.clients.get(client.id) === client) {
			acq.migrationClient = client;
		}
		if (daemonOnly !== undefined) this.daemonOnlyReaches.add(hostId);
		let session: SessionState | undefined;
		let neverConnected = false;
		/** The daemon a daemon-only connection reached, until it is the host's for good (#701). */
		let reached: AgentConnection | undefined;
		/** Yes was stored for this attempt, and goes back if it fails after (#701). */
		let yesStored = false;
		const ownsSession = (candidate: SessionState): boolean =>
			this.ctx.acquisitions.get(hostId) === acq &&
			acq.state === "CONNECTING" &&
			!acq.controller.signal.aborted &&
			this.ctx.sessions.get(hostId) === candidate;
		try {
			session = await this.agentMgr.getOrCreateSession(hostId, true, fence);
			if (!ownsSession(session)) throw new Error("SSH connect aborted");
			neverConnected = session.status === "starting" && session.sshTerminalsKept === undefined;
			// Said at once: the host is being reached, not lost.
			this.broadcaster.updateSessionStatus(hostId, session.id, "starting");
			const agent = await this._connectSshAgent(
				hostId,
				host,
				client,
				session.id,
				acq.controller.signal,
				acq.id,
				undefined,
				daemonOnly !== undefined
					? "daemon-only"
					: resumeTerminal
						? "resume-terminal"
						: recoverDaemon
							? "connect"
							: implicitTerminalOpen
								? "held-terminal-open"
								: "default",
			);
			reached = agent;
			if (!ownsSession(session)) {
				throw new Error("SSH connect aborted");
			}
			if (agent instanceof SshAgent) agent.assertStagedRelayCurrent?.();
			if (
				session.sshTerminalsKept === true &&
				!sameSshTarget(host, this.ctx.metaDal.getHost(hostId))
			) {
				const message = "The host changed while connecting. Connect again.";
				client.send({ type: "ERROR", code: ErrorCode.HOST_CHANGED, hostId, message });
				throw new Error(message);
			}
			if (daemonOnly !== undefined) {
				const listed = await this.keepTheDaemonReached(
					hostId,
					host,
					agent,
					acq,
					session.id,
					client,
				);
				yesStored = true;
				daemonOnly.onHostStored?.();
				this.broadcaster.updateSessionStatus(hostId, session.id, "active");
				this.ctx.commits.adoptAgent(fence, hostId, agent);
				this.lifecycle.takeUpListed(hostId, agent, listed);
				reached = undefined;
				yesStored = false;
				Acq.commit(this.ctx, acq, session);
				if (agent instanceof SshAgent) this.acceptSshPorts(hostId, agent);
				clearContext(this.ctx, acq.id);
				return true;
			}
			this.ctx.commits.adoptAgent(fence, hostId, agent);
			const adopted = await this.lifecycle.adoptWhatTheDaemonHolds(
				hostId,
				agent,
				acq.controller.signal,
			);
			// A cancellation owns its outcome. A link lost during the inventory
			// still needs to settle this acquisition and release its waiters.
			if (acq.state !== "CONNECTING") return false;
			if (this.ctx.agents.get(hostId) !== agent || !agent.connected) {
				const error = new PublishedDaemonInventoryLost();
				error.notify(client, hostId, typeof requester !== "object");
				throw error;
			}
			if (!adopted) this.lifecycle.reAttachChannels(hostId, session.id, agent);
			Acq.commit(this.ctx, acq, session);
			if (agent instanceof SshAgent) this.acceptSshPorts(hostId, agent, requestedPortsRoute);
			clearContext(this.ctx, acq.id);
			return true;
		} catch (err) {
			diagnose(this.ctx, "warn", "session-manager: connecting a host on request failed", {
				hostId,
				message: err instanceof Error ? err.message : String(err),
			});
			// Nothing stays connected for an attempt that failed after reaching its agent.
			if (reached !== undefined) {
				this.releaseAgent(hostId, reached);
				void reached.close();
			}
			// Failed after Yes was stored: the setting goes back to what it was.
			if (yesStored) {
				try {
					this.ctx.metaDal.updateHost(hostId, { sshRemoteDaemon: host.sshRemoteDaemon ?? null });
					daemonOnly?.onHostStored?.();
				} catch (cause) {
					diagnose(this.ctx, "error", "daemon-only connect: setting not put back", {
						hostId,
						cause: String(cause),
					});
				}
			}
			if (this.ctx.acquisitions.get(hostId) === acq) {
				try {
					if (session !== undefined && ownsSession(session)) {
						this.settleFailedConnect(hostId, session, neverConnected);
					}
				} catch (cause) {
					diagnose(this.ctx, "error", "Could not save the session after a failed connection", {
						hostId,
						cause: String(cause),
					});
				} finally {
					this.failConnectingAcq(acq, err, lease, () => this.holdsHost(hostId));
				}
			}
			onFailure?.(err);
			return false;
		} finally {
			if (daemonOnly !== undefined) this.daemonOnlyReaches.delete(hostId);
			if (!lease.released) Acq.release(this.ctx, lease, () => this.holdsHost(hostId));
		}
	}

	/**
	 * The daemon a daemon-only connection reached (#701), made the host's:
	 * its AUTH and its list first, then, if the attempt is still the host's
	 * and the host still the one it set out for, Yes stored. Until then the
	 * agent is nobody's: not in `ctx.agents`, not announced, so another
	 * Connect meets the acquisition and a terminal open waits for it. Each
	 * failure closes the connection, stores nothing, and says why to `client`.
	 */
	private async keepTheDaemonReached(
		hostId: string,
		host: Host,
		agent: AgentConnection,
		acq: SessionAcquisition,
		sessionId: string,
		client: WsClient,
	): Promise<{ readonly states: AgentChannelStateMessage[]; readonly askedAt: number }> {
		const fail = (code: string, message: string): never => {
			void agent.close();
			client.send({ type: "ERROR", code, message, hostId } satisfies ErrorMessage);
			throw new Error(message);
		};
		const stillThisAttempt = (): boolean =>
			this.ctx.acquisitions.get(hostId) === acq &&
			acq.state === "CONNECTING" &&
			!acq.controller.signal.aborted &&
			this.ctx.sessions.get(hostId)?.id === sessionId;
		let listed: { readonly states: AgentChannelStateMessage[]; readonly askedAt: number };
		try {
			listed = await this.lifecycle.listDaemonChannels(agent);
		} catch (err) {
			// Disconnected or quitting meanwhile: ended as any attempt aborted is,
			// with nothing to say.
			if (!stillThisAttempt()) {
				void agent.close();
				throw new Error("SSH connect aborted");
			}
			if (err instanceof AgentRefusedHub) return fail(ErrorCode.AGENT_REFUSED_HUB, err.message);
			return fail(
				ErrorCode.DAEMON_UNREACHABLE,
				"The agent on this host did not say which terminals it holds.",
			);
		}
		// One synchronous stretch from here to the write: nothing can change
		// in between.
		if (!stillThisAttempt() || !agent.connected) {
			void agent.close();
			throw new Error("SSH connect aborted");
		}
		// What the list left out is not held there: those recordings end now,
		// before the reads and writes below, which can throw on meta.db (#80).
		// Whether this connection is kept, and its list taken up, is still
		// theirs to decide.
		this.lifecycle.endRecordingsOfUnlisted(hostId, listed.states, listed.askedAt);
		const now = this.ctx.metaDal.getHost(hostId);
		if (now === undefined || !sameDestination(host, now)) {
			return fail(ErrorCode.HOST_CHANGED, "The host changed while connecting. Try again.");
		}
		let stored: Host | undefined;
		try {
			stored = this.ctx.metaDal.updateHost(hostId, { sshRemoteDaemon: true });
		} catch (cause) {
			diagnose(this.ctx, "error", "daemon-only connect: setting write failed", {
				hostId,
				cause: String(cause),
			});
		}
		if (stored === undefined) {
			return fail("INTERNAL_ERROR", "The agent was reached, but the setting could not be saved.");
		}
		// A socket that answered through its own channel proves the server
		// forwards it now. One reached through the relay proves nothing of the
		// sort (#755): a refusal this reach proved is kept, under the host as it
		// is now stored, since the Yes just written is part of its route.
		if (agent instanceof SshAgent && agent.reachedThrough === "relay") {
			if (agent.socketForwardingRefused) {
				rememberSocketForwardingRefused(this.ctx.socketForwardingRefusals, stored);
			}
		} else {
			this.askServerAgain(hostId);
		}
		return listed;
	}

	/**
	 * Put a host's session back as it was before a connection asked for
	 * failed: gone, if it never connected; waiting, `disconnected`, if its
	 * terminals are still out there.
	 */
	private settleFailedConnect(
		hostId: string,
		session: SessionState | undefined,
		neverConnected: boolean,
	): void {
		if (session === undefined || this.ctx.sessions.get(hostId) !== session) return;
		if (neverConnected) {
			this.broadcaster.updateSessionStatus(hostId, session.id, "closed");
			this.ctx.sessions.delete(hostId);
			return;
		}
		this.broadcaster.updateSessionStatus(hostId, session.id, "disconnected");
	}

	/**
	 * Waits for the adoption of a daemon's list under way on `hostId`, if any.
	 * Returns the refusal when the daemon refused this hub in it.
	 */
	private async adoptionRefusal(
		hostId: string,
	): Promise<AgentRefusedHub | SshDaemonInventoryError | undefined> {
		const adoption = this.lifecycle.adoptionSettled(hostId);
		if (adoption === undefined) return undefined;
		try {
			await adoption;
		} catch (err) {
			if (err instanceof AgentRefusedHub || err instanceof SshDaemonInventoryError) return err;
			throw err;
		}
		return undefined;
	}

	private async reconnectForAttach(hostId: string): Promise<boolean> {
		if (this.hostIsBeingStopped(hostId)) return false;
		// Its user disconnected it: a pane attaching is a window opening, not
		// someone asking for the host, and is answered from what the hub
		// remembers (#648). The pane's own Reconnect connects it first.
		if (this.ctx.userDisconnectedHosts.has(hostId)) return false;
		// Only where something may still be holding the terminal. On stdio the
		// agent died with its connection, so dialling out would reach a machine
		// nobody asked for — and ask for a password — to find nothing.
		const preferDaemon = hostKeepsDaemon(
			this.ctx.metaDal.getHost(hostId),
			this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
		);
		const keepsDaemon = this.ctx.sessions.get(hostId)?.sshTerminalsKept ?? preferDaemon;
		if (!keepsDaemon) return false;

		const inFlight = this.reconnectForAttachInFlight.get(hostId);
		if (inFlight !== undefined) return inFlight;
		// Where the preference says to leave no daemon, a pane can still reach a
		// held terminal once a pending automatic recovery has finished.
		if (!preferDaemon && hostReconnecting(this.ctx, hostId) !== null) return false;
		// Several panes attach in the same breath; the first one through may have
		// finished connecting while this one was deciding.
		if (this.ctx.agents.get(hostId)?.connected === true) return true;
		const reconnect = this.lifecycle.onReconnectAgent;
		if (reconnect === undefined) return false;

		const attempt = reconnect(hostId)
			.catch((err: unknown) => {
				console.error(
					`[lasterm-ssh] reconnecting ${hostId} for an attach failed: ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
				return false;
			})
			.finally(() => {
				if (this.reconnectForAttachInFlight.get(hostId) === attempt) {
					this.reconnectForAttachInFlight.delete(hostId);
				}
			});
		this.reconnectForAttachInFlight.set(hostId, attempt);
		return attempt;
	}

	/**
	 * A jump that worked and had nothing pinned is pinned now: it was trusted on
	 * the strength of known_hosts, and that answer is recorded here so a later
	 * change of key is this hub's business too.
	 *
	 * Only a connection someone is making does this. A reconnect goes through
	 * what is already trusted, and records nothing new.
	 */
	private pinJumpKey(
		jump: ResolvedJump | undefined,
		agent: SshAgent,
		expectedRoute: string | null,
	): void {
		if (jump === undefined || agent.lastJumpFingerprint === null) return;
		if (!pinJumpKey(this.ctx.metaDal, jump, agent.lastJumpFingerprint, expectedRoute))
			console.error(`[lasterm-ssh] skipped jump pin for host ${jump.pinTo.hostId}`);
	}

	/**
	 * Asks about a remote agent binary nobody here has approved, and gives back
	 * its hash once it is trusted, recorded as the answer says. The connection
	 * that found the binary is already closed — the deploy handed it back instead
	 * of asking from inside it — so the question is asked with nothing of ours
	 * open on that machine, for as long as it takes to answer (#444).
	 *
	 * Throws when the binary is refused, said to the client as such, and when the
	 * connection was given up while the question was open.
	 */
	private async _askAboutAgentBinary(
		found: AgentBinaryDecisionNeeded,
		hostId: string,
		client: WsClient,
		sessionId: string,
		signal?: AbortSignal,
		ownerAcqId?: string,
		migrationClient?: WsClient,
	): Promise<string> {
		const action = await this.sshMgr.buildBinaryVerifyPrompt(
			migrationClient ?? client,
			ownerAcqId,
			migrationClient ? signal : undefined,
		)(
			found.hostId,
			found.hostname,
			found.remotePath,
			found.remoteSha256,
			found.os,
			found.arch,
			found.mismatch,
			found.pinnedSha256,
			found.previousSha256,
		);
		// Cancelled, as a Disconnect does: the question was withdrawn, and
		// whoever started this answers it (#1034).
		if (
			action === "reject" &&
			(signal?.aborted || (migrationClient && !this.ctx.clients.has(migrationClient.id)))
		) {
			throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
		}
		if (action === "reject") {
			const message = `Remote agent binary at ${found.remotePath} (sha256: ${found.remoteSha256}) was refused.`;
			client.send({
				type: "ERROR",
				code: "AGENT_BINARY_REJECTED",
				message,
				hostId,
			} satisfies ErrorMessage);
			throw new DeployError("AGENT_BINARY_REJECTED", message);
		}
		if (action === "trust_permanent") {
			this.ctx.metaDal.updateHostAgentSha256(hostId, found.remoteSha256);
		} else {
			this.ctx.trustedAgentSha256.set(hostId, found.remoteSha256);
		}
		// The answer was about the binary that was shown. The attempt that
		// resumes compares what it finds against that hash, and asks again
		// if the remote binary changed while the question was open.
		if (
			this.hostIsBeingStopped(hostId) ||
			signal?.aborted ||
			this.ctx.sessions.get(hostId)?.id !== sessionId
		) {
			throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
		}
		return found.remoteSha256;
	}

	private async _connectSshAgent(
		hostId: string,
		host: import("@lasterm/shared").Host,
		client: WsClient,
		sessionId: string,
		signal?: AbortSignal,
		ownerAcqId?: string,
		approvedAgentSha?: string,
		/**
		 * Reach a daemon already running and nothing else (#701): no deploy,
		 * no launch, no stdio, and the host is not announced active here: the
		 * caller does it once the daemon is the host's.
		 */
		mode:
			| "default"
			| "daemon-only"
			| "resume-terminal"
			| "connect"
			| "new-terminal"
			| "held-terminal-open" = "default",
	): Promise<import("./agent-connection.js").AgentConnection> {
		const daemonOnly = mode === "daemon-only";
		const promptAuth = this.sshMgr.buildPromptAuth(client, signal, ownerAcqId);

		const hostKey = targetRoute(host, (id) => sshAddress(this.ctx.metaDal.getHost(id)));
		const storedFingerprint = this.ctx.metaDal.getHostFingerprint(hostId, hostKey);
		const sshHostname = host.sshHost?.includes("@")
			? (host.sshHost.split("@")[1] ?? host.sshHost)
			: (host.sshHost ?? host.label);
		const sshPort = host.sshPort ?? 22;
		const sessionTrustedFp =
			hostKey === null
				? undefined
				: trustedOnceFor(this.ctx.trustedOnceFingerprints, hostId, hostKey);

		const hostChanged = (error = new SshTargetChangedError()): never => {
			client.send({
				type: "ERROR",
				code: ErrorCode.HOST_CHANGED,
				message: error.message,
				hostId,
			} satisfies ErrorMessage);
			throw error;
		};
		const reportUnconfirmedLaunch = (agent: SshAgent, error: unknown): boolean => {
			if (
				!explicitlyConnecting ||
				signal?.aborted ||
				!(selection.migrationState === "pending" || agent.migratingRemoteDaemon) ||
				error instanceof AgentRefusedHub ||
				error instanceof HubQuittingError ||
				error instanceof SshTargetChangedError ||
				(error instanceof Error && error.name === "AbortError") ||
				sshConnectErrorCode(error) === ErrorCode.AUTH_CANCELLED
			) {
				return false;
			}
			const pending = this.ctx.metaDal.sessions.sshDaemonEndpoint(hostId);
			if (pending?.migrationState !== "pending" || pending.route !== selection.route) return false;
			client.send({
				type: "ERROR",
				code: "SSH_CONNECT_FAILED",
				hostId,
				message:
					"The requested Lasterm agent launch is still unconfirmed. Reconnect will check the same agent.",
			} satisfies ErrorMessage);
			return true;
		};
		const finish = async (agent: SshAgent): Promise<SshAgent> => {
			let staged = false;
			try {
				const finishing = this.agentMgr.finishSshConnection(
					host,
					sessionId,
					agent,
					!daemonOnly,
					undefined,
					signal,
				);
				if (finishing !== undefined) {
					staged = true;
					await finishing;
				}
			} catch (error) {
				if (error instanceof SshTargetChangedError) hostChanged(error);
				if (staged && !signal?.aborted && !reportUnconfirmedLaunch(agent, error)) {
					this.notifyStdioReplacementFailure(client, hostId, error);
				}
				throw error;
			}
			return agent;
		};
		const deployOpts = this._buildDeployOpts(hostId, host, approvedAgentSha);

		// The route this host is reached by, when it is reached through another.
		const route = resolveJump(
			host,
			this.ctx.metaDal,
			this.ctx.configResolver?.sshConfig?.trustKnownHosts === true,
		);
		if (route.kind === "refused") {
			this.ctx.logDetail?.recorder.refused(hostId, "jump_host");
			client.send({
				type: "ERROR",
				code: "SSH_JUMP_UNUSABLE",
				message: route.message,
				hostId,
			} satisfies ErrorMessage);
			throw new Error(route.message);
		}
		const resolvedJump = route.kind === "jump" ? route.jump : undefined;

		console.error(`[lasterm-ssh] creating SshAgent for host ${host.id}`);
		if (this.hostIsBeingStopped(hostId)) throw new Error("This host's agent is being stopped.");
		const session = this.ctx.sessions.get(hostId);
		const keepsDaemon = hostKeepsDaemon(
			host,
			this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
		);
		const explicitlyConnecting = mode === "connect" || mode === "resume-terminal";
		const {
			selection,
			peer: expectedDaemonPeer,
			reachOnly,
			changed,
			resumeHeld,
		} = selectSshDaemon(
			this.ctx,
			host,
			session?.id === sessionId ? session : undefined,
			keepsDaemon,
			daemonOnly ? "daemon-only" : explicitlyConnecting ? "host-action" : "ordinary",
		);
		if (changed && selection.isolated) hostChanged();
		selection.resumeMigration =
			selection.migrationState === "pending" && explicitlyConnecting && keepsDaemon;
		if (resumeHeld && storedFingerprint) selection.expectedFingerprint = storedFingerprint;
		if (daemonOnly && selection.recovering) {
			const message =
				selection.migrationState === "pending"
					? "Use Reconnect with the remote agent enabled to check its reserved socket."
					: "Reconnect this host to finish recovering its agent.";
			client.send({ type: "ERROR", code: ErrorCode.HOST_BUSY, hostId, message });
			throw new Error(message);
		}
		const reachExistingDaemon = daemonOnly || reachOnly;
		const askAboutRelayBinary = resumeHeld && explicitlyConnecting;
		const relayBinding =
			route.kind === "direct" && resumeHeld && !daemonOnly && !changed
				? this.recordedRelayBinding(host)
				: undefined;
		if (explicitlyConnecting && relayBinding !== undefined) {
			selection.assertRelayCurrent = (peer, socket) => {
				signal?.throwIfAborted();
				const acquisition = this.ctx.acquisitions.get(hostId);
				if (
					acquisition === undefined ||
					acquisition.id !== ownerAcqId ||
					acquisition.state !== "CONNECTING" ||
					acquisition.controller.signal.aborted ||
					this.hostIsBeingStopped(hostId) ||
					peer.username !== relayBinding.username ||
					peer.fingerprint !== relayBinding.fingerprint ||
					socket !== selection.paths?.socket ||
					!this.relayBindingStillCurrent(host, relayBinding)
				)
					throw new SshTargetChangedError();
			};
		}
		const migrationClient = this.ctx.acquisitions.get(hostId)?.migrationClient;
		const migrate =
			migrationClient !== undefined &&
			explicitlyConnecting &&
			resumeHeld &&
			route.kind === "direct" &&
			keepsDaemon &&
			this.ctx.metaDal.sessions.sshDaemonEndpoint(hostId) === undefined;
		const recover =
			reachExistingDaemon &&
			selection.migrationState !== "pending" &&
			!daemonOnly &&
			explicitlyConnecting &&
			!changed &&
			expectedDaemonPeer !== undefined &&
			selection.paths !== undefined &&
			route.kind === "direct" &&
			keepsDaemon;
		if (migrate && migrationClient !== undefined) {
			selection.confirmMigration = (destination, promptSignal) =>
				this.sshMgr.confirmDaemonMigration(migrationClient, hostId, destination, promptSignal);
		}
		if (recover || migrate) {
			selection.beginRecovery = (paths, peer, launchDeadline, binarySha256) => {
				signal?.throwIfAborted();
				const currentHost = this.ctx.metaDal.getHost(hostId);
				if (
					expectedDaemonPeer !== undefined &&
					(peer.fingerprint !== expectedDaemonPeer.fingerprint ||
						peer.username !== expectedDaemonPeer.username)
				) {
					hostChanged();
				}
				if (
					this.ctx.sessions.get(hostId)?.id !== sessionId ||
					this.ctx.acquisitions.get(hostId)?.id !== ownerAcqId ||
					currentHost === undefined ||
					!sameSshTarget(host, currentHost) ||
					!hostKeepsDaemon(currentHost, this.ctx.configResolver?.sshConfig?.remoteDaemon === true)
				)
					hostChanged();
				if (
					migrate &&
					(migrationClient === undefined ||
						this.ctx.clients.get(migrationClient.id) !== migrationClient ||
						!hasLiveHostTerminals(this.ctx, hostId) ||
						this.ctx.metaDal.sessions.sshDaemonEndpoint(hostId) !== undefined ||
						sshDaemonRoute(this.ctx.metaDal, host) !== selection.route)
				)
					hostChanged();
				this.ctx.metaDal.sessions.saveSshDaemonEndpoint(hostId, {
					sessionId,
					route: sshDaemonRoute(this.ctx.metaDal, host),
					...peer,
					channel: buildChannel(),
					dir: paths.dir,
					recovering: 1,
					launchDeadline,
					binarySha256,
					migrationState: migrate ? "pending" : (selection.migrationState ?? null),
				});
			};
		}
		const sshAgent = new SshAgent(
			host,
			promptAuth,
			deployOpts,
			agentLaunchConfig(this.ctx),
			hostKeepsDaemon(host, this.ctx.configResolver?.sshConfig?.remoteDaemon === true),
			reachExistingDaemon,
			expectedDaemonPeer,
			askAboutRelayBinary,
			selection,
		);
		sshAgent.detail = this.ctx.logDetail?.recorder.connection(host.id) ?? null;

		console.error(`[lasterm-ssh] starting SSH connection to ${host.sshHost ?? host.label}`);
		try {
			console.error("[lasterm-ssh] deploying agent...");
			await sshAgent.start(storedFingerprint, sessionTrustedFp, signal, resolvedJump);
			this.pinJumpKey(resolvedJump, sshAgent, hostKey);
			console.error("[lasterm-ssh] agent deployed, exec starting");
			console.error("[lasterm-ssh] SSH connection established");
		} catch (err) {
			console.error(`[lasterm-ssh] SSH error: ${err instanceof Error ? err.message : String(err)}`);

			// A remote binary nobody here has approved: asked about, then dialled
			// again with the hash that was approved (#444).
			if (err instanceof AgentBinaryDecisionNeeded) {
				const approvedSha = await this._askAboutAgentBinary(
					err,
					hostId,
					client,
					sessionId,
					signal,
					ownerAcqId,
					migrate ? migrationClient : undefined,
				);
				return await this._connectSshAgent(
					hostId,
					host,
					client,
					sessionId,
					signal,
					ownerAcqId,
					approvedSha,
					mode,
				);
			}

			// Handle deploy errors (user rejection, binary not available)
			if (err instanceof DeployError) {
				client.send({
					type: "ERROR",
					code: err.code,
					message: err.message,
					hostId,
				} satisfies ErrorMessage);
				throw err;
			}

			// If the connect was aborted (session closed/shutdown), propagate without
			// sending an error to the client — the session is intentionally gone.
			if (signal?.aborted) {
				throw err instanceof Error ? err : new Error("SSH connect aborted");
			}
			if (
				(mode === "held-terminal-open" || mode === "new-terminal") &&
				relayBinding !== undefined &&
				err instanceof DaemonUnreachable &&
				err.cause instanceof InstalledRelayMismatch
			) {
				this.relayRetryBindings.set(err, relayBinding);
				if (mode === "held-terminal-open") throw err;
			}

			if (
				mode === "new-terminal" &&
				selection.isolated &&
				!selection.recovering &&
				route.kind === "direct" &&
				err instanceof NoRunningDaemon &&
				err.directSilent &&
				err.paths.socket === selection.paths?.socket &&
				!hasLiveHostTerminals(this.ctx, hostId)
			) {
				const dal = this.ctx.metaDal;
				const endpoint = dal.sessions.sshDaemonEndpoint(hostId);
				const peer = sshAgent.authenticatedPeer;
				const acquisition = this.ctx.acquisitions.get(hostId);
				const currentHost = dal.getHost(hostId);
				if (
					endpoint?.recovering === 2 &&
					endpoint.migrationState !== "completed" &&
					endpoint.dir === err.paths.dir &&
					endpoint.channel === selection.channel &&
					endpoint.route === selection.route &&
					endpoint.fingerprint === peer?.fingerprint &&
					endpoint.username === peer?.username &&
					acquisition?.id === ownerAcqId &&
					acquisition?.state === "CONNECTING" &&
					this.ctx.sessions.get(hostId)?.id === sessionId &&
					currentHost !== undefined &&
					sameSshTarget(host, currentHost) &&
					!this.hostIsBeingStopped(hostId)
				) {
					// The unused recovery daemon has expired. Use the normal endpoint once.
					dal.sessions.forgetSshDaemonEndpoint(hostId);
					return await this._connectSshAgent(
						hostId,
						currentHost,
						client,
						sessionId,
						signal,
						ownerAcqId,
						approvedAgentSha,
					);
				}
			}

			const kv = sshAgent.lastKeyVerification;
			if (kv.revoked) {
				client.send({
					type: "ERROR",
					code: "SSH_HOST_KEY_REVOKED",
					message: `This host's key is marked @revoked in ${kv.revoked.file}:${kv.revoked.line}. Refusing to connect.`,
					hostId,
				} satisfies ErrorMessage);
				throw err;
			}
			if (kv.tofu || kv.mismatch) {
				// What this machine's own SSH already says about the key, which is
				// the difference between a host nobody has ever seen and one the
				// person has been reaching from a shell for months.
				// Under whichever name it was reached: OpenSSH records the name that
				// was typed, so a host added from ~/.ssh/config can be in there
				// under its alias rather than the address it resolves to.
				const knownHostsSources = readUserKnownHosts();
				const namesToLookUp = [sshHostname, host.sshConfigHost].filter(
					(name): name is string => typeof name === "string" && name.length > 0,
				);
				const verdict = judgeAgainstKnownHosts(
					kv.capturedFingerprint,
					namesToLookUp.flatMap((name) => findKnownHostKeys(name, sshPort, knownHostsSources)),
				);

				// Trusted there, and the person has said once that this is reason
				// enough: pinned here without asking again. Only ever for a first
				// connection, one where this attempt found no pin: a key that changed
				// under a pin it read is always asked about.
				if (
					kv.tofu &&
					verdict.kind === "trusted" &&
					this.ctx.configResolver?.sshConfig.trustKnownHosts === true
				) {
					if (!this.ctx.metaDal.updateHostFingerprint(hostId, kv.capturedFingerprint, hostKey))
						hostChanged();
					return await this._connectSshAgent(
						hostId,
						host,
						client,
						sessionId,
						signal,
						ownerAcqId,
						undefined,
						mode,
					);
				}

				const action = await this.sshMgr.promptHostKeyVerify(
					client,
					hostId,
					host.sshHost ?? host.label,
					kv.mismatch ? (storedFingerprint ?? "") : "",
					kv.capturedFingerprint,
					kv.tofu,
					ownerAcqId,
					verdict.kind === "trusted" || verdict.kind === "other-key"
						? { verdict: verdict.kind, file: verdict.file, line: verdict.line }
						: undefined,
				);
				// Cancelled, as a Disconnect does: the question was withdrawn, and
				// whoever started this answers it (#1034).
				if (action === "reject" && signal?.aborted) {
					throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
				}
				if (action === "reject") {
					client.send({
						type: "ERROR",
						code: "SSH_HOST_KEY_REJECTED",
						message: "SSH host key rejected by user",
					} satisfies ErrorMessage);
					throw new HostKeyRejectedError();
				}
				const retryFp = kv.capturedFingerprint;
				// Abort guard: if the session was closed (aborted) or replaced while
				// the user was responding to the verify prompt, discard the trust decision.
				// Without this guard, a response arriving after closeSession() would
				// persist a fingerprint for a session that is no longer current.
				if (
					this.hostIsBeingStopped(hostId) ||
					signal?.aborted ||
					this.ctx.sessions.get(hostId)?.id !== sessionId
				) {
					throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
				}
				if (resumeHeld && !sameSshTarget(host, this.ctx.metaDal.getHost(hostId))) hostChanged();
				if (action === "trust_permanent") {
					if (!this.ctx.metaDal.updateHostFingerprint(hostId, retryFp, hostKey)) hostChanged();
				} else if (hostKey !== null) {
					trustOnce(this.ctx.trustedOnceFingerprints, hostId, hostKey, retryFp);
				}
				// The same agent as the first attempt, daemon included: built without
				// it, a host reached for the first time — which is when a key is
				// confirmed — ran on stdio whatever its setting said.
				const dialWithAnsweredKey = async (
					retryDeployOpts: SshAgentDeployOptions,
				): Promise<SshAgent> => {
					const agent = new SshAgent(
						host,
						promptAuth,
						retryDeployOpts,
						agentLaunchConfig(this.ctx),
						hostKeepsDaemon(host, this.ctx.configResolver?.sshConfig?.remoteDaemon === true),
						reachExistingDaemon,
						expectedDaemonPeer,
						askAboutRelayBinary,
						selection,
					);
					agent.detail = this.ctx.logDetail?.recorder.connection(host.id) ?? null;
					console.error(`[lasterm-ssh] creating SshAgent for host ${host.id} (retry)`);
					console.error(
						`[lasterm-ssh] starting SSH connection to ${host.sshHost ?? host.label} (retry)`,
					);
					try {
						console.error("[lasterm-ssh] deploying agent...");
						// Through the same jump: the key just confirmed was seen through
						// it, and a host behind a bastion is reached no other way.
						await agent.start(
							action === "trust_permanent" ? retryFp : null,
							action === "trust_once" ? retryFp : undefined,
							signal,
							resolvedJump,
						);
						this.pinJumpKey(resolvedJump, agent, hostKey);
						console.error("[lasterm-ssh] agent deployed, exec starting");
						console.error("[lasterm-ssh] SSH connection established");
						return agent;
					} catch (retryErr) {
						console.error(
							`[lasterm-ssh] SSH error: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
						);
						// Aborted during retry — don't send an error to the client.
						if (signal?.aborted) {
							throw retryErr instanceof Error ? retryErr : new Error("SSH connect aborted");
						}
						// The key is asked about on the first dial, so this one is the
						// first to see the host's agent binary: it is asked about as a
						// first dial asks, and the next dial carries the key just
						// answered and the hash approved, with no key question (#1231).
						if (retryErr instanceof AgentBinaryDecisionNeeded) {
							const approvedSha = await this._askAboutAgentBinary(
								retryErr,
								hostId,
								client,
								sessionId,
								signal,
								ownerAcqId,
								migrate ? migrationClient : undefined,
							);
							return await dialWithAnsweredKey(this._buildDeployOpts(hostId, host, approvedSha));
						}
						if (retryErr instanceof DeployError) {
							client.send({
								type: "ERROR",
								code: retryErr.code,
								message: retryErr.message,
								hostId,
							} satisfies ErrorMessage);
						} else if (!reportUnconfirmedLaunch(agent, retryErr)) {
							client.send({
								type: "ERROR",
								code: sshConnectErrorCode(retryErr),
								message: retryErr instanceof Error ? retryErr.message : "SSH connection failed",
							} satisfies ErrorMessage);
						}
						throw retryErr instanceof Error ? retryErr : new Error("SSH connection failed");
					}
				};
				const retryAgent = await dialWithAnsweredKey(deployOpts);
				// Session-currency guard: verify the session is still the one we started.
				// An abort racing the final wiring could revive a closed session without this.
				if (
					this.hostIsBeingStopped(hostId) ||
					signal?.aborted ||
					this.ctx.sessions.get(hostId)?.id !== sessionId
				) {
					retryAgent.close();
					throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
				}
				// B4: do NOT set ctx.agents here — caller sets it, inside its commit guard.
				return finish(retryAgent);
			}
			// A prompt cancelled is no failure: it is said as what it is, and a
			// pane shows no reason for it (#812).
			if (reportUnconfirmedLaunch(sshAgent, err)) throw err;
			client.send({
				type: "ERROR",
				code: sshConnectErrorCode(err),
				message: err instanceof Error ? err.message : "SSH connection failed",
			} satisfies ErrorMessage);
			throw err instanceof Error ? err : new Error("SSH connection failed");
		}

		// Session-currency guard: verify the session is still the one we started.
		// An abort racing the final wiring (between start() returning and this line)
		// cannot revive a closed session because we check here before wiring.
		if (
			this.hostIsBeingStopped(hostId) ||
			signal?.aborted ||
			this.ctx.sessions.get(hostId)?.id !== sessionId
		) {
			sshAgent.close();
			throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
		}

		// First connection succeeded without TOFU/mismatch prompt
		// B4: do NOT set ctx.agents here — caller sets it, inside its commit guard.
		return finish(sshAgent);
	}

	// ─── Internal: elevation config ───────────────────────────────────────────

	private _resolveElevationConfig(
		hostCustomCommand: string | null | undefined,
		method: ElevationMethod,
	):
		| { method: ElevationMethod; customCommand: string | undefined }
		| { validationError: ErrorMessage } {
		const customCommand =
			method === "custom" && this.ctx.configResolver
				? this.ctx.configResolver.resolveCustomCommand(hostCustomCommand)
				: undefined;

		if (customCommand !== undefined) {
			try {
				validateCustomCommand(customCommand);
			} catch (err) {
				const e = err as { code: string; message: string };
				return {
					validationError: {
						type: "ERROR",
						code: "INVALID_CUSTOM_COMMAND",
						message: e.message,
					},
				};
			}
		}

		return { method, customCommand };
	}
}

async function closeAgentWithTimeout(agent: import("./agent-connection.js").AgentConnection) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			agent.close(),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, AGENT_CLOSE_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Whether `now` is still the host `then` set out for (#701): the fields that
 * say where it is and what keeps an agent there. A label or a colour may
 * change meanwhile.
 */
function sameDestination(then: Host, now: Host): boolean {
	return (
		sameSshTarget(then, now) && then.os === now.os && then.sshRemoteDaemon === now.sshRemoteDaemon
	);
}
