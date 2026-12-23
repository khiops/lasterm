/**
 * AgentConnectionManager — agent wiring, startup, daemon attach, warm restart.
 * Handles the low-level lifecycle of AgentConnection instances:
 *   - _wireAgentEvents: event dispatch from agent → session/channel handlers
 *   - daemon connect/reconnect
 *   - warm restart for local agents
 *   - session/host bootstrap (ensureLocalHost, startup, _getOrCreateSession)
 */

import type {
	AgentBellMessage,
	AgentLogMessage,
	AgentNotificationMessage,
	AgentProcessTitleMessage,
	AgentSnapshotResMessage,
	AgentTitleChangeMessage,
	ChannelExitMessage,
	CwdChangeMessage,
	ErrorMessage,
	HelloMessage,
	Host,
	InputDroppedMessage,
	LogConfig,
	OutputMessage,
	ProtocolMessage,
	SessionStatus,
} from "@lasterm/shared";
import { DEFAULT_CHANNEL_NAME, ErrorCode, generateId, getSocketPath } from "@lasterm/shared";
import { HUB_VERSION } from "../build-version.js";
import { programs } from "../logging/detail-values.js";
import { sameSshTarget } from "../ssh-route.js";
import type { AgentConnection } from "./agent-connection.js";
import { connectOrLaunch } from "./agent-launcher.js";
import type { ChannelLifecycleManager } from "./channel-lifecycle-manager.js";
import { failureCategory } from "./connection-failure.js";
import { daemonAuthFrame } from "./daemon-auth.js";
import { diagnose } from "./diagnose.js";
import { LastermAgent } from "./lasterm-agent.js";
import { assertQuitFence, captureQuitFence, type QuitFence } from "./quit-fence.js";
import { hostKeepsDaemon } from "./remote-daemon.js";
import {
	agentLaunchConfig,
	hasLiveHostTerminals,
	type SessionState,
	type SharedSessionContext,
} from "./session-context.js";
import { seedShellProfiles } from "./shell-profile-seed.js";
import { SshAgent } from "./ssh-agent.js";
import type { SshConnectionManager } from "./ssh-connection-manager.js";
import { sshDaemonRoute } from "./ssh-daemon-selection.js";
import type { StateBroadcaster } from "./state-broadcaster.js";

export class SshTargetChangedError extends Error {
	constructor() {
		super("The host changed while connecting. Connect again.");
	}
}

export class AgentVersionMismatchError extends Error {
	readonly code = "AGENT_VERSION_MISMATCH" as const;

	constructor(agentVersion: string, hubVersion: string) {
		super(
			`Agent version mismatch after deploy: agent=${agentVersion} hub=${hubVersion}. Re-fetch or install the matching Lasterm agent binary, then reconnect.`,
		);
		this.name = "AgentVersionMismatchError";
	}
}

export class AgentConnectionManager {
	/** Lazy ref to SshConnectionManager — set after construction to break circular dep */
	sshMgr!: SshConnectionManager;

	private readonly daemonAttachPromises = new Map<string, Promise<LastermAgent>>();

	constructor(
		private readonly ctx: SharedSessionContext,
		private readonly broadcaster: StateBroadcaster,
		private readonly lifecycle: ChannelLifecycleManager,
	) {}

	// ─── Host / session helpers ───────────────────────────────────────────────

	/**
	 * The local host, found by its type: its label is the user's to change, and
	 * going by it created a second local host after a rename (#658). A profile
	 * that already holds several uses the oldest, the one renamed, and nothing
	 * here deletes the others.
	 */
	async ensureLocalHost(): Promise<string> {
		const [oldest] = this.ctx.metaDal.listLocalHosts();
		if (oldest) return oldest.id;
		// Labels are unique, and with the local host gone a remote one may
		// have taken "local".
		let label = "local";
		for (let n = 2; this.ctx.metaDal.getHostByLabel(label); n++) label = `local-${n}`;
		const host = this.ctx.metaDal.createHost({ type: "local", label });
		return host.id;
	}

	/** An absent id, or the alias "local", means the local host, whatever its label. */
	async resolveHostId(requestedId?: string): Promise<string> {
		if (!requestedId || requestedId === "local") {
			return this.ensureLocalHost();
		}
		return requestedId;
	}

	async getOrCreateSession(
		hostId: string,
		isSsh: boolean,
		fence = captureQuitFence(this.ctx),
	): Promise<SessionState> {
		const existing = this.ctx.sessions.get(hostId);
		// A detached session is still the host's: its agent is connected and its
		// orphan terminals run under it. A terminal opened now joins it (#955).
		// A reconnect can also make an established SSH session starting again.
		if (
			existing &&
			(existing.status === "active" ||
				existing.status === "detached" ||
				existing.status === "disconnected" ||
				(existing.status === "starting" && (!isSsh || existing.sshTerminalsKept !== undefined)))
		) {
			return existing;
		}

		const sessionId = generateId();
		const initialStatus: SessionStatus = "starting";
		const state: SessionState = { id: sessionId, hostId, status: initialStatus };
		// These two commits independently revalidate the same opaque capability.
		// A quit between them leaves neither a context session nor a database row.
		this.ctx.commits.createSession(fence, { id: sessionId, hostId, status: initialStatus });
		this.ctx.commits.persistSession(fence, hostId, state);
		return state;
	}

	private warnAgentVersionMismatch(helloMsg: HelloMessage): void {
		if (helloMsg.agentVersion !== HUB_VERSION) {
			console.warn(
				`[lasterm] Agent version mismatch: agent=${helloMsg.agentVersion} hub=${HUB_VERSION}`,
			);
		}
	}

	private abortAgentVersionMismatch(
		hostId: string,
		sessionId: string,
		agent: AgentConnection,
		helloMsg: HelloMessage,
	): AgentVersionMismatchError | null {
		if (helloMsg.agentVersion === HUB_VERSION) return null;

		const error = new AgentVersionMismatchError(helloMsg.agentVersion, HUB_VERSION);
		agent.detail?.failed("agent_version");
		diagnose(this.ctx, "warn", "agent-connection-manager: deployed agent version mismatch", {
			hostId,
			sessionId,
			code: error.code,
			agentVersion: helloMsg.agentVersion,
			hubVersion: HUB_VERSION,
		});
		this.broadcaster.broadcastToAllClients({
			type: "ERROR",
			code: error.code,
			message: error.message,
			hostId,
		} satisfies ErrorMessage);
		if (this.ctx.agents.get(hostId) === agent) {
			this.ctx.agents.delete(hostId);
		}
		agent.close();
		this.lifecycle.closeSession(hostId, sessionId);
		return error;
	}

	private handleHello(
		hostId: string,
		sessionId: string,
		agent: AgentConnection,
		helloMsg: HelloMessage,
		deployedThisSession: boolean,
		remoteMatchesHubVersionCache: boolean,
		reachedRunningDaemon: boolean,
	): AgentVersionMismatchError | null {
		this.ctx.hubLogger?.log("debug", "agent-connection-manager: HELLO received", {
			hostId,
			agentVersion: helloMsg.agentVersion,
			capabilities: helloMsg.capabilities,
			availableShells: programs(helloMsg.availableShells),
		});
		// After a deploy, a version that disagrees means the binary is not the
		// one this hub meant to put there: stop. Not when the agent answering is
		// a daemon that was already running: it was started from the binary that
		// was there before, and it is the outdated agent the host reports and
		// offers to replace (#456, #555).
		if ((deployedThisSession || remoteMatchesHubVersionCache) && !reachedRunningDaemon) {
			const mismatch = this.abortAgentVersionMismatch(hostId, sessionId, agent, helloMsg);
			if (mismatch) return mismatch;
		} else {
			this.warnAgentVersionMismatch(helloMsg);
		}
		if (helloMsg.availableShells !== undefined) {
			this.ctx.metaDal.updateHostDiscoveredShells(
				hostId,
				helloMsg.availableShells,
				helloMsg.defaultShell,
			);
			// Auto-seed launch profiles for the agent's shells
			if (helloMsg.availableShells.length > 0) {
				const host = this.ctx.metaDal.getHost(hostId);
				seedShellProfiles(
					hostId,
					helloMsg.availableShells,
					helloMsg.defaultShell,
					host?.os ?? null,
					this.ctx.metaDal,
				).catch((err: unknown) => {
					console.error("[lasterm-ssh] seedShellProfiles failed:", err);
				});
			}
		}
		return null;
	}

	// ─── Startup ──────────────────────────────────────────────────────────────

	/**
	 * Whether this host's terminals may have outlived the hub.
	 *
	 * Only where a daemon was left running: that is the switch, on Windows
	 * remotes as elsewhere (#755).
	 */
	private remoteDaemonKeepsChannels(hostId: string): boolean {
		return hostKeepsDaemon(
			this.ctx.metaDal.getHost(hostId),
			this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
		);
	}

	/**
	 * On hub start, restore sessions that were alive before the previous shutdown,
	 * then let go of the others: every session the hub does not hold now is
	 * closed, and every closed one no terminal belongs to is deleted (#911).
	 */
	async startup(): Promise<void> {
		await this.restoreAliveSessions();
		this.ctx.metaDal.sweepSessions([...this.ctx.sessions.values()].map((state) => state.id));
	}

	private async restoreAliveSessions(): Promise<void> {
		const alive = this.ctx.metaDal.listAliveChannelsWithHost();
		if (alive.length === 0) return;

		const byHost = new Map<string, typeof alive>();
		for (const ch of alive) {
			const group = byHost.get(ch.hostId) ?? [];
			group.push(ch);
			byHost.set(ch.hostId, group);
		}

		for (const [hostId, channels] of byHost) {
			const first = channels[0];
			if (!first) continue;
			const hostType = first.hostType;
			// The latest session not closed: the one this host's new terminals
			// went to, since each new session took the place of the one before.
			const sessions = this.ctx.metaDal.listSessions(hostId);
			const session = sessions.filter((s) => s.status !== "closed").at(-1);
			if (!session) {
				for (const ch of channels) {
					this.ctx.metaDal.updateChannelStatus(ch.id, "dead");
				}
				continue;
			}

			const endpoint =
				hostType === "ssh" ? this.ctx.metaDal.sessions.sshDaemonEndpoint(hostId) : undefined;
			const recovered = endpoint?.sessionId === session.id && endpoint.recovering !== 0;
			this.ctx.metaDal.markHostSessionDisconnected(hostId);
			const fence = captureQuitFence(this.ctx);
			this.ctx.commits.persistSession(fence, hostId, {
				id: session.id,
				hostId,
				status: "disconnected",
				...(recovered && { sshTerminalsKept: true }),
			});

			this.ctx.metaDal.markHostChannelsOrphan(hostId);
			for (const ch of channels) {
				this.ctx.channels.set(ch.id, {
					sessionId: session.id,
					hostId,
					status: "orphan",
					clients: new Set(),
					...(ch.shell !== null && { shell: ch.shell }),
					...(ch.args.length > 0 && { args: ch.args }),
					cols: ch.cols,
					rows: ch.rows,
					...(ch.cwd !== null && { cwd: ch.cwd }),
					...(ch.directProcess && { directProcess: true }),
					// The process outlived the hub: its titles are the last ones the
					// database kept, until the agent reports new ones. Starting from
					// null named every restored terminal "Terminal".
					dynamicTitle: ch.dynamicTitle,
					processTitle: ch.processTitle,
					displayTitle: DEFAULT_CHANNEL_NAME,
				});
				this.broadcaster.resolveDisplayTitle(ch.id);
				// A terminal that outlived the hub still needs its screen kept: the
				// scheduler is what asks the agent for one every few seconds, and
				// the chunker is what bounds what the spool keeps. Registering the
				// channel without them left a restored terminal never snapshotted
				// again, its attach tail growing from the last snapshot before the
				// restart — 6 MB for a full-screen program, which is more than the
				// transport accepts (#457).
				this.ctx.scheduler.trackChannel(ch.id);
				this.ctx.chunker.trackChannel(ch.id);
			}

			if (hostType === "local") {
				try {
					await this.connectDaemonAgent(hostId, session.id);
				} catch {
					await this.warmRestartLocal(hostId, session.id);
				}
			} else if (recovered || this.remoteDaemonKeepsChannels(hostId)) {
				// A remote daemon outlives the SSH connection, so these terminals
				// may still be running. They stay orphan — already the state set
				// above — and the hub does not go and connect: reaching this host
				// can need a password, and at startup there is nobody to ask.
				// Selecting the host is what reconnects, and what adopts them.
				diagnose(this.ctx, "info", "agent-connection-manager: leaving remote channels orphan", {
					hostId,
					count: channels.length,
				});
			} else {
				// SSH hosts on stdio: the agent was a child of the connection, and
				// the connection is gone. The PTYs went with it — this is not the
				// hub ending them, it is the hub finding them ended (#79).
				for (const ch of channels) {
					const chState = this.ctx.channels.get(ch.id);
					if (chState) chState.status = "dead";
					this.ctx.metaDal.updateChannelStatus(ch.id, "dead");
				}
			}
		}
	}

	// ─── Event wiring ─────────────────────────────────────────────────────────

	/** Wire the connection before announcing it, and release it if preparation fails. */
	finishSshConnection(
		host: Host,
		sessionId: string,
		agent: SshAgent,
		announceActive: boolean,
		adoptWith?: QuitFence,
		signal?: AbortSignal,
	): void | Promise<void> {
		const hostId = host.id;
		const session = this.ctx.sessions.get(hostId);
		if (
			announceActive &&
			agent.usedRemoteDaemon &&
			session?.id === sessionId &&
			(agent.recoveringRemoteDaemon ||
				(session.sshTerminalsKept === false && hasLiveHostTerminals(this.ctx, hostId)))
		) {
			let fence: QuitFence;
			try {
				fence = adoptWith ?? captureQuitFence(this.ctx);
				assertQuitFence(this.ctx, fence);
			} catch (error) {
				void agent.close();
				throw error;
			}
			const acquisition = adoptWith === undefined ? this.ctx.acquisitions.get(hostId) : undefined;
			const foregroundCompletion = acquisition?.connectPromise.then(
				() => undefined,
				(error: unknown) => {
					signal?.throwIfAborted();
					throw error;
				},
			);
			// After AUTH, the daemon flushes queued output before sending its inventory.
			// Existing terminals can belong to another host entry for the same daemon.
			const receiveQueuedOutput = (msg: ProtocolMessage) => {
				if (msg.type === "OUTPUT" && !signal?.aborted && this.ctx.channels.has(msg.channelId)) {
					this.receiveAgentOutput(msg);
				}
			};
			agent.on("message", receiveQueuedOutput);
			const prepared = this.lifecycle.stageSshDaemonInventory(
				hostId,
				agent,
				signal,
				(listed) => {
					assertQuitFence(this.ctx, fence);
					const ownsAttempt =
						signal === undefined ||
						(adoptWith === undefined
							? this.ctx.acquisitions.get(hostId)?.controller.signal === signal
							: this.ctx.reconnectAbortControllers.get(hostId)?.signal === signal);
					if (
						!ownsAttempt ||
						this.ctx.stoppingAgents.has(hostId) ||
						this.ctx.sessions.get(hostId) !== session
					) {
						throw new DOMException("SSH connect aborted", "AbortError");
					}
					const currentHost = this.ctx.metaDal.getHost(hostId);
					if (currentHost === undefined || !sameSshTarget(host, currentHost)) {
						throw new SshTargetChangedError();
					}
					agent.off("message", receiveQueuedOutput);
					if (agent.migratingRemoteDaemon) {
						const pending = this.ctx.metaDal.sessions.sshDaemonEndpoint(hostId);
						if (
							pending?.migrationState !== "pending" ||
							pending.route !== sshDaemonRoute(this.ctx.metaDal, currentHost) ||
							pending.dir !== agent.remoteDaemonPaths?.dir ||
							pending.fingerprint !== agent.authenticatedPeer?.fingerprint ||
							pending.username !== agent.authenticatedPeer?.username ||
							!hostKeepsDaemon(
								currentHost,
								this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
							)
						)
							throw new SshTargetChangedError();
						this.lifecycle.finishSshDaemonMigration(hostId, sessionId, pending);
					}
					if (agent.recoveringRemoteDaemon)
						this.lifecycle.takeUpListed(hostId, agent, listed, true);
					this.publishSshConnection(host, sessionId, agent, announceActive, adoptWith);
				},
				foregroundCompletion,
				agent.recoveringRemoteDaemon,
			);
			return prepared.finally(() => {
				agent.off("message", receiveQueuedOutput);
			});
		}
		this.publishSshConnection(host, sessionId, agent, announceActive, adoptWith);
	}

	private publishSshConnection(
		host: Host,
		sessionId: string,
		agent: SshAgent,
		announceActive: boolean,
		adoptWith?: QuitFence,
	): void {
		const hostId = host.id;
		const session = this.ctx.sessions.get(hostId);
		const previousTransport = session?.sshTerminalsKept;
		const previousPeer = session?.sshDaemonPeer;
		try {
			agent.assertStagedRelayCurrent?.();
			if (session?.sshTerminalsKept === true) {
				const currentHost = this.ctx.metaDal.getHost(hostId);
				if (currentHost === undefined || !sameSshTarget(host, currentHost)) {
					throw new SshTargetChangedError();
				}
				const detected = agent.detectedDaemonPlatform;
				if (currentHost.os === null && detected) {
					this.ctx.metaDal.updateHostOsArch(hostId, detected.os, detected.arch);
				}
			}
			this.wireAgentEvents(hostId, sessionId, agent);
			if (adoptWith !== undefined) this.ctx.commits.adoptAgent(adoptWith, hostId, agent);
			if (announceActive) this.broadcaster.updateSessionStatus(hostId, sessionId, "active");
		} catch (error) {
			if (this.ctx.agents.get(hostId) === agent) {
				this.ctx.agents.delete(hostId);
				if (session?.id === sessionId) {
					if (previousTransport === undefined) delete session.sshTerminalsKept;
					else session.sshTerminalsKept = previousTransport;
					if (previousPeer === undefined) delete session.sshDaemonPeer;
					else session.sshDaemonPeer = previousPeer;
				}
				this.ctx.recorder?.onAgentLost(hostId);
			}
			void agent.close();
			if (session?.id === sessionId && session.status === "active") {
				this.announceDisconnected(hostId, sessionId);
			}
			throw error;
		}
	}

	private receiveAgentOutput(msg: OutputMessage): void {
		this.broadcaster.broadcastToChannel(msg.channelId, msg);
		this.ctx.scheduler.onOutput(msg.channelId);
		this.ctx.chunker.onOutput(msg.channelId, msg.data);
		this.ctx.recorder?.onOutput(msg.channelId, msg.data);
	}

	wireAgentEvents(hostId: string, sessionId: string, agent: AgentConnection): void {
		if (agent instanceof SshAgent) this.recordSshConnection(hostId, agent);
		const deployedThisSession = agent.deployedThisSession;
		const remoteMatchesHubVersionCache = agent.remoteMatchesHubVersionCache;
		const reachedRunningDaemon = agent.reachedRunningDaemon;
		agent.on("message", (msg: ProtocolMessage) => {
			// Dispatch pending request responses
			const rid = (msg as { requestId?: string }).requestId;
			if (rid) {
				const handler = this.ctx.pendingRequests.get(rid);
				if (handler) {
					handler(msg);
					return;
				}
			}

			// A newer connection has taken this one's place. Nothing this
			// connection sends will be read from here on, so it is dropped rather
			// than left writing into a socket that answers nothing (#127).
			if (msg.type === "ERROR" && (msg as { code?: string }).code === ErrorCode.DISPLACED) {
				this.dropDisplacedConnection(hostId, sessionId, agent);
				return;
			}

			// What answers an ATTACH carries its request id, and went to it above.
			// An agent older than that sends an ATTACH_OK without one, which can
			// answer nothing else: its channel says which ATTACH. An ERROR without
			// one never does. It names its channel for another reason, an INPUT
			// dropped or sent to a terminal the agent no longer has, and it goes
			// on to be handled as itself (#767).
			if (msg.type === "ATTACH_OK" && rid === undefined) {
				const handler = this.ctx.pendingRequests.get(`attach:${msg.channelId}`);
				if (handler) {
					handler(msg);
					return;
				}
			}

			if (msg.type === "HELLO") {
				const helloMsg = msg as HelloMessage;
				this.handleHello(
					hostId,
					sessionId,
					agent,
					helloMsg,
					deployedThisSession,
					remoteMatchesHubVersionCache,
					reachedRunningDaemon,
				);
			} else if (msg.type === "OUTPUT") {
				this.receiveAgentOutput(msg);
			} else if (msg.type === "SNAPSHOT_RES") {
				const res = msg as AgentSnapshotResMessage;
				this.ctx.scheduler.onSnapshotResponse(res.channelId);
				this.lifecycle.storeSnapshot(res.channelId, res.snapshot);
			} else if (msg.type === "CHANNEL_EXIT") {
				// Applied, or held while a restart of its terminal can still
				// succeed (#1113).
				this.lifecycle.channelExited(hostId, agent, msg as ChannelExitMessage);
			} else if (msg.type === "TITLE_CHANGE") {
				this.broadcaster.handleTitleChange(msg as AgentTitleChangeMessage);
			} else if (msg.type === "PROCESS_TITLE") {
				this.broadcaster.handleProcessTitle(msg as AgentProcessTitleMessage);
			} else if (msg.type === "CWD_CHANGE") {
				this.broadcaster.handleCwdChange(msg as CwdChangeMessage);
			} else if (msg.type === "BELL") {
				const bellMsg = msg as AgentBellMessage;
				if (this.broadcaster.rateLimitCheck(this.ctx.bellTimestamps, bellMsg.channelId, 10)) {
					this.broadcaster.broadcastToChannel(bellMsg.channelId, bellMsg);
				}
			} else if (msg.type === "NOTIFICATION") {
				const notifMsg = msg as AgentNotificationMessage;
				if (
					this.broadcaster.rateLimitCheck(this.ctx.notificationTimestamps, notifMsg.channelId, 5)
				) {
					this.broadcaster.broadcastToChannel(notifMsg.channelId, notifMsg);
				}
			} else if (
				msg.type === "ERROR" &&
				msg.code === ErrorCode.INPUT_DROPPED &&
				msg.channelId !== undefined
			) {
				// The windows showing that terminal say so in it: what was typed
				// went nowhere. Once per gap, as the agent says it (#740, #767). No
				// log of its own: it would tell when something was typed (#1339).
				this.broadcaster.broadcastToChannel(msg.channelId, {
					type: "INPUT_DROPPED",
					channelId: msg.channelId,
				} satisfies InputDroppedMessage);
			} else if (msg.type === "PASTE_ACK" || msg.type === "PASTE_CLOSED") {
				// To the window that sent the paste, under its own id (#1014).
				this.ctx.pastes?.fromAgent(agent, msg);
			} else if ((msg as { type: string }).type === "LOG") {
				const logMsg = msg as unknown as AgentLogMessage;
				// Validate level before casting
				const validLevels = ["trace", "debug", "info", "warn", "error"];
				const level = (
					validLevels.includes(logMsg.level) ? logMsg.level : "info"
				) as LogConfig["level"];
				const channelLogger = this.ctx.loggerRegistry?.get(logMsg.channelId);
				if (channelLogger) {
					channelLogger.log("agent", level, logMsg.msg);
				} else {
					this.ctx.hubLogger?.log(level, logMsg.msg, { channelId: logMsg.channelId, src: "agent" });
				}
			}
		});

		// The HELLO may have fired before we registered the "message" handler
		if (agent.helloMessage) {
			const helloMsg = agent.helloMessage;
			this.ctx.hubLogger?.log("debug", "agent-connection-manager: replaying cached HELLO", {
				hostId,
				agentVersion: helloMsg.agentVersion,
			});
			const mismatch = this.handleHello(
				hostId,
				sessionId,
				agent,
				helloMsg,
				deployedThisSession,
				remoteMatchesHubVersionCache,
				reachedRunningDaemon,
			);
			if (mismatch) throw mismatch;
		}

		agent.on("error", (err: Error) => {
			this.ctx.hubLogger?.log("warn", "agent-connection-manager: agent error", {
				hostId,
				message: err.message,
			});
			// Whatever goes wrong while the hub ends it is not a loss.
			if (!(agent as { closedByHub?: boolean }).closedByHub)
				agent.detail?.failed(failureCategory(err, "network"));
			if (this.ctx.agents.get(hostId) === agent) {
				agent.close();
			}
		});

		agent.on("close", () => {
			this.ctx.logDetail?.left(agent);
			// In the detail, the connection says itself that it ended, its counts last.
			this.ctx.hubLogger?.log("info", "agent-connection-manager: agent closed", { hostId });
			// Current or replaced, the pastes it took end for their windows (#1014).
			this.ctx.pastes?.agentGone(agent);
			if (this.ctx.quitState === "QUITTING" && this.ctx.stoppingAgents.has(hostId)) return;
			const session = this.ctx.sessions.get(hostId);
			// Fix C (invariant 10): identity-guard ALL side effects — not just agents.delete.
			// A stale close from a REPLACED agent must not trigger disconnect/reconnect for
			// the new agent's session.  Compute once, apply to every branch below.
			const isCurrentAgent = this.ctx.agents.get(hostId) === agent;
			if (isCurrentAgent) {
				this.ctx.agents.delete(hostId);
			}

			// Guard: stale close events from replaced agents produce no further side effects.
			if (!isCurrentAgent) return;
			// Output until a new connection may be missing or late (#80). Marked
			// before any meta.db access here, which can throw: the loss happened.
			this.ctx.recorder?.onAgentLost(hostId);

			if (!session) return;

			if (agent instanceof LastermAgent) {
				this.announceDisconnected(hostId, session.id);
				this.reconnectDaemon(hostId, session.id).catch(() => {
					this.lifecycle.closeSession(hostId, session.id);
				});
				return;
			}

			const host = this.ctx.metaDal.getHost(hostId);
			if (
				host?.type === "ssh" ||
				(agent instanceof SshAgent &&
					agent.usedRemoteDaemon &&
					hasLiveHostTerminals(this.ctx, hostId))
			) {
				this.announceDisconnected(hostId, session.id);
				if (host?.type === "ssh" && !this.ctx.stoppingAgents.has(hostId)) {
					this.sshMgr.scheduleReconnectAfterClose(hostId, session.id, agent);
				}
			} else {
				this.warmRestartLocal(hostId, session.id).catch(() => {
					this.lifecycle.closeSession(hostId, session.id);
				});
			}
		});
	}

	/**
	 * Say a host's session lost its agent. Its status write can throw on
	 * meta.db, and the reconnect or session close that follows it must still
	 * run, and end the recordings as it does (#80): the failure is logged by
	 * its code.
	 */
	private announceDisconnected(hostId: string, sessionId: string): void {
		try {
			this.broadcaster.updateSessionStatus(hostId, sessionId, "disconnected");
		} catch (err) {
			diagnose(this.ctx, "warn", "agent-connection-manager: disconnected status not written", {
				hostId,
				code: (err as { code?: unknown } | null)?.code ?? "unknown",
			});
		}
	}

	/**
	 * Let go of a connection the daemon says a newer one has replaced.
	 *
	 * This connection is finished: it is dropped, and no longer the way to
	 * reach this host if it still was. A daemon serves several hubs and
	 * replaces only a connection of the same hub (#127): this hub opened a
	 * newer one itself, which is the one to use from now on. That is
	 * housekeeping, not news.
	 */
	private dropDisplacedConnection(hostId: string, sessionId: string, agent: AgentConnection): void {
		this.ctx.hubLogger?.log(
			"debug",
			"agent-connection-manager: replaced by a newer connection of this hub",
			{ hostId, sessionId },
		);
		if (this.ctx.agents.get(hostId) === agent) {
			this.ctx.agents.delete(hostId);
			// Its close comes after, as a stale one: the recordings learn of the loss here (#80).
			this.ctx.recorder?.onAgentLost(hostId);
			if (this.ctx.quitState !== "QUITTING") this.broadcaster.announceSessionState(hostId);
		}
		agent.close();
	}

	/**
	 * Record the SSH connection a host session takes up, and its end. Every
	 * connect and every reconnect passes through wireAgentEvents once it has
	 * authenticated, which is what makes this the one place to say so. The end
	 * is listened for here, before anything below can close the agent, so a
	 * connection refused on its version still has both halves in the log.
	 */
	private recordSshConnection(hostId: string, agent: SshAgent): void {
		const host = this.ctx.metaDal.getHost(hostId);
		// The method this connection signed in with, which an edit made while it
		// connected does not change (#917). `start` refuses a host without one, so
		// a connection that authenticated has it.
		const authMethod = agent.authMethod;
		if (authMethod === undefined) return;
		this.ctx.security.sshConnected({
			hostId,
			hostLabel: host?.label ?? "",
			authMethod,
			// On key auth, whether the SSH agent signed or the key file did (#876).
			...(authMethod === "key" && agent.keySigner !== null && { signer: agent.keySigner }),
		});
		agent.once("close", () => {
			this.ctx.security.sshDisconnected({
				hostId,
				reason: agent.closedByHub ? "closed_by_hub" : "connection_lost",
			});
		});
	}

	// ─── Daemon agent ─────────────────────────────────────────────────────────

	private async attachDaemon(hostId: string, sessionId: string): Promise<LastermAgent> {
		captureQuitFence(this.ctx);
		const existing = this.ctx.agents.get(hostId);
		if (existing?.connected) {
			this.ctx.hubLogger?.log("debug", "agent-connection-manager: reusing live daemon agent", {
				hostId,
				sessionId,
			});
			return existing as LastermAgent;
		}
		if (existing !== undefined) {
			this.ctx.hubLogger?.log("debug", "agent-connection-manager: evicting stale daemon agent", {
				hostId,
				sessionId,
			});
			this.ctx.agents.delete(hostId);
			this.ctx.recorder?.onAgentLost(hostId);
			existing.close();
		}

		const inFlight = this.daemonAttachPromises.get(hostId);
		if (inFlight !== undefined) {
			this.ctx.hubLogger?.log("debug", "agent-connection-manager: joining daemon attach", {
				hostId,
				sessionId,
			});
			return inFlight;
		}

		const attachPromise = this.attachDaemonFresh(hostId, sessionId);
		this.daemonAttachPromises.set(hostId, attachPromise);
		void attachPromise
			.finally(() => {
				if (this.daemonAttachPromises.get(hostId) === attachPromise) {
					this.daemonAttachPromises.delete(hostId);
				}
			})
			.catch(() => {});
		return attachPromise;
	}

	/** Whether a local daemon connection is still being acquired (#910). */
	isDaemonAttachPending(hostId: string): boolean {
		return this.daemonAttachPromises.has(hostId);
	}

	private async attachDaemonFresh(hostId: string, sessionId: string): Promise<LastermAgent> {
		const quitEpoch = captureQuitFence(this.ctx);
		const socketPath = getSocketPath(this.ctx.agentConfig.socketPath);
		this.ctx.hubLogger?.log("debug", "agent-connection-manager: attachDaemon", {
			hostId,
			sessionId,
			socketPath,
		});
		const detail = this.ctx.logDetail?.recorder.connection(null) ?? null;
		detail?.step("started");
		let agent: LastermAgent | null = null;
		try {
			agent = await connectOrLaunch(
				socketPath,
				agentLaunchConfig(this.ctx),
				undefined,
				this.ctx.hubLogger ?? undefined,
				() => assertQuitFence(this.ctx, quitEpoch),
				undefined,
				detail,
			);
			// A connect which completed after quit began is not adopted.
			assertQuitFence(this.ctx, quitEpoch);
			this.ctx.hubLogger?.log("debug", "agent-connection-manager: connectOrLaunch succeeded", {
				hostId,
				connected: agent.connected,
				hasPrimaryToken: this.ctx.primaryToken !== null,
			});

			this.wireAgentEvents(hostId, sessionId, agent);

			// Send AUTH to daemon agent (required before CHANNEL_STATE handshake).
			// The LastermAgent channel-state collector is installed in the constructor,
			// so the CHANNEL_STATE listener is already armed before AUTH can trigger it.
			// It carries the hub key, which is what makes this hub's channels its
			// own on a daemon that serves several (#127).
			// What it lists is what it held when asked (#599).
			const askedAt = this.lifecycle.askingAgent();
			agent.send(
				daemonAuthFrame({ token: this.ctx.primaryToken || null, hubKey: this.ctx.hubKey }),
			);

			this.ctx.hubLogger?.log("debug", "agent-connection-manager: waiting for channel state", {
				hostId,
			});
			const states = await agent.waitForChannelState();
			assertQuitFence(this.ctx, quitEpoch);
			this.ctx.hubLogger?.log("debug", "agent-connection-manager: got channel states", {
				hostId,
				count: states.length,
			});
			this.lifecycle.reconcileChannelState(hostId, states, agent, askedAt);
			// The local agent keeps no list for its stops (#701).
			agent.exitedSinceList = undefined;

			assertQuitFence(this.ctx, quitEpoch);
			this.ctx.commits.adoptAgent(quitEpoch, hostId, agent);
			this.ctx.logDetail?.adopted(hostId, agent);
			this.broadcaster.updateSessionStatus(hostId, sessionId, "active");
			diagnose(this.ctx, "info", "agent-connection-manager: agent active", { hostId });
			// A daemon an older hub started, and that holds nothing of this hub's,
			// is replaced with the agent beside this hub (#805). A start that is
			// waiting for this agent waits for that too.
			this.lifecycle.agentMayBeIdle(hostId);

			return agent;
		} catch (err) {
			detail?.failed(failureCategory(err, "agent_unreachable"));
			if (agent !== null) {
				if (this.ctx.agents.get(hostId) === agent) {
					this.ctx.agents.delete(hostId);
				}
				agent.close();
			}
			diagnose(this.ctx, "warn", "agent-connection-manager: daemon attach failed", {
				hostId,
				message: err instanceof Error ? err.message : String(err),
			});
			throw err;
		}
	}

	async connectDaemonAgent(hostId: string, sessionId: string): Promise<LastermAgent> {
		this.ctx.hubLogger?.log("debug", "agent-connection-manager: connectDaemonAgent", {
			hostId,
			sessionId,
		});
		return this.attachDaemon(hostId, sessionId);
	}

	async reconnectDaemon(hostId: string, sessionId: string): Promise<void> {
		captureQuitFence(this.ctx);
		await this.attachDaemon(hostId, sessionId);
	}

	// ─── Warm restart (local) ─────────────────────────────────────────────────

	async warmRestartLocal(hostId: string, sessionId: string): Promise<void> {
		captureQuitFence(this.ctx);
		// Crash-loop protection: max 3 restarts in 60s
		const now = Date.now();
		const tracking = this.ctx.restartTracking.get(hostId) ?? { count: 0, windowStart: now };
		if (now - tracking.windowStart > 60_000) {
			tracking.count = 0;
			tracking.windowStart = now;
		}
		tracking.count++;
		this.ctx.restartTracking.set(hostId, tracking);

		if (tracking.count > 3) {
			this.lifecycle.closeSession(hostId, sessionId);
			return;
		}

		// Attaching is the whole restart: it reconciles with what the daemon
		// holds, which keeps those terminals and forgets the rest. A SPAWN
		// after it could only name a terminal the daemon holds, or one whose
		// own start is under way; the agent refuses the id, and the refusal
		// reported a running terminal dead (#981).
		try {
			await this.attachDaemon(hostId, sessionId);
		} catch {
			this.lifecycle.closeSession(hostId, sessionId);
		}
	}
}
