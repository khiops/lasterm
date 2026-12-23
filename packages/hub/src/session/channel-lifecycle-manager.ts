/**
 * ChannelLifecycleManager — channel spawn, restart, destroy, respawn, and spool operations.
 * All channel state mutations go through StateBroadcaster for proper DB + WS sync.
 */

import type {
	AgentChannelStateMessage,
	AgentCwdQueryMessage,
	AgentSpawnErrMessage,
	AgentSpawnMessage,
	AgentSpawnOkMessage,
	AuthPromptMessage,
	Channel,
	ChannelCreatedMessage,
	ChannelEndReason,
	ChannelExitMessage,
	ChannelStateMessage,
	DestroyMessage,
	ElevationMethod,
	EndedOutput,
	ErrorMessage,
	ProtocolMessage,
	SnapshotData,
	UiAttachOkMessage,
	UiSpawnOkMessage,
} from "@lasterm/shared";
import {
	DEFAULT_CHANNEL_NAME,
	ErrorCode,
	FINAL_SCREEN_REDRAW_PREFIX,
	generateId,
	validateCustomCommand,
} from "@lasterm/shared";
import { id, programName, word } from "../logging/detail-values.js";
import { type AgentConnection, AgentRefusedHub } from "./agent-connection.js";
import { daemonAuthFrame } from "./daemon-auth.js";
import { hostDefaultProfile } from "./host-profile-menu.js";
import { HostUnreachableError, hostAwayDuringSpawn } from "./host-reachability.js";
import { agentAdaptsInput, agentStreamsPaste } from "./input-modes.js";
import {
	clearContext,
	clearElevationContextsForChannel,
	clearElevationContextsForSession,
	openContext,
	prompt as promptCtx,
	trackElevationContext,
} from "./prompt-context.js";
import {
	captureQuitFence,
	HubQuittingError,
	isQuitFenceCurrent,
	type QuitFence,
} from "./quit-fence.js";
import type {
	ChannelState,
	ElevationPromptOwner,
	SharedSessionContext,
} from "./session-context.js";
import type { WsClient } from "./session-manager.js";
import {
	envNamesIgnoreCase,
	reportDirectoryField,
	resolveEnvironmentChanges,
	type SpawnEnvironmentFields,
	spawnEnvironmentFields,
	spawnEnvMode,
	wantsLoginShell,
} from "./spawn-environment.js";
import type { StateBroadcaster } from "./state-broadcaster.js";

const SPAWN_TIMEOUT_MS = 10_000;
const INVENTORY_END_RETRY_MS = 1_000;
export const HOST_NOT_FOUND_MESSAGE = "That host is no longer in this hub's list.";

export class SshDaemonInventoryError extends Error {
	constructor(cause: unknown) {
		super("The daemon did not report its terminals. Connect again.", { cause });
	}
}

interface DaemonChannelList {
	readonly states: AgentChannelStateMessage[];
	readonly askedAt: number;
}

function isSqliteError(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		typeof error.code === "string" &&
		error.code.startsWith("SQLITE_")
	);
}

interface RestartSpawnResult {
	ok: boolean;
	channelId: string | null;
	errCode: string | null;
}

/**
 * A live restart's hold on the exit of the run its DESTROY ended (#1113).
 * Until the restart's outcome is known, nobody can tell whether that exit is
 * the terminal's end or the end of a run replaced.
 */
interface RestartHold {
	/** The tracked entry of the run the DESTROY ended. */
	readonly entry: ChannelState;
	/** Its exit, once heard, with the connection and host it came over. */
	exit:
		| { readonly msg: ChannelExitMessage; readonly agent: AgentConnection; readonly hostId: string }
		| undefined;
}

/** Options for _sendSpawnAndWait */
export interface SendSpawnOpts {
	agent: AgentConnection;
	spawnMsg: AgentSpawnMessage;
	clientId: string;
	hostId: string;
	session: { id: string };
	client: WsClient;
	resolvedShell: string | undefined;
	resolvedArgs: string[];
	resolvedCwd: string | undefined;
	resolvedDirectProcess: boolean;
	resolvedLaunchProfileId: string | undefined;
	cols: number;
	rows: number;
	/**
	 * A SPAWN_ERR with this code is not sent to the client: the caller answers
	 * it. Every other refusal is, as without it (#958).
	 */
	withheldErrorCode?: string;
	resolvedElevated?: boolean;
	resolvedElevationMethod?: string;
	/** The dead channel this spawn brings back, if it is one. */
	reuseChannelId?: string;
}

export class ChannelLifecycleManager {
	/** Optional callback to reconnect an SSH agent when restartChannel finds no connected agent. */
	onReconnectAgent?: (hostId: string) => Promise<boolean>;

	/**
	 * Told when this hub may have just stopped holding anything on a host: a
	 * terminal of it ended, or its agent was reached and judged. An agent older
	 * than the hub is replaced then (#805).
	 */
	onAgentMayBeIdle?: (hostId: string) => void;

	/** The live restarts' holds, by channel id (#1113): see `restartChannel`. */
	private readonly restartHolds = new Map<string, RestartHold>();

	/**
	 * The restarts waiting for their agent's answer, by the id of the terminal
	 * they replace (#1168). A kill or a session close ends the terminal on
	 * purpose and removes its restart here: the answer then finds a terminal
	 * that is no more, and ends the shell it started instead of writing it back.
	 */
	private readonly pendingRestarts = new Map<string, { readonly hostId: string }>();

	/** The daemon list adoption under way on each host, until it settles (#1113). */
	private readonly adoptions = new Map<string, Promise<void>>();
	// Null marks a prepared inventory already applied by automatic recovery.
	private readonly verifiedDaemonLists = new WeakMap<AgentConnection, DaemonChannelList | null>();
	/** Ends already judged by inventory but not yet saved and announced. */
	private readonly pendingInventoryEnds = new Map<
		string,
		{ sessionId: string; askedAt: number; endReason?: ChannelEndReason; needsInventory?: true }
	>();
	private inventoryEndTimer: ReturnType<typeof setTimeout> | undefined;
	private inventoryEndRetriesStopped = false;

	constructor(
		private readonly ctx: SharedSessionContext,
		private readonly broadcaster: StateBroadcaster,
	) {}

	/** See {@link onAgentMayBeIdle}. */
	agentMayBeIdle(hostId: string): void {
		this.onAgentMayBeIdle?.(hostId);
	}

	// ─── Exit ────────────────────────────────────────────────────────────────

	/**
	 * A CHANNEL_EXIT from a host's agent connection.
	 *
	 * While a live restart can still succeed, the exit of the run its DESTROY
	 * ended is held, whichever connection it comes over (#1113): on the
	 * restart's SPAWN_OK it was the end of a run replaced, and is dropped;
	 * otherwise it is the terminal's end. Applied at once instead, it showed
	 * every window the restarted terminal ended. Only while the tracked entry
	 * is the restart's: a kill or a session close during the restart owns that
	 * end, and its exit's bookkeeping runs.
	 *
	 * A run whose restart failed before its exit was heard has that exit
	 * applied as an end the hub caused, whenever it comes.
	 */
	channelExited(hostId: string, agent: AgentConnection, msg: ChannelExitMessage): void {
		const entry = this.ctx.channels.get(msg.channelId);
		const hold = this.restartHolds.get(msg.channelId);
		if (hold !== undefined && entry === hold.entry) {
			// An agent of this version sends one at most; were there more, the
			// latest is kept.
			hold.exit = { msg, agent, hostId };
			return;
		}
		if (entry?.restartFailed === true) {
			this.applyChannelExit(hostId, agent, msg, this.restartEndReason(hostId));
			return;
		}
		this.applyChannelExit(hostId, agent, msg);
	}

	/**
	 * Apply a terminal's exit: its final screen, its end, and what a running
	 * terminal holds. The CHANNEL_EXIT handler's work, which a failed restart
	 * also does with the exit it held (#1113). `agent` is the connection whose
	 * daemon inventory no longer counts the terminal, if any; `endReason`, the
	 * reason the hub gives an end it caused.
	 */
	applyChannelExit(
		hostId: string,
		agent: AgentConnection | undefined,
		exitMsg: ChannelExitMessage,
		endReason?: ChannelEndReason,
	): void {
		// Its final screen first, while its output is still tracked (#933).
		if (exitMsg.screen !== undefined) {
			this.takeFinalScreen(exitMsg.channelId, exitMsg.screen);
		}
		// The recording follows the hub's view of the channel (#80).
		this.ctx.recorder?.endChannel(exitMsg.channelId, "exited", exitMsg.exitCode);
		const channel = this.ctx.channels.get(exitMsg.channelId);
		if (channel) {
			// An ended terminal has no directory any more (#834).
			delete channel.liveCwd;
			this.broadcaster.updateChannelStatus(
				exitMsg.channelId,
				channel.sessionId,
				"dead",
				exitMsg.exitCode,
				// The hub is stopping this host's agent to replace it: its
				// terminals end with it, which nobody aimed at them (#580,
				// #592). The broadcaster marks every end heard during a
				// quit itself.
				endReason ?? (this.ctx.stoppingAgents.has(hostId) ? "stopped" : undefined),
			);
			this.pendingInventoryEnds.delete(exitMsg.channelId);
		}
		this.ctx.scheduler.untrackChannel(exitMsg.channelId);
		this.ctx.chunker.untrackChannel(exitMsg.channelId);
		this.broadcaster.clearTitleDebounce(exitMsg.channelId);
		this.broadcaster.clearProcessTitleDebounce(exitMsg.channelId);
		// Close and remove the channel logger on exit
		const exitLogger = this.ctx.loggerRegistry?.get(exitMsg.channelId);
		if (exitLogger) {
			exitLogger.log("hub", "info", "channel exit", { exitCode: exitMsg.exitCode ?? null });
			exitLogger.close();
			this.ctx.loggerRegistry?.delete(exitMsg.channelId);
		}
		// No longer held there: the stops asked of this daemon count it no
		// more (#701).
		agent?.daemonInventory?.listed.delete(exitMsg.channelId);
		// Its last one here, perhaps: an agent older than this hub goes now (#805).
		this.agentMayBeIdle(hostId);
	}

	/**
	 * The reason a failed restart's end gives (#1113): the hub ended that
	 * terminal, `killed`, as a kill does (#580); `stopped` when its agent is
	 * being stopped or the hub quits, as any end then does (#599).
	 */
	private restartEndReason(hostId: string): ChannelEndReason {
		return this.ctx.stoppingAgents.has(hostId) || this.ctx.quitState === "QUITTING"
			? "stopped"
			: "killed";
	}

	/**
	 * A SPAWN_OK for `channelId`: a new run holds the id (#1113). A restart's
	 * hold on it ends: its exit, ordered before this answer by the agent, was
	 * the end of the run replaced, and is dropped, unless the terminal was
	 * deleted or its session closed meanwhile. That exit is then applied now,
	 * while no entry holds the id, so it reaches no run but the one it ended.
	 * A mark a failed restart left on the entry goes too: the exit to come is
	 * the new run's own.
	 *
	 * Called as the SPAWN_OK is handled, before the frames read with it: the
	 * new run's own exit may come in the same read (#1089).
	 */
	private newRunStarted(channelId: string): void {
		const entry = this.ctx.channels.get(channelId);
		if (entry !== undefined) delete entry.restartFailed;
		const hold = this.restartHolds.get(channelId);
		if (hold === undefined) return;
		this.restartHolds.delete(channelId);
		if (hold.exit !== undefined && entry === undefined) {
			this.applyChannelExit(hold.exit.hostId, hold.exit.agent, hold.exit.msg);
		}
	}

	/**
	 * A live restart settled (#1113). Its hold still on, no SPAWN_OK answered
	 * it: the run its DESTROY ended is the terminal's end. Its exit held is
	 * applied as the hub's end, with the host's current connection, before the
	 * restart returns, so that the end of the start sees it (#805). Not heard
	 * yet, the run stays as it is, marked: its exit, whichever side of the
	 * failure it lands on, is applied as that end when it comes.
	 */
	private settleRestartHold(channelId: string, hold: RestartHold, hostId: string): void {
		if (this.restartHolds.get(channelId) !== hold) return;
		this.restartHolds.delete(channelId);
		if (hold.exit === undefined) {
			if (this.ctx.channels.get(channelId) === hold.entry) hold.entry.restartFailed = true;
			return;
		}
		const current = this.ctx.agents.get(hostId);
		try {
			this.applyChannelExit(
				hostId,
				current?.connected === true ? current : undefined,
				hold.exit.msg,
				this.restartEndReason(hostId),
			);
		} catch (err) {
			// The restart's own outcome stays its caller's answer; this end's
			// failure is logged, as a storage error on an exit is (#1113).
			this.ctx.hubLogger?.log("error", "channel-lifecycle: restart end not recorded", {
				channelId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/**
	 * The environment a terminal is started again with.
	 *
	 * A restart is the same terminal asked for a second time, so it gets what a
	 * new one would: the variables its scopes set, under the ones its launch
	 * profile names. Without this a restart spawned with none of them, and a
	 * change of environment could never reach a terminal that already existed —
	 * the only moment it ever can.
	 *
	 * What the spawn request carried is not remembered: it spoke for that one
	 * spawn, not for the terminal.
	 *
	 * It is the whole of what a SPAWN says about the environment (#576): the
	 * scopes' removals, the mode, and whether the shell logs in, decided as for
	 * a new terminal from what the channel was started with. With it goes
	 * whether its PowerShell reports its directory, as its launch profile says
	 * now (#839).
	 */
	private restartEnv(
		channelId: string,
		hostId: string,
	): SpawnEnvironmentFields & Pick<AgentSpawnMessage, "reportDirectory"> {
		const profile = this.ctx.configResolver?.resolve(hostId, channelId) ?? null;
		const channel = this.ctx.metaDal.getChannel(channelId);
		const host = this.ctx.metaDal.getHost(hostId);
		const launchProfile = channel?.launchProfileId
			? this.ctx.metaDal.getLaunchProfile(channel.launchProfileId)
			: undefined;
		const environment = resolveEnvironmentChanges(
			[
				...(this.ctx.configResolver?.environmentLayers(hostId, channelId) ?? []),
				launchProfile?.env,
			],
			host !== undefined && envNamesIgnoreCase(host),
		);
		const loginShell =
			host !== undefined &&
			wantsLoginShell(
				host,
				hostDefaultProfile(host, this.ctx.metaDal)?.shell,
				channel?.shell,
				channel?.args,
				channel?.directProcess,
			);
		return {
			...spawnEnvironmentFields(environment, spawnEnvMode(profile?.envMode), loginShell),
			...reportDirectoryField(launchProfile),
		};
	}

	/** The only primitive allowed to emit a SPAWN frame. */
	private sendGuardedSpawn(
		agent: AgentConnection,
		spawnMsg: AgentSpawnMessage,
		quitEpoch = captureQuitFence(this.ctx),
	): QuitFence {
		if (!isQuitFenceCurrent(this.ctx, quitEpoch)) throw new HubQuittingError();
		agent.send(spawnMsg);
		return quitEpoch;
	}

	// ─── Spawn ───────────────────────────────────────────────────────────────

	/**
	 * Send a SPAWN message to an agent and wait for SPAWN_OK or SPAWN_ERR.
	 * On SPAWN_OK: creates the channel in DB and memory, notifies all clients, returns channelId.
	 * On SPAWN_ERR: sends ERROR to client (unless its code is `withheldErrorCode`), returns its code.
	 */
	async sendSpawnAndWait(
		opts: SendSpawnOpts,
	): Promise<{ channelId: string | null; errCode: string | null }> {
		const {
			agent,
			spawnMsg,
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
			withheldErrorCode = undefined,
			resolvedElevated = false,
			resolvedElevationMethod = undefined,
			reuseChannelId = undefined,
		} = opts;
		this.ctx.hubLogger?.log("debug", "channel-lifecycle: sendSpawnAndWait entry", {
			hostId,
			requestId: spawnMsg.requestId,
			shell: spawnMsg.shell === undefined ? undefined : programName(spawnMsg.shell),
			agentConnected: agent.connected,
		});
		if (this.ctx.stoppingAgents.has(hostId)) {
			client.send({
				type: "ERROR",
				code: "HOST_BUSY",
				message: "This host's agent is being stopped.",
				hostId,
				...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
			} satisfies ErrorMessage);
			return { channelId: null, errCode: "HOST_BUSY" };
		}
		if (!this.ctx.metaDal.getHost(hostId)) {
			client.send({
				type: "ERROR",
				code: "HOST_NOT_FOUND",
				message: HOST_NOT_FOUND_MESSAGE,
				hostId,
				...(reuseChannelId !== undefined && { channelId: reuseChannelId }),
			} satisfies ErrorMessage);
			return { channelId: null, errCode: "HOST_NOT_FOUND" };
		}
		let quitEpoch: QuitFence;
		try {
			// The send is the irreversible side effect; fence it immediately before it.
			quitEpoch = this.sendGuardedSpawn(agent, spawnMsg);
		} catch (err) {
			if (err instanceof HubQuittingError) {
				client.send({
					type: "ERROR",
					code: err.code,
					message: err.message,
				} satisfies ErrorMessage);
				return { channelId: null, errCode: err.code };
			}
			throw err;
		}
		this.ctx.hubLogger?.log("debug", "channel-lifecycle: SPAWN sent, awaiting SPAWN_OK", {
			requestId: spawnMsg.requestId,
			timeoutMs: SPAWN_TIMEOUT_MS,
		});

		return new Promise<{ channelId: string | null; errCode: string | null }>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.ctx.pendingRequests.delete(spawnMsg.requestId);
				// Unanswered, the terminal may still start: what the daemon holds is
				// no longer known, and no stop is decided on it (#701).
				agent.daemonInventory = undefined;
				this.awaitInventoryAfterStartTimeout(reuseChannelId);
				// The connection it went over went down meanwhile: the host is away,
				// which says nothing about the terminal (#605).
				const hostStatus = hostAwayDuringSpawn(this.ctx, hostId, agent);
				agent.detail?.note("error", word("SPAWN not answered in time"), {
					requestId: id(spawnMsg.requestId),
				});
				this.ctx.hubLogger?.log("error", "channel-lifecycle: SPAWN_OK timeout", {
					requestId: spawnMsg.requestId,
					timeoutMs: SPAWN_TIMEOUT_MS,
					...(hostStatus !== null && { hostStatus }),
				});
				if (hostStatus !== null) {
					reject(
						new HostUnreachableError(hostId, this.ctx.metaDal.getHost(hostId)?.label, hostStatus),
					);
					return;
				}
				reject(new Error("Agent SPAWN timeout"));
			}, SPAWN_TIMEOUT_MS);

			this.ctx.pendingRequests.set(spawnMsg.requestId, (incoming: ProtocolMessage) => {
				if (!isQuitFenceCurrent(this.ctx, quitEpoch)) {
					clearTimeout(timer);
					this.ctx.pendingRequests.delete(spawnMsg.requestId);
					client.send({
						type: "ERROR",
						code: "HUB_QUITTING",
						message: "Hub is quitting; SPAWN response was discarded",
					} satisfies ErrorMessage);
					resolve({ channelId: null, errCode: "HUB_QUITTING" });
					return;
				}
				this.ctx.hubLogger?.log("debug", "channel-lifecycle: pendingRequest handler fired", {
					msgType: incoming.type,
					requestId: spawnMsg.requestId,
				});
				if (incoming.type === "SPAWN_OK") {
					const spawnOk = incoming as AgentSpawnOkMessage;
					clearTimeout(timer);
					this.ctx.pendingRequests.delete(spawnMsg.requestId);
					this.ctx.hubLogger?.log("debug", "channel-lifecycle: SPAWN_OK received", {
						channelId: spawnOk.channelId,
					});

					const { channelId } = spawnOk;

					// A terminal being brought back keeps its row: its tab, its
					// scrollback and everything else keyed by this id. What it needs
					// is the session it now belongs to, which is a new one whenever
					// the hub has been restarted since it died.
					if (reuseChannelId !== undefined && reuseChannelId === channelId) {
						this.pendingInventoryEnds.delete(channelId);
						if (!this.ctx.metaDal.reviveChannel(channelId, session.id, cols, rows)) {
							// Its row went while the agent started it: a terminal with no
							// row is one no window can list or reach. It is ended there
							// rather than announced (#1118).
							agent.send({ type: "DESTROY", channelId } satisfies DestroyMessage);
							client.send({
								type: "ERROR",
								code: "CHANNEL_NOT_REUSABLE",
								message: "Cannot bring that terminal back: it is not a terminal this hub knows.",
								channelId,
							} satisfies ErrorMessage);
							resolve({ channelId: null, errCode: "CHANNEL_NOT_REUSABLE" });
							return;
						}
						// The row records this start, as a new terminal's does: what the
						// next restart reads, from a window or the hub, starts it the same
						// (#858).
						this.ctx.metaDal.updateChannelConfig(channelId, {
							...(resolvedShell !== undefined ? { shell: resolvedShell } : {}),
							args: resolvedArgs,
							...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
							directProcess: resolvedDirectProcess,
							elevationMethod: resolvedElevated ? (resolvedElevationMethod ?? null) : null,
							launchProfileId: resolvedLaunchProfileId ?? null,
						});
					} else {
						this.ctx.metaDal.createChannel({
							id: channelId,
							sessionId: session.id,
							status: "born",
							...(resolvedShell !== undefined ? { shell: resolvedShell } : {}),
							...(resolvedArgs.length > 0 && { args: resolvedArgs }),
							...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
							cols,
							rows,
							...(resolvedDirectProcess && { directProcess: resolvedDirectProcess }),
							...(resolvedLaunchProfileId !== undefined && {
								launchProfileId: resolvedLaunchProfileId,
							}),
							...(resolvedElevated && { elevated: true }),
							...(resolvedElevationMethod !== undefined && {
								elevationMethod: resolvedElevationMethod,
							}),
						});
					}

					this.ctx.channels.set(channelId, {
						sessionId: session.id,
						hostId,
						status: "live",
						clients: new Set([clientId]),
						// None when none was resolved: the SPAWN named none either, and
						// a respawn must not name the hub's own SHELL (#583).
						...(resolvedShell !== undefined && { shell: resolvedShell }),
						...(resolvedArgs.length > 0 && { args: resolvedArgs }),
						...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
						cols,
						rows,
						...(resolvedDirectProcess && { directProcess: resolvedDirectProcess }),
						dynamicTitle: null,
						processTitle: null,
						displayTitle: DEFAULT_CHANNEL_NAME,
						startedAt: this.startedNow(),
					});
					this.ctx.metaDal.updateChannelStatus(channelId, "live");
					this.ctx.scheduler.trackChannel(channelId);
					this.ctx.chunker.trackChannel(channelId);
					// A new workload: recorded from its first output when its profile says so (#80).
					this.startRecordingIfAsked(channelId, hostId, cols, rows);
					client.attachedChannels.add(channelId);
					this.broadcaster.reactivateDetachedSession(hostId);

					const channelStateMsg: ChannelStateMessage = {
						type: "CHANNEL_STATE",
						channelId,
						sessionId: session.id,
						status: "live",
					};
					this.broadcaster.broadcastToAllClients(channelStateMsg);

					// Broadcast CHANNEL_CREATED to all clients so observers (clients
					// not involved in this spawn) learn about the new channel without
					// having to call fetchChannels.  The spawning client deduplicates
					// via handleChannelCreated's guard (no-op if channelId already
					// present) and via fetchChannels' own channel-list check on resolve.
					const dbChannel = this.ctx.metaDal.getChannel(channelId);
					const now = dbChannel?.createdAt ?? new Date().toISOString();
					// Use the same resolution path as GET /api/channels so observers
					// and late-fetchers see an identical displayTitle (not hardcoded).
					const resolvedDisplayTitle = this.broadcaster.resolveDisplayTitle(channelId);
					const channelCreatedMsg: ChannelCreatedMessage = {
						type: "CHANNEL_CREATED",
						hostId,
						channelId,
						sessionId: session.id,
						...(resolvedShell !== undefined && { shell: resolvedShell }),
						...(resolvedArgs.length > 0 && { args: resolvedArgs }),
						...(resolvedCwd !== undefined && { cwd: resolvedCwd }),
						cols,
						rows,
						status: "live",
						displayTitle: resolvedDisplayTitle,
						createdAt: now,
						updatedAt: dbChannel?.updatedAt ?? now,
					};
					this.broadcaster.broadcastChannelCreated(channelCreatedMsg);

					const response: UiSpawnOkMessage = {
						type: "SPAWN_OK",
						channelId,
						hostId,
						sessionId: session.id,
						adaptsInput: agentAdaptsInput(this.ctx.agents, hostId),
						streamsPaste: agentStreamsPaste(this.ctx.agents, hostId),
					};
					client.send(response);
					resolve({ channelId, errCode: null });
				} else if (incoming.type === "SPAWN_ERR") {
					const spawnErr = incoming as AgentSpawnErrMessage;
					clearTimeout(timer);
					this.ctx.pendingRequests.delete(spawnMsg.requestId);
					this.ctx.hubLogger?.log("warn", "channel-lifecycle: SPAWN_ERR received", {
						code: spawnErr.code,
						message: spawnErr.message,
					});

					if (spawnErr.code !== withheldErrorCode) {
						const errorMsg: ErrorMessage = {
							type: "ERROR",
							code: spawnErr.code,
							message: spawnErr.message,
						};
						client.send(errorMsg);
					}
					resolve({ channelId: null, errCode: spawnErr.code });
				}
			});
		});
	}

	// ─── Destroy ─────────────────────────────────────────────────────────────

	/**
	 * Destroy a single channel: send DESTROY to the agent, mark dead in DB,
	 * untrack from scheduler/chunker, and remove from in-memory map.
	 * Returns true if the channel was found and destroyed.
	 *
	 * The end is said to be a kill, so that no pane over it brings it back or
	 * closes on it, now or when it finds it later (#580, #592). The agent's
	 * CHANNEL_EXIT that follows finds the channel forgotten and is not reported
	 * again.
	 */
	destroyChannel(channelId: string): boolean {
		this.pendingRestarts.delete(channelId);
		const ch = this.ctx.channels.get(channelId);
		if (!ch) return false;
		this.clearElevationForChannel(channelId);

		const agent = this.ctx.agents.get(ch.hostId);
		if (agent?.connected) {
			agent.send({ type: "DESTROY", channelId } as DestroyMessage);
		}

		// The recording ends first: the status write below can throw (#80).
		this.ctx.recorder?.endChannel(channelId, "killed");
		this.broadcaster.updateChannelStatus(channelId, ch.sessionId, "dead", undefined, "killed");
		this.pendingInventoryEnds.delete(channelId);

		this.ctx.scheduler.untrackChannel(channelId);
		this.ctx.chunker.untrackChannel(channelId);
		this.ctx.channels.delete(channelId);
		this.agentMayBeIdle(ch.hostId);

		return true;
	}

	retireChannel(channelId: string, sessionId: string): void {
		const hostId = this.ctx.channels.get(channelId)?.hostId;
		this.clearElevationForChannel(channelId);
		this.ctx.recorder?.endChannel(channelId, "gone");
		this.broadcaster.updateChannelStatus(channelId, sessionId, "dead");
		this.pendingInventoryEnds.delete(channelId);
		this.forgetChannel(channelId);
		if (hostId !== undefined) this.agentMayBeIdle(hostId);
	}

	/**
	 * End every terminal this hub holds on a host whose agent it has just
	 * stopped on request, and forget them (#599).
	 *
	 * The stop tears them down, and nobody aimed at any of them: each ends
	 * `stopped`. A pane over one leaves it be rather than race the replacement
	 * (#580), and one that finds it ended later follows its setting (#592).
	 * This is said here, as the stop is confirmed, because a daemon's own
	 * reports of those ends do not reach the hub: its connection goes first.
	 * Left to them, the terminals stayed live until a later reconnect found
	 * them unknown, and ended them with no reason at all.
	 *
	 * One whose end did arrive, `stopped` already, is only forgotten.
	 */
	endChannelsOfStoppedAgent(hostId: string): void {
		this.cancelRestartsOfHost(hostId);
		this.endRecordingsOfHost(hostId);
		for (const [channelId, ch] of this.ctx.channels.entries()) {
			if (ch.hostId !== hostId) continue;
			if (ch.status !== "dead") {
				this.broadcaster.updateChannelStatus(channelId, ch.sessionId, "dead", undefined, "stopped");
			} else {
				this.preferExplicitInventoryEnd(channelId, "stopped");
			}
			this.clearElevationForChannel(channelId);
			this.forgetChannel(channelId);
		}
	}

	// ─── Answers about terminals, and the starts they predate (#599) ─────────

	/**
	 * Note the moment a question about its terminals is put to an agent, just
	 * before it is sent, and return it: what the answer says is about the
	 * terminals as they were then.
	 */
	askingAgent(): number {
		return ++this.ctx.channelClock;
	}

	/** The reading a terminal that has just started is stamped with. */
	private startedNow(): number {
		return ++this.ctx.channelClock;
	}

	/**
	 * Whether an answer to a question asked at `askedAt` still speaks of the
	 * terminal this hub tracks under `channelId`.
	 *
	 * Not when nothing is tracked there: someone else has judged it already.
	 * Not when it started after the question: a daemon asked before a respawn
	 * reports the id unknown, and the shell that answers to it now is running.
	 * Not while a start of it is under way, which the start claims (#592):
	 * that start's own answer decides.
	 *
	 * A pane that saw its terminal end and brought it back had the new shell
	 * declared dead by the answer to a question asked before it existed; the
	 * shell ran on out of reach, and the agent refused every Restart, since
	 * it held that id.
	 */
	answerStillApplies(channelId: string, askedAt: number): boolean {
		const current = this.ctx.channels.get(channelId);
		if (current === undefined) return false;
		if (this.ctx.startingChannels.has(channelId)) return false;
		return (current.startedAt ?? 0) <= askedAt;
	}

	/** A host's terminals end or are forgotten: the restarts waiting on it are over (#1168). */
	private cancelRestartsOfHost(hostId: string): void {
		for (const [channelId, pending] of this.pendingRestarts) {
			if (pending.hostId === hostId) this.pendingRestarts.delete(channelId);
		}
	}

	/**
	 * Take a terminal out of everything that speaks to a running one: the clients
	 * that hold it, the snapshot timer, the chunker, and the map of what this hub
	 * believes is alive. Saying a channel is dead is not the same as forgetting
	 * it, and one left in that map is read by the rest of the hub as a terminal
	 * still running — its snapshot timer keeps asking an agent that has never
	 * heard of it, and a SPAWN that names it to bring it back is refused.
	 */
	/**
	 * End the recordings of every terminal of a host about to be forgotten,
	 * before the status writes that can throw and stop the loop over them (#80).
	 */
	private endRecordingsOfHost(hostId: string): void {
		for (const [channelId, ch] of this.ctx.channels) {
			if (ch.hostId === hostId) this.ctx.recorder?.endChannel(channelId, "gone");
		}
	}

	forgetChannel(channelId: string): void {
		this.ctx.recorder?.endChannel(channelId, "gone");
		const ch = this.ctx.channels.get(channelId);
		if (ch) {
			for (const clientId of ch.clients) {
				this.ctx.clients.get(clientId)?.attachedChannels.delete(channelId);
			}
		}
		this.ctx.scheduler.untrackChannel(channelId);
		this.ctx.chunker.untrackChannel(channelId);
		this.ctx.channels.delete(channelId);
	}

	// ─── Restart ─────────────────────────────────────────────────────────────

	/**
	 * Restart a channel: destroy the current PTY and respawn with the same config.
	 * Returns true on success.
	 */
	async restartChannel(channelId: string, requestingClientId?: string): Promise<boolean> {
		try {
			captureQuitFence(this.ctx);
		} catch (err) {
			if (err instanceof HubQuittingError) return false;
			throw err;
		}
		const info = this.ctx.metaDal.getChannelWithHost(channelId);
		if (!info) return false;

		const { channel, hostId } = info;
		const ch = this.ctx.channels.get(channelId);

		const pending = { hostId };
		this.pendingRestarts.set(channelId, pending);
		try {
			return await this.restartPending(channelId, channel, hostId, ch, requestingClientId);
		} finally {
			if (this.pendingRestarts.get(channelId) === pending) this.pendingRestarts.delete(channelId);
		}
	}

	private async restartPending(
		channelId: string,
		channel: Channel,
		hostId: string,
		ch: ChannelState | undefined,
		requestingClientId: string | undefined,
	): Promise<boolean> {
		const live = this.ctx.agents.get(hostId);
		if (!live?.connected || !ch || ch.status === "dead") {
			return await this.startAgain(channelId, channel, hostId, ch, requestingClientId);
		}
		live.send({ type: "DESTROY", channelId } as DestroyMessage);
		// The run being replaced: its recording ends now, before its exit (#80).
		this.ctx.recorder?.endChannel(channelId, "restarted");
		// From this DESTROY until the restart settles, the exit of the run it
		// ends is held (#1113): it is that run's end only if nothing replaces
		// it. Every way out of the restart ends the hold.
		const hold: RestartHold = { entry: ch, exit: undefined };
		this.restartHolds.set(channelId, hold);
		try {
			return await this.startAgain(channelId, channel, hostId, ch, requestingClientId);
		} finally {
			this.settleRestartHold(channelId, hold, hostId);
		}
	}

	/** A restart, once the DESTROY of its live run, if it had one, is sent. */
	private async startAgain(
		channelId: string,
		channel: Channel,
		hostId: string,
		ch: ChannelState | undefined,
		requestingClientId: string | undefined,
	): Promise<boolean> {
		let agent = this.ctx.agents.get(hostId);
		let sessionEntry = this.ctx.sessions.get(hostId);

		// If agent not connected, try to reconnect (SSH hosts need a fresh connection)
		if (!agent?.connected && this.onReconnectAgent) {
			const reconnected = await this.onReconnectAgent(hostId);
			if (!reconnected) return false;
			// Refresh references after reconnection
			sessionEntry = this.ctx.sessions.get(hostId);
		}

		if (!sessionEntry || (sessionEntry.status !== "active" && sessionEntry.status !== "detached"))
			return false;
		agent = this.ctx.agents.get(hostId);
		if (!agent?.connected) return false;

		// A terminal with no shell of its own is sent none, as a new one is: its
		// agent starts its user's default shell. It was sent "/bin/sh", which the
		// database made up for it, or else the hub's own SHELL, a shell on the
		// hub's machine (#583).
		const shell = channel.shell;
		const args = channel.args ?? [];
		// A terminal with no directory of its own is sent none, as a new one is:
		// the agent starts it in the home of the user it runs as. The hub's own
		// HOME names a directory on the hub's machine, and a Windows hub has
		// none, which sent every restarted remote terminal to "/" (#581).
		const cwd = channel.cwd;
		const cols = channel.cols;
		const rows = channel.rows;

		// ── Elevated restart ─────────────────────────────────────────────────
		if (channel.elevated && channel.elevationMethod) {
			const method = channel.elevationMethod as ElevationMethod;

			const elevCfg = this._resolveElevationConfig(
				this.ctx.metaDal.getHost(hostId)?.customCommand,
				method,
			);
			if ("validationError" in elevCfg) {
				this.ctx.hubLogger?.log(
					"warn",
					"channel-lifecycle: restartChannel invalid elevation config",
					{ hostId, message: elevCfg.validationError.message },
				);
				return false;
			}
			const { customCommand } = elevCfg;

			const baseElevatedSpawn: AgentSpawnMessage = {
				type: "SPAWN",
				requestId: generateId(),
				channelId,
				...(shell !== undefined && { shell }),
				...(args.length > 0 && { args }),
				...(cwd !== undefined && { cwd }),
				...(channel.directProcess === true && { directProcess: true }),
				...this.restartEnv(channelId, hostId),
				cols,
				rows,
				elevated: true,
				elevationMethod: method,
				...(customCommand !== undefined && { customCommand }),
			};

			// Find a client to prompt
			let promptClient: WsClient | undefined;
			if (requestingClientId) {
				promptClient = this.ctx.clients.get(requestingClientId);
			}
			if (!promptClient) {
				const attachedClientId =
					ch?.clients && ch.clients.size > 0 ? [...ch.clients][0] : undefined;
				promptClient = attachedClientId ? this.ctx.clients.get(attachedClientId) : undefined;
			}
			if (!promptClient) {
				// No client for prompting — try cache or passwordless only
				// Scan for any valid cache entry for this host (composite key ${hostId}:*)
				let cached: { secret: string; expiresAt: number } | undefined;
				for (const [key, val] of this.ctx.elevationCache) {
					if (key.startsWith(`${hostId}:`) && val.expiresAt > Date.now()) {
						cached = val;
						break;
					}
				}
				if (cached) {
					const spawnWithSecret: AgentSpawnMessage = {
						...baseElevatedSpawn,
						requestId: generateId(),
						elevationSecret: cached.secret,
					};
					return await this.restartSendAndWait(
						agent,
						spawnWithSecret,
						channelId,
						channel,
						hostId,
						sessionEntry,
						ch,
						shell,
						args,
						cwd,
						cols,
						rows,
						channel.directProcess,
					);
				}
				return await this.restartSendAndWait(
					agent,
					baseElevatedSpawn,
					channelId,
					channel,
					hostId,
					sessionEntry,
					ch,
					shell,
					args,
					cwd,
					cols,
					rows,
					channel.directProcess,
				);
			}

			// Cache hit — SEC-004: composite key ${hostId}:${clientId}
			const cacheKey = `${hostId}:${promptClient.id}`;
			const cached = this.ctx.elevationCache.get(cacheKey);
			if (cached && cached.expiresAt > Date.now()) {
				const spawnWithSecret: AgentSpawnMessage = {
					...baseElevatedSpawn,
					requestId: generateId(),
					elevationSecret: cached.secret,
				};
				return await this.restartSendAndWait(
					agent,
					spawnWithSecret,
					channelId,
					channel,
					hostId,
					sessionEntry,
					ch,
					shell,
					args,
					cwd,
					cols,
					rows,
					channel.directProcess,
				);
			}

			// Cache miss — try passwordless first
			const firstResult = await this.sendRestartSpawn(agent, baseElevatedSpawn, hostId, (newId) =>
				this.applyRestartState(
					newId,
					channelId,
					channel,
					hostId,
					sessionEntry,
					ch,
					shell,
					args,
					cwd,
					cols,
					rows,
					channel.directProcess,
				),
			);
			if (firstResult.ok && firstResult.channelId !== null) return true;

			if (firstResult.errCode !== "ELEVATION_PASSWORD_REQUIRED") {
				return false;
			}
			// Deleted or its session closed meanwhile (#1168): no password is asked.
			if (!this.pendingRestarts.has(channelId)) return false;

			// Prompt user
			const promptFn = this._buildPromptAuth(promptClient, {
				hostId,
				sessionId: sessionEntry.id,
				owner: "channel-restart",
				operationId: channelId,
				channelId,
			});
			const host = this.ctx.metaDal.getHost(hostId);
			const hostname = host?.sshHost ?? host?.label ?? hostId;
			const secret = await promptFn(
				hostId,
				"elevation",
				`Enter password for elevated shell on ${hostname}`,
			);
			// Deleted or its session closed while the prompt was open (#1168): no
			// shell is started for it, and the password is not kept.
			if (!this.pendingRestarts.has(channelId)) return false;
			if (secret === null) {
				promptClient.send({
					type: "ERROR",
					code: "ELEVATION_CANCELLED",
					message: "Elevation cancelled by user",
				} as ErrorMessage);
				return false;
			}

			this.ctx.elevationCache.set(`${hostId}:${promptClient.id}`, {
				secret,
				expiresAt: Date.now() + 900_000,
			});

			const retrySpawn: AgentSpawnMessage = {
				...baseElevatedSpawn,
				requestId: generateId(),
				elevationSecret: secret,
			};
			return await this.restartSendAndWait(
				agent,
				retrySpawn,
				channelId,
				channel,
				hostId,
				sessionEntry,
				ch,
				shell,
				args,
				cwd,
				cols,
				rows,
				channel.directProcess,
			);
		}

		// ── Non-elevated restart ─────────────────────────────────────────────
		const requestId = generateId();
		const restartSpawn: AgentSpawnMessage = {
			type: "SPAWN",
			requestId,
			channelId,
			...(shell !== undefined && { shell }),
			...(args.length > 0 && { args }),
			...(cwd !== undefined && { cwd }),
			// As a new terminal's SPAWN says it (#858).
			...(channel.directProcess === true && { directProcess: true }),
			...this.restartEnv(channelId, hostId),
			cols,
			rows,
		};

		const restartResult = await this.sendRestartSpawn(agent, restartSpawn, hostId, (newId) =>
			this.applyRestartState(
				newId,
				channelId,
				channel,
				hostId,
				sessionEntry,
				ch,
				shell,
				args,
				cwd,
				cols,
				rows,
				channel.directProcess,
			),
		);
		return restartResult.ok && restartResult.channelId !== null;
	}

	/**
	 * Send SPAWN and wait for SPAWN_OK/ERR, applying restart state on success.
	 */
	async restartSendAndWait(
		agent: AgentConnection,
		spawnMsg: AgentSpawnMessage,
		channelId: string,
		sourceChannel: Channel,
		hostId: string,
		sessionEntry: { id: string; status: string },
		ch: ChannelState | undefined,
		shell: string | undefined,
		args: string[],
		cwd: string | undefined,
		cols: number,
		rows: number,
		directProcess?: boolean,
	): Promise<boolean> {
		const result = await this.sendRestartSpawn(agent, spawnMsg, hostId, (newId) =>
			this.applyRestartState(
				newId,
				channelId,
				sourceChannel,
				hostId,
				sessionEntry,
				ch,
				shell,
				args,
				cwd,
				cols,
				rows,
				directProcess,
			),
		);
		return result.ok && result.channelId !== null;
	}

	/**
	 * Send a restart's SPAWN and wait for its answer. `started` records the new
	 * run as the SPAWN_OK is handled, before the frames read with it: a program
	 * that ends at once has its CHANNEL_EXIT in the same read, and that exit is
	 * the new run's end (#1089). Recorded after the await instead, the exit was
	 * read against the previous run and the terminal then marked live.
	 */
	private async sendRestartSpawn(
		agent: AgentConnection,
		spawnMsg: AgentSpawnMessage,
		hostId: string,
		started: (channelId: string) => void,
	): Promise<RestartSpawnResult> {
		if (this.ctx.stoppingAgents.has(hostId)) {
			return { ok: false, channelId: null, errCode: "HOST_BUSY" };
		}
		if (!this.ctx.metaDal.getHost(hostId)) {
			return { ok: false, channelId: null, errCode: "HOST_NOT_FOUND" };
		}
		let quitEpoch: QuitFence;
		try {
			quitEpoch = this.sendGuardedSpawn(agent, spawnMsg);
		} catch (err) {
			if (err instanceof HubQuittingError) {
				return { ok: false, channelId: null, errCode: err.code };
			}
			throw err;
		}
		return new Promise<RestartSpawnResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.ctx.pendingRequests.delete(spawnMsg.requestId);
				// Unanswered, the replacement may still start (#701).
				agent.daemonInventory = undefined;
				this.awaitInventoryAfterStartTimeout(spawnMsg.channelId);
				resolve({ ok: false, channelId: null, errCode: null });
			}, SPAWN_TIMEOUT_MS);

			this.ctx.pendingRequests.set(spawnMsg.requestId, (incoming: ProtocolMessage) => {
				clearTimeout(timer);
				this.ctx.pendingRequests.delete(spawnMsg.requestId);
				// The boundary of the restart's hold, whatever happens next (#1113):
				// a SPAWN_OK says a new workload holds the id even when the hub is
				// quitting, and a throw while recording it is the restart's error,
				// not a failure to replace the run.
				if (incoming.type === "SPAWN_OK" && spawnMsg.channelId !== undefined) {
					try {
						this.newRunStarted(spawnMsg.channelId);
					} catch (err) {
						reject(err);
						return;
					}
				}
				if (!isQuitFenceCurrent(this.ctx, quitEpoch)) {
					resolve({ ok: false, channelId: null, errCode: "HUB_QUITTING" });
					return;
				}
				if (incoming.type === "SPAWN_OK") {
					const { channelId } = incoming as AgentSpawnOkMessage;
					// Deleted, or its session closed, while this restart waited
					// (#1168): the shell that answered has no terminal to live in.
					// The agent keeps it running under its id until told otherwise.
					if (spawnMsg.channelId !== undefined && !this.pendingRestarts.has(spawnMsg.channelId)) {
						try {
							agent.send({ type: "DESTROY", channelId } as DestroyMessage);
						} catch (err) {
							// A connection already closed: the restart's caller gets it.
							reject(err);
							return;
						}
						resolve({ ok: false, channelId: null, errCode: "CHANNEL_GONE" });
						return;
					}
					try {
						started(channelId);
					} catch (err) {
						// The restart's caller gets it, as it did when this ran there.
						reject(err);
						return;
					}
					resolve({ ok: true, channelId, errCode: null });
				} else if (incoming.type === "SPAWN_ERR") {
					resolve({
						ok: false,
						channelId: null,
						errCode: (incoming as AgentSpawnErrMessage).code,
					});
				} else {
					resolve({ ok: false, channelId: null, errCode: null });
				}
			});
		});
	}

	/**
	 * Update in-memory + DB state after a successful restart SPAWN_OK.
	 */
	applyRestartState(
		channelId: string,
		previousChannelId: string,
		sourceChannel: Channel,
		hostId: string,
		sessionEntry: { id: string; status: string },
		ch: ChannelState | undefined,
		shell: string | undefined,
		args: string[],
		cwd: string | undefined,
		cols: number,
		rows: number,
		directProcess?: boolean,
	): void {
		// A SPAWN_OK received after quit must never recreate channel state.
		captureQuitFence(this.ctx);
		this.pendingInventoryEnds.delete(channelId);
		const clients = ch?.clients ?? new Set<string>();
		const channelIdChanged = channelId !== previousChannelId;

		if (channelIdChanged) {
			// Ended as a restart before the retire would end it as gone (#80).
			this.ctx.recorder?.endChannel(previousChannelId, "restarted");
			this.retireChannel(previousChannelId, sessionEntry.id);
			for (const clientId of clients) {
				const client = this.ctx.clients.get(clientId);
				client?.attachedChannels.delete(previousChannelId);
				client?.attachedChannels.add(channelId);
			}

			if (this.ctx.metaDal.getChannel(channelId) === undefined) {
				this.ctx.metaDal.createChannel({
					id: channelId,
					sessionId: sessionEntry.id,
					status: "born",
					...(shell !== undefined && { shell }),
					...(args.length > 0 && { args }),
					...(cwd !== undefined && { cwd }),
					cols,
					rows,
					...(sourceChannel.title !== undefined && { title: sourceChannel.title }),
					...(directProcess && { directProcess: true }),
					...(sourceChannel.launchProfileId !== undefined && {
						launchProfileId: sourceChannel.launchProfileId,
					}),
					...(sourceChannel.elevated && { elevated: true }),
					...(sourceChannel.elevationMethod !== undefined && {
						elevationMethod: sourceChannel.elevationMethod,
					}),
				});
			}
		}

		// A new workload under the same id: the previous run's recording ends
		// here, before its entry is replaced, so its title is that run's (#80).
		this.ctx.recorder?.endChannel(channelId, "restarted");
		this.ctx.metaDal.updateChannelStatus(channelId, "live");
		// The new shell has set no title yet: nothing of the replaced one's is
		// stored, or written 100 ms from now (#1171).
		this.broadcaster.clearTitleDebounce(channelId);
		this.broadcaster.clearProcessTitleDebounce(channelId);
		this.ctx.metaDal.clearRunTitles(channelId);
		this.ctx.channels.set(channelId, {
			sessionId: sessionEntry.id,
			hostId,
			status: "live",
			clients,
			...(shell !== undefined && { shell }),
			...(args.length > 0 && { args }),
			...(cwd !== undefined && { cwd }),
			cols,
			rows,
			...(directProcess && { directProcess: true }),
			dynamicTitle: null,
			processTitle: null,
			displayTitle: DEFAULT_CHANNEL_NAME,
			startedAt: this.startedNow(),
		});
		this.ctx.scheduler.trackChannel(channelId);
		this.ctx.chunker.trackChannel(channelId);
		this.startRecordingIfAsked(channelId, hostId, cols, rows);

		if (channelIdChanged) {
			const dbChannel = this.ctx.metaDal.getChannel(channelId);
			const now = dbChannel?.createdAt ?? new Date().toISOString();
			this.broadcaster.broadcastChannelCreated({
				type: "CHANNEL_CREATED",
				hostId,
				channelId,
				sessionId: sessionEntry.id,
				...(shell !== undefined && { shell }),
				...(args.length > 0 && { args }),
				...(cwd !== undefined && { cwd }),
				cols,
				rows,
				status: "live",
				displayTitle: this.broadcaster.resolveDisplayTitle(channelId),
				createdAt: now,
				updatedAt: dbChannel?.updatedAt ?? now,
			});
		}

		const channelStateMsg: ChannelStateMessage = {
			type: "CHANNEL_STATE",
			channelId,
			sessionId: sessionEntry.id,
			status: "live",
		};
		this.broadcaster.broadcastToAllClients(channelStateMsg);

		this.broadcaster.reactivateDetachedSession(hostId);
	}

	// ─── Session close ────────────────────────────────────────────────────────

	/**
	 * End a host's session and every terminal in it.
	 *
	 * `endReason` is for a caller closing it on purpose: its terminals' ends
	 * then say so (#580). Without one, the session is closing under the hub (its
	 * agent went, its connection failed), and those ends are the host's.
	 */
	closeSession(hostId: string, sessionId: string, endReason?: ChannelEndReason): void {
		this.clearElevationForSession(sessionId);

		// Cancel any pending reconnect timer for this host
		const pendingTimer = this.ctx.reconnectTimers.get(hostId);
		if (pendingTimer !== undefined) {
			clearTimeout(pendingTimer);
			this.ctx.reconnectTimers.delete(hostId);
		}
		// Abort any in-flight reconnect start() so it cannot wire/store the agent
		// after the session is already closed (invariant 10).
		const reconnectAc = this.ctx.reconnectAbortControllers.get(hostId);
		if (reconnectAc !== undefined) {
			reconnectAc.abort();
			this.ctx.reconnectAbortControllers.delete(hostId);
		}
		// Every channel of this host goes, whatever state it is in. A channel left
		// in the live map is a terminal the hub believes is running: its snapshot
		// timer keeps asking an agent that no longer knows it, every five seconds
		// for as long as the hub lives, and a spawn that names it to bring it back
		// is refused because "it is still running". One already marked dead is the
		// one most likely to be in both traps, so it is the last thing to skip.
		this.cancelRestartsOfHost(hostId);
		this.endRecordingsOfHost(hostId);
		for (const [channelId, ch] of this.ctx.channels.entries()) {
			if (ch.hostId !== hostId) continue;
			if (ch.status !== "dead") {
				this.broadcaster.updateChannelStatus(channelId, sessionId, "dead", undefined, endReason);
			} else if (endReason !== undefined) {
				this.preferExplicitInventoryEnd(channelId, endReason);
			}
			this.forgetChannel(channelId);
		}
		this.broadcaster.updateSessionStatus(hostId, sessionId, "closed");
		this.ctx.sessions.delete(hostId);
	}

	// ─── Spool helpers ────────────────────────────────────────────────────────

	/**
	 * What an ATTACH_OK may carry after its snapshot.
	 *
	 * The desktop transport caps one hub message at 512 KiB on purpose, so that
	 * a webview which is slow to drain cannot be flooded. A tail built from the
	 * spool ignored that: a channel with a long history produced a 6 MB message,
	 * the socket refused it, and the whole connection went down — taking every
	 * pane's attach with it, each stuck on "Connecting…" for ever.
	 *
	 * Output that does not fit is not sent at all: a stream cut anywhere but a
	 * boundary leaves the emulator in a state nobody chose. The snapshot goes
	 * alone, said `truncated`; a bounded answer beats a dead connection.
	 */
	private static readonly MAX_ATTACH_TAIL_BYTES = 128 * 1024;

	/**
	 * The largest stored snapshot an answer read from the spool carries, an
	 * ended terminal's (#927) or a cached ATTACH_OK (#1004).
	 * With the tail's 128 KiB, the answer stays under the 512 KiB the desktop
	 * takes in one message; a snapshot stores more than MessagePack sends, since
	 * JSON escapes every control byte. A dead terminal's snapshot never changes:
	 * one too large would drop the desktop's connection at every attach of its
	 * pane, again after every reconnect, for as long as the spool keeps it.
	 */
	private static readonly MAX_ENDED_SNAPSHOT_BYTES = 256 * 1024;

	/** Output rows whose sizes one step of a read from the spool looks at. */
	private static readonly ENDED_WALK_ROWS = 512;

	/**
	 * A cached ATTACH_OK's screen (#1004): the newest snapshot and the output
	 * stored after it, what the chunker still holds included, under the rules
	 * of an ended terminal's (`readScreen`). With no snapshot stored, nothing:
	 * the pane keeps the screen it has when an answer has none, and a stream
	 * from its first seq would be drawn over it.
	 */
	buildAttachPayload(channelId: string): {
		snapshot: UiAttachOkMessage["snapshot"];
		tail: Uint8Array[];
		truncated: boolean;
	} {
		// What the chunker still holds is output the hub has received: a pane
		// drops the OUTPUT it hears while its ATTACH waits, so an answer read
		// from the spool before that output is stored would lose it (#956).
		// A write that fails leaves the answer to what is stored, as before:
		// the pane still gets one. Logged as `storeSnapshot` logs, by code.
		try {
			this.ctx.chunker.flush(channelId);
		} catch (err) {
			this.ctx.hubLogger?.log("warn", "channel-lifecycle: output not stored before attach", {
				channelId,
				code: (err as { code?: unknown } | null)?.code ?? "unknown",
			});
		}
		const screen = this.readScreen(channelId, false);
		return {
			snapshot: screen.snapshot as UiAttachOkMessage["snapshot"],
			tail: screen.tail,
			truncated: screen.truncated === true,
		};
	}

	/**
	 * What an ended terminal last printed, for the CHANNEL_DEAD that answers an
	 * ATTACH (#927), at `size`, the terminal's last: `readScreen`, and with no
	 * snapshot, all the output from the stream's first seq.
	 */
	buildEndedOutput(channelId: string, size: { cols: number; rows: number }): EndedOutput {
		return { ...this.readScreen(channelId, true), ...size };
	}

	/**
	 * The newest snapshot and the output stored after it, as an answer read from
	 * the spool carries them; with no snapshot, the whole stream from its first
	 * seq when `streamWithoutSnapshot`, else nothing.
	 *
	 * Only what continues where it starts is sent: output after a snapshot is
	 * numbered from the snapshot's seq + 1, and a stream from 1, and the GC
	 * deletes a channel's rows from its lowest seq up, so a missing seq is
	 * output the GC took. A fragment would be drawn on a screen it was not
	 * written for, so the snapshot goes alone, said `truncated`, or nothing
	 * does. The same holds past `MAX_ATTACH_TAIL_BYTES`. A snapshot stored over
	 * `MAX_ENDED_SNAPSHOT_BYTES` is not sent either, said `truncated`, and one
	 * that cannot be read sends nothing.
	 *
	 * Sizes are read before data, and the walk stops at the bound: every attach
	 * of a pane makes this read, and its cost must follow what it may send, not
	 * what the channel stores.
	 */
	private readScreen(
		channelId: string,
		streamWithoutSnapshot: boolean,
	): { snapshot: SnapshotData | null; tail: Uint8Array[]; truncated?: true } {
		const spool = this.ctx.spoolDal;
		const nothing = { snapshot: null, tail: [] };
		let snapshot: SnapshotData | null = null;
		let start = 0;
		const newest = spool.getNewestSnapshotRef(channelId);
		if (newest !== undefined) {
			if (newest.bytes > ChannelLifecycleManager.MAX_ENDED_SNAPSHOT_BYTES) {
				return { ...nothing, truncated: true };
			}
			const chunk = spool.getChunk(newest.id);
			if (chunk === undefined) return nothing;
			try {
				snapshot = JSON.parse(chunk.dataBlob.toString("utf8")) as SnapshotData;
			} catch {
				// Output after a screen that cannot be read is a fragment too.
				return nothing;
			}
			start = newest.seq;
		} else if (!streamWithoutSnapshot || spool.getMinSeq(channelId) !== 1) {
			// No snapshot, and no stream asked for; or no row, or a stream whose
			// start the GC already took.
			return nothing;
		}

		let total = 0;
		let last = start;
		for (;;) {
			const rows = spool.listOutputSizesAfter(
				channelId,
				last,
				ChannelLifecycleManager.ENDED_WALK_ROWS,
			);
			for (const row of rows) {
				total += row.bytes;
				if (row.seq !== last + 1 || total > ChannelLifecycleManager.MAX_ATTACH_TAIL_BYTES) {
					return { snapshot, tail: [], truncated: true };
				}
				last = row.seq;
			}
			if (rows.length < ChannelLifecycleManager.ENDED_WALK_ROWS) break;
		}
		if (last === start) return { snapshot, tail: [] };
		// One element: MessagePack frames each, and many small chunks would
		// weigh up to three times their bytes.
		return { snapshot, tail: [new Uint8Array(spool.readOutput(channelId, start, last))] };
	}

	/**
	 * Store `snapshot` as the channel's newest, after the output it holds.
	 *
	 * The spool is numbered by the hub alone: the agent's `last_seq` counts its
	 * own reads, another space (#457, #931). The snapshot takes the seq after
	 * every one the chunker has used, those the GC has since deleted included,
	 * and the output after it goes on from there: an ended terminal's output
	 * must follow its snapshot without a gap (`buildEndedOutput`).
	 *
	 * It is called while a read from the agent is handled, so it never throws:
	 * a storage error is logged, and nothing after the failing write is stored.
	 * What was committed stays, the chunker's new start included, so a later
	 * flush never reuses the snapshot's seq.
	 */
	storeSnapshot(channelId: string, snapshot: unknown): string | undefined {
		if (!this.ctx.channels.has(channelId)) return;
		try {
			const dataBlob = Buffer.from(JSON.stringify(snapshot));
			this.ctx.chunker.flush(channelId);
			const snapshotSeq = Math.max(
				this.ctx.chunker.getNextSeq(channelId),
				this.ctx.spoolDal.getMaxSeq(channelId) + 1,
			);
			// Replaces the channel's previous snapshot: nothing reads an older one (#726).
			const chunkId = this.ctx.spoolDal.insertSnapshot({
				channelId,
				seq: snapshotSeq,
				dataBlob,
				uncompressedLen: dataBlob.length,
			});
			this.ctx.chunker.bumpSeq(channelId, snapshotSeq + 1);
			this.ctx.metaDal.updateCacheIndex(channelId, chunkId, snapshotSeq - 1);
			return chunkId;
		} catch (err) {
			// The id and the error's code only. Not the screen, which is what the
			// terminal shows, nor the error's message, which can quote what SQLite
			// read: as an ended terminal's spool read logs it (#927).
			this.ctx.hubLogger?.log("warn", "channel-lifecycle: snapshot not stored", {
				channelId,
				code: (err as { code?: unknown } | null)?.code ?? "unknown",
			});
			return undefined;
		}
	}

	/**
	 * Take the final screen a terminal's CHANNEL_EXIT carries (#933), before
	 * its end is recorded.
	 *
	 * When the last output the spool answers with is complete (no gap, at most
	 * `MAX_ATTACH_TAIL_BYTES` after the newest snapshot, or a whole stream from
	 * its first seq) and the screen's redraw still fits beside it, the redraw
	 * goes after that output: the answer keeps what scrolled off and ends on the
	 * exact screen, whichever run the snapshot before it was taken in. Otherwise
	 * the screen becomes the newest snapshot. A screen whose JSON would exceed
	 * `MAX_ENDED_SNAPSHOT_BYTES` is never sent to a pane, so it is not taken.
	 *
	 * It never throws: the end is reported whatever happens here. A storage
	 * error is logged by code, and nothing after it is done.
	 */
	takeFinalScreen(channelId: string, screen: SnapshotData): void {
		if (!this.ctx.channels.has(channelId)) return;
		try {
			const stored = Buffer.byteLength(JSON.stringify(screen));
			if (stored > ChannelLifecycleManager.MAX_ENDED_SNAPSHOT_BYTES) return;
			this.ctx.chunker.flush(channelId);
			const answer = this.readScreen(channelId, true);
			const complete =
				answer.truncated !== true && (answer.snapshot !== null || answer.tail.length > 0);
			const redraw = Buffer.from(FINAL_SCREEN_REDRAW_PREFIX + screen.serialized, "utf8");
			const tailBytes = answer.tail.reduce((total, part) => total + part.byteLength, 0);
			if (
				complete &&
				tailBytes + redraw.byteLength <= ChannelLifecycleManager.MAX_ATTACH_TAIL_BYTES
			) {
				// Written as one output row after every seq used, as a snapshot is:
				// a write that fails leaves nothing buffered for a later flush.
				const seq = Math.max(
					this.ctx.chunker.getNextSeq(channelId),
					this.ctx.spoolDal.getMaxSeq(channelId) + 1,
				);
				this.ctx.spoolDal.insertChunk({
					channelId,
					seq,
					kind: "output",
					dataBlob: redraw,
					uncompressedLen: redraw.byteLength,
				});
				this.ctx.chunker.bumpSeq(channelId, seq + 1);
				return;
			}
		} catch (err) {
			// The id and the error's code only, as `storeSnapshot` logs.
			this.ctx.hubLogger?.log("warn", "channel-lifecycle: final screen not stored", {
				channelId,
				code: (err as { code?: unknown } | null)?.code ?? "unknown",
			});
			return;
		}
		this.storeSnapshot(channelId, screen);
	}

	/**
	 * Open a recording for a new workload when the terminal's resolved profile
	 * says `recordTerminals` (#80), in the code that tracks it, so the first
	 * output read with its SPAWN_OK is recorded.
	 */
	private startRecordingIfAsked(
		channelId: string,
		hostId: string,
		cols: number,
		rows: number,
	): void {
		const recorder = this.ctx.recorder;
		if (!recorder) return;
		// Read in the SPAWN_OK handler: a failing read refuses the recording and
		// leaves the terminal's own start to finish.
		let hostLabel: string;
		try {
			const profile = this.ctx.configResolver?.resolve(hostId, channelId) ?? null;
			if (profile?.recordTerminals !== true) return;
			hostLabel = this.ctx.metaDal.getHost(hostId)?.label ?? hostId;
		} catch (err) {
			recorder.refuseStorage(channelId, err);
			return;
		}
		recorder.startAutomatic({ channelId, hostId, hostLabel, cols, rows });
	}

	// ─── Re-attach channels ───────────────────────────────────────────────────

	reAttachChannels(hostId: string, sessionId: string, agent: AgentConnection): void {
		// Each live terminal is spawned again: a new workload, so its recording
		// ends before the SPAWN, whatever the answer (#80).
		for (const [channelId, ch] of this.ctx.channels.entries()) {
			if (ch.hostId === hostId && ch.status !== "dead") {
				this.ctx.recorder?.endChannel(channelId, "restarted");
			}
		}
		this.spawnChannelsForHost(
			hostId,
			agent,
			(channelId, ch) => {
				if (ch.clients.size > 0) {
					this.broadcaster.updateChannelStatus(channelId, sessionId, "live");
				}
				this.ctx.scheduler.trackChannel(channelId);
				this.ctx.chunker.trackChannel(channelId);
				this.startRecordingIfAsked(channelId, hostId, ch.cols, ch.rows);
			},
			(channelId, ch) => {
				this.broadcaster.updateChannelStatus(channelId, ch.sessionId, "dead");
			},
		);
	}

	/**
	 * Send SPAWN messages for every alive channel belonging to a host.
	 * The returned promise resolves once ALL SPAWN_OK/SPAWN_ERR responses (or timeouts) have fired.
	 */
	spawnChannelsForHost(
		hostId: string,
		agent: AgentConnection,
		onSpawnOk: (channelId: string, ch: ChannelState) => void,
		onSpawnErr: (channelId: string, ch: ChannelState) => void,
	): Promise<void> {
		let pending = 0;
		let resolve: (() => void) | undefined;
		const promise = new Promise<void>((r) => {
			resolve = r;
		});

		const settle = (): void => {
			pending--;
			if (pending === 0) resolve?.();
		};

		let quitEpoch: QuitFence;
		try {
			quitEpoch = captureQuitFence(this.ctx);
		} catch (err) {
			if (err instanceof HubQuittingError) return Promise.resolve();
			throw err;
		}

		for (const [channelId, ch] of this.ctx.channels.entries()) {
			if (ch.hostId !== hostId || ch.status === "dead") continue;

			pending++;
			const requestId = generateId();
			if (this.ctx.stoppingAgents.has(hostId) || !this.ctx.metaDal.getHost(hostId)) {
				pending--;
				break;
			}
			if (!isQuitFenceCurrent(this.ctx, quitEpoch)) break;
			this.sendGuardedSpawn(
				agent,
				{
					type: "SPAWN",
					requestId,
					channelId,
					// Neither a shell nor a directory when it has none of its own: the
					// agent's defaults, as for a new terminal and a restart (#581, #583).
					...(ch.shell !== undefined && { shell: ch.shell }),
					...(ch.args !== undefined && ch.args.length > 0 && { args: ch.args }),
					...(ch.cwd !== undefined && { cwd: ch.cwd }),
					...this.restartEnv(channelId, hostId),
					cols: ch.cols,
					rows: ch.rows,
				},
				quitEpoch,
			);

			const stillCurrent = () =>
				this.ctx.channels.get(channelId) === ch && this.ctx.agents.get(hostId) === agent;
			const timeout = setTimeout(() => {
				this.ctx.pendingRequests.delete(requestId);
				// Unanswered, the terminal may still start (#701).
				agent.daemonInventory = undefined;
				if (!stillCurrent()) {
					settle();
					return;
				}
				this.ctx.hubLogger?.log("error", "channel-lifecycle: SPAWN timeout", {
					channelId,
					requestId,
					timeoutMs: SPAWN_TIMEOUT_MS,
				});
				onSpawnErr(channelId, ch);
				settle();
			}, SPAWN_TIMEOUT_MS);

			this.ctx.pendingRequests.set(requestId, (incoming: ProtocolMessage) => {
				clearTimeout(timeout);
				this.ctx.pendingRequests.delete(requestId);
				// A new shell under the same id, the same entry: an exit of the id
				// is now its own, whatever a restart under way holds or a failed one
				// marked (#1113), the hub quitting or not.
				if (incoming.type === "SPAWN_OK" && stillCurrent()) this.newRunStarted(channelId);
				if (!isQuitFenceCurrent(this.ctx, quitEpoch) || !stillCurrent()) {
					settle();
					return;
				}
				if (incoming.type === "SPAWN_OK") {
					// No answer asked before it speaks of it.
					this.pendingInventoryEnds.delete(channelId);
					ch.startedAt = this.startedNow();
					onSpawnOk(channelId, ch);
				} else {
					onSpawnErr(channelId, ch);
				}
				settle();
			});
		}

		if (pending === 0) resolve?.();

		return promise;
	}

	// ─── Reconcile ────────────────────────────────────────────────────────────

	/**
	 * Take up what a daemon says it is still holding, and say whether the agent
	 * was one.
	 *
	 * Every way of reaching a host over SSH ends here, because each can land on
	 * a daemon holding terminals: the first connection of a run, the one a pane
	 * asks for, and the automatic one after the link drops. The last was missed
	 * — it ran the agent on stdio and started every terminal again, fresh,
	 * under the ids of the ones the daemon was still running (#79).
	 *
	 * An agent this connection started answers with nothing, and asking it
	 * would only wait out the deadline — so it is not asked.
	 */
	async adoptWhatTheDaemonHolds(
		hostId: string,
		agent: AgentConnection & { usedRemoteDaemon?: boolean },
		signal?: AbortSignal,
	): Promise<boolean> {
		if (agent.usedRemoteDaemon !== true) return false;
		if (signal?.aborted) return true;
		const verifiedList = this.verifiedDaemonLists.get(agent);
		if (verifiedList !== undefined) {
			this.verifiedDaemonLists.delete(agent);
			if (verifiedList !== null) this.takeUpVerifiedDaemonList(hostId, agent, verifiedList);
		} else {
			await this.trackDaemonAdoption(hostId, this.takeUpWhatTheDaemonLists(hostId, agent, signal));
		}
		return true;
	}

	private takeUpVerifiedDaemonList(
		hostId: string,
		agent: AgentConnection,
		listed: DaemonChannelList,
	): void {
		if (this.ctx.agents.get(hostId) !== agent || !agent.connected) return;
		// Exits that shared the batch ending the list arrived before event wiring.
		const exited = agent.exitedSinceList;
		const current = exited?.size
			? { ...listed, states: listed.states.filter(({ channelId }) => !exited.has(channelId)) }
			: listed;
		this.takeUpListed(hostId, agent, current);
	}

	/** Verify the new daemon before the connection becomes the way to a host. */
	stageSshDaemonInventory(
		hostId: string,
		agent: AgentConnection,
		signal: AbortSignal | undefined,
		publish: (listed: DaemonChannelList) => void,
		foregroundCompletion?: Promise<void>,
		recovering = false,
	): Promise<void> {
		const verifyAndPublish = async () => {
			try {
				let listed: DaemonChannelList;
				try {
					signal?.throwIfAborted();
					listed = await this.listDaemonChannels(agent);
				} catch (error) {
					signal?.throwIfAborted();
					if (error instanceof AgentRefusedHub) this.rejectDaemonAuth(hostId, error);
					agent.detail?.failed("inventory");
					throw new SshDaemonInventoryError(error);
				}
				signal?.throwIfAborted();
				if (!agent.connected) {
					agent.detail?.failed("inventory");
					throw new SshDaemonInventoryError(
						new Error("The agent connection closed during inventory"),
					);
				}
				this.verifiedDaemonLists.set(agent, recovering ? null : listed);
				publish(listed);
				if (!recovering && this.ctx.agents.get(hostId) === agent) {
					this.takeUpVerifiedDaemonList(hostId, agent, listed);
					this.verifiedDaemonLists.set(agent, null);
				}
			} catch (error) {
				this.verifiedDaemonLists.delete(agent);
				void agent.close();
				throw error;
			}
		};
		const preparation = verifyAndPublish();
		if (foregroundCompletion === undefined) return this.trackDaemonAdoption(hostId, preparation);
		// Its owner publishes the agent and applies the verified list when the
		// acquisition completes. Waiters must observe that, not only preparation.
		void this.trackDaemonAdoption(hostId, foregroundCompletion).catch(() => undefined);
		return preparation;
	}

	private async trackDaemonAdoption(hostId: string, adoption: Promise<void>): Promise<void> {
		this.adoptions.set(hostId, adoption);
		try {
			await adoption;
		} finally {
			if (this.adoptions.get(hostId) === adoption) this.adoptions.delete(hostId);
		}
	}

	/**
	 * Settles once the adoption of a daemon's list under way on `hostId` has;
	 * undefined when none is. A restart waits for it before its DESTROY
	 * (#1113): the adoption collects the daemon's exits at the connection,
	 * outside the restart's hold, and would take the id of the run a DESTROY
	 * ends out of its inventory, though the restart's new run holds it.
	 */
	adoptionSettled(hostId: string): Promise<void> | undefined {
		return this.adoptions.get(hostId);
	}

	/**
	 * Ask a daemon what it holds of this hub's, and take that up. An AUTH refusal
	 * is not a lost link: it stops automatic reconnects until someone acts on the
	 * host, tells every window why, and rejects the connection attempt. Other
	 * listing failures are logged without rejecting.
	 */
	private async takeUpWhatTheDaemonLists(
		hostId: string,
		agent: AgentConnection,
		signal?: AbortSignal,
	): Promise<void> {
		try {
			const listed = await this.listDaemonChannels(agent);
			if (signal?.aborted || this.ctx.agents.get(hostId) !== agent || !agent.connected) return;
			this.takeUpListed(hostId, agent, listed);
		} catch (stateErr) {
			if (signal?.aborted) return;
			// Reachable, and it will not say what it holds. Most likely it wants a
			// token: a remote running its own hub has an auth.json of its own, and
			// this hub does not have that token.
			agent.detail?.note("warn", word("its terminals are not known"), {});
			console.error(
				`[lasterm-ssh] the remote daemon did not report its terminals: ${
					stateErr instanceof Error ? stateErr.message : String(stateErr)
				}`,
			);
			if (stateErr instanceof AgentRefusedHub) this.rejectDaemonAuth(hostId, stateErr);
		}
	}

	private rejectDaemonAuth(hostId: string, error: AgentRefusedHub): never {
		this.ctx.userDisconnectedHosts.add(hostId);
		this.broadcaster.broadcastToAllClients({
			type: "ERROR",
			code: ErrorCode.AGENT_REFUSED_HUB,
			message: error.message,
			hostId,
		} satisfies ErrorMessage);
		throw error;
	}

	/**
	 * Ask a daemon what it holds of this hub's: AUTH, then its list. Rejects
	 * with `AgentRefusedHub` when it refuses the AUTH, and otherwise when the
	 * list does not come in time.
	 *
	 * Its list is of the terminals it held when asked. The agent may already
	 * be the way to this host, so a pane can start one before the list
	 * arrives, which is then not in it (#599): `askedAt` says when.
	 */
	async listDaemonChannels(agent: AgentConnection): Promise<DaemonChannelList> {
		const askedAt = this.askingAgent();
		// A daemon waits for this before it says what it holds, since what it
		// says depends on who is asking (#127). It never gets this hub's token:
		// see daemonAuthFrame.
		agent.send(daemonAuthFrame({ token: null, hubKey: this.ctx.hubKey }));
		return { states: await agent.waitForChannelState(), askedAt };
	}

	/**
	 * Take up what a daemon listed for this host, and keep that list on the
	 * agent for the stops asked of it (#701).
	 */
	takeUpListed(
		hostId: string,
		agent: AgentConnection,
		listed: DaemonChannelList,
		recovering = false,
	): void {
		const destroyed = this.reconcileChannelState(
			hostId,
			listed.states,
			agent,
			listed.askedAt,
			recovering,
		);
		const exited = agent.exitedSinceList ?? new Set<string>();
		agent.exitedSinceList = undefined;
		agent.daemonInventory = {
			listed: new Set(
				listed.states.map((state) => state.channelId).filter((id) => !exited.has(id)),
			),
			destroyed,
		};
		// The session was announced active before the daemon had said what
		// other hubs hold there; say it now that it has.
		if (agent.otherOwnerChannels !== undefined && this.ctx.agents.get(hostId) === agent) {
			this.broadcaster.announceSessionState(hostId);
		}
		// Judged: a daemon older than this hub holding nothing of this hub's
		// is replaced now, before anything starts on it (#805).
		if (!recovering) this.agentMayBeIdle(hostId);
	}

	finishSshDaemonMigration(
		hostId: string,
		sessionId: string,
		pending: import("../storage/sessions-dal.js").SshDaemonEndpoint,
	): void {
		const channels = this.ctx.metaDal
			.listChannelsOnHost(hostId)
			.filter((channel) => channel.status !== "dead");
		this.ctx.metaDal.finishSshDaemonMigration(
			hostId,
			sessionId,
			pending,
			channels.map((channel) => channel.id),
		);
		for (const channel of channels) {
			const endId = this.ctx.metaDal.getChannel(channel.id)?.endId;
			this.clearElevationForChannel(channel.id);
			this.forgetChannel(channel.id);
			this.broadcaster.broadcastToAllClients({
				type: "CHANNEL_STATE",
				channelId: channel.id,
				sessionId: channel.sessionId,
				status: "dead",
				endReason: "ssh_daemon_detached",
				...(endId !== undefined && { endId }),
			});
		}
	}

	/**
	 * Judge this host's channels against what the daemon reports holding.
	 *
	 * `agent` is the connection that reported them. A daemon lists only the
	 * channels of the hub asking (#127), so one this hub does not know is its
	 * own orphan and is destroyed.
	 *
	 * `askedAt` is when the list was asked for (`askingAgent`). The whole of
	 * this judgement is made here, as the list arrives, before any pane can
	 * hear of an end it decides: no pane can bring a terminal back before it
	 * has been judged. What the question could not know of is left out of
	 * it: a terminal started since, or being started, is its start's to
	 * answer for (#599). Without `askedAt`, everything tracked is judged.
	 */
	reconcileChannelState(
		hostId: string,
		states: AgentChannelStateMessage[],
		agent: AgentConnection,
		askedAt?: number,
		recovering = false,
	): ReadonlySet<string> {
		// Every terminal judged gone below ends its recording first, before any
		// meta.db access here can throw: the orphans' reads, and the status writes
		// that would stop the loop (#80).
		this.endRecordingsOfUnlisted(hostId, states, askedAt);
		const destroyed = recovering ? new Set<string>() : this.destroyOrphans(hostId, states, agent);
		const reportedIds = new Set(states.filter((s) => s.alive).map((s) => s.channelId));

		for (const [channelId, channelState] of this.ctx.channels) {
			if (channelState.hostId !== hostId) continue;
			if (askedAt !== undefined && !this.answerStillApplies(channelId, askedAt)) continue;

			const session = this.ctx.sessions.get(hostId);
			if (!session) continue;
			const pending = this.pendingInventoryEnds.get(channelId);
			if (pending && askedAt !== undefined && askedAt < pending.askedAt) continue;

			if (reportedIds.has(channelId)) {
				// The agent is holding it, so it is alive whichever session it was
				// opened under: a daemon that outlived the hub hands back terminals
				// from a session this run did not start (#79). Adopting it here is
				// what makes the session it now belongs to the one it is in.
				channelState.sessionId = session.id;
				// A daemon says a terminal's directory when it changes, and a hub
				// that started since has heard none of it: it asks (#834).
				if (channelState.liveCwd === undefined) {
					agent.send({ type: "CWD_QUERY", channelId } satisfies AgentCwdQueryMessage);
				}
				// A pane attached while the host was out of reach was answered
				// from the spool, and says it is not connected. The channel was
				// already live, so nothing changed, and nothing told that pane the
				// terminal could now be reached: it stayed on "Not connected"
				// until pressed again. Its clients are told, as a stdio reconnect
				// already tells them in reAttachChannels (#556).
				if (
					pending ||
					channelState.status === "orphan" ||
					(channelState.status === "live" && channelState.clients.size > 0)
				) {
					this.pendingInventoryEnds.delete(channelId);
					if (pending) this.ctx.scheduler.trackChannel(channelId);
					this.broadcaster.updateChannelStatus(channelId, session.id, "live");
				}
			} else {
				// And the other way: the agent has no such terminal, so it is gone
				// — again whichever session it came from. Skipping those left a
				// channel nothing would ever judge, showing an empty pane with no
				// overlay, no message, and nothing to do about it.
				// One already dead says nothing new, but it is forgotten all the
				// same: it is the one most likely to have been left behind by an
				// earlier judgement, and so the one still on the snapshot timer.
				const inventoryAt = askedAt ?? this.ctx.channelClock;
				if (recovering) {
					const saved = this.ctx.metaDal.getChannel(channelId);
					if (saved && (saved.status !== "dead" || saved.endReason === "ssh_daemon_lost")) {
						this.broadcaster.updateChannelStatus(
							channelId,
							channelState.sessionId,
							"dead",
							undefined,
							"ssh_daemon_lost",
						);
					}
					this.pendingInventoryEnds.delete(channelId);
					this.clearElevationForChannel(channelId);
					this.forgetChannel(channelId);
				} else if (pending) {
					pending.askedAt = inventoryAt;
					if (pending.needsInventory) {
						delete pending.needsInventory;
						this.scheduleInventoryEndRetry();
					}
				} else {
					this.endInventoryChannel(channelId, channelState, inventoryAt);
				}
			}
		}
		return destroyed;
	}

	private endInventoryChannel(channelId: string, channel: ChannelState, askedAt: number): void {
		try {
			if (channel.status !== "dead") {
				this.broadcaster.updateChannelStatus(channelId, channel.sessionId, "dead");
			}
		} catch (error) {
			if (this.inventoryEndRetriesStopped || !isSqliteError(error)) throw error;
			this.ctx.scheduler.untrackChannel(channelId);
			this.pendingInventoryEnds.set(channelId, { sessionId: channel.sessionId, askedAt });
			this.scheduleInventoryEndRetry();
			this.ctx.hubLogger?.log("warn", "channel-lifecycle: inventory end not saved", {
				channelId,
				cause: String(error),
			});
			return;
		}
		this.clearElevationForChannel(channelId);
		this.forgetChannel(channelId);
	}

	private scheduleInventoryEndRetry(): void {
		if (
			this.inventoryEndTimer !== undefined ||
			![...this.pendingInventoryEnds.values()].some((end) => !end.needsInventory)
		)
			return;
		this.inventoryEndTimer = setTimeout(() => this.retryInventoryEnds(), INVENTORY_END_RETRY_MS);
		this.inventoryEndTimer.unref();
	}

	private retryInventoryEnds(): void {
		this.inventoryEndTimer = undefined;
		for (const [channelId, { sessionId, endReason, needsInventory }] of this.pendingInventoryEnds) {
			if (needsInventory || this.ctx.startingChannels.has(channelId)) continue;
			try {
				const saved = this.ctx.metaDal.getChannel(channelId);
				// The row can be deleted or explicitly ended between attempts.
				// The end-id read can also fail after the write; repeating the
				// same end keeps its original durable id.
				if (saved && saved.endReason === undefined) {
					this.broadcaster.updateChannelStatus(channelId, sessionId, "dead", undefined, endReason);
				}
				this.clearElevationForChannel(channelId);
				this.forgetChannel(channelId);
			} catch (error) {
				if (isSqliteError(error)) continue;
				this.ctx.hubLogger?.log("error", "channel-lifecycle: inventory end retry failed", {
					channelId,
					cause: String(error),
				});
			}
			this.pendingInventoryEnds.delete(channelId);
		}
		this.scheduleInventoryEndRetry();
	}

	private preferExplicitInventoryEnd(channelId: string, reason: ChannelEndReason): void {
		const pending = this.pendingInventoryEnds.get(channelId);
		if (pending) {
			pending.endReason = reason;
			delete pending.needsInventory;
			this.scheduleInventoryEndRetry();
		}
	}

	private awaitInventoryAfterStartTimeout(channelId: string | undefined): void {
		if (channelId === undefined) return;
		const pending = this.pendingInventoryEnds.get(channelId);
		if (pending) {
			// A missing SPAWN_OK does not prove that the replacement failed.
			pending.askedAt = this.askingAgent();
			pending.needsInventory = true;
		}
	}

	stopInventoryEndRetries(): void {
		this.inventoryEndRetriesStopped = true;
		clearTimeout(this.inventoryEndTimer);
		this.inventoryEndTimer = undefined;
		this.pendingInventoryEnds.clear();
	}

	forgetPurgedInventoryEnds(channelIds: readonly string[]): void {
		for (const channelId of channelIds) {
			if (!this.pendingInventoryEnds.delete(channelId)) continue;
			this.clearElevationForChannel(channelId);
			this.forgetChannel(channelId);
		}
	}

	/**
	 * End the recordings of the terminals `reconcileChannelState` judges gone
	 * from this list (#80): this host's, left out of it, and still spoken of by
	 * it (`askedAt`), while the host has a session. Run before any meta.db
	 * access that comes between the list and that judgement, which can throw.
	 */
	endRecordingsOfUnlisted(
		hostId: string,
		states: readonly AgentChannelStateMessage[],
		askedAt?: number,
	): void {
		if (!this.ctx.sessions.has(hostId)) return;
		const reportedIds = new Set(states.filter((s) => s.alive).map((s) => s.channelId));
		for (const [channelId, channelState] of this.ctx.channels) {
			if (channelState.hostId !== hostId || reportedIds.has(channelId)) continue;
			if (askedAt !== undefined && !this.answerStillApplies(channelId, askedAt)) continue;
			this.ctx.recorder?.endChannel(channelId, "gone");
		}
	}

	/**
	 * Destroy what a daemon holds for this hub that this hub does not know.
	 *
	 * A daemon reports only this hub's channels, so nothing else will ever
	 * claim one this hub does not know: a SPAWN whose answer was lost, a
	 * terminal closed while the daemon was out of reach. Left alone, each keeps a shell running that nothing
	 * can see, until the daemon itself stops.
	 *
	 * Known means tracked here, whatever host it is filed under — two host
	 * entries can reach one daemon — or recorded as not yet dead. A terminal
	 * this hub has declared dead is its to end.
	 */
	/** Destroy this hub's orphans among `states`, and say which. */
	private destroyOrphans(
		hostId: string,
		states: AgentChannelStateMessage[],
		agent: AgentConnection,
	): ReadonlySet<string> {
		const orphans = states
			.map((state) => state.channelId)
			.filter((channelId) => {
				if (this.ctx.channels.has(channelId)) return false;
				const recorded = this.ctx.metaDal.getChannel(channelId);
				return (
					(recorded === undefined || recorded.status === "dead") &&
					!this.ctx.metaDal.isDetachedSshTerminal(channelId)
				);
			});
		if (orphans.length === 0) return new Set();
		for (const channelId of orphans) {
			agent.send({ type: "DESTROY", channelId } satisfies DestroyMessage);
		}
		this.ctx.hubLogger?.log("info", "channel-lifecycle: destroyed orphan terminals", {
			hostId,
			count: orphans.length,
		});
		this.ctx.hubLogger?.log("debug", "channel-lifecycle: orphan terminals destroyed", {
			hostId,
			channelIds: orphans,
		});
		return new Set(orphans);
	}

	// ─── Private elevation helpers ────────────────────────────────────────────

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

	private _buildPromptAuth(
		client: WsClient,
		owner?: ElevationPromptOwner,
	): import("./ssh-agent.js").AuthPromptFn {
		return async (hostId, promptType, message) => {
			// ── Elevation PromptContext path ──────────────────────────────────────
			// Each call opens a dedicated elevation context (kind="elevation") with a
			// fresh ULID as its id, owned by the requesting client.  The context is
			// cleared (via clearContext) on timeout or on the abort/close paths wired
			// by the caller (restartChannel already cleans up via the spawn path).
			// The elevation cache write happens in the caller after the secret is returned.
			// openContext generates its own ULID for "elevation" kind (acqId is only
			// used for "session" kind).  Capture the returned context's id as the
			// canonical contextId for all subsequent prompt() / clearContext() calls.
			const context = openContext(this.ctx, "elevation", hostId, client.id);
			const elevationCtxId = context.id;
			if (owner) {
				trackElevationContext(this.ctx, elevationCtxId, owner);
			}

			// promptCtx() adds the promptId and deliveryEpoch at send time.
			const promptMsgBase: Omit<AuthPromptMessage, "promptId" | "deliveryEpoch"> = {
				type: "AUTH_PROMPT",
				hostId,
				promptType,
				message,
			};

			// send callback: resolve the owner client at send time and throw on
			// delivery failure so prompt() can clean up the stored prompt.
			const send = (routeClientId: string, msg: Record<string, unknown>) => {
				const target = this.ctx.clients.get(routeClientId);
				if (!target) throw new Error("prompt route client disconnected");
				target.send(msg as unknown as AuthPromptMessage);
			};

			// prompt() arms the timeout, stores the in-flight entry, and returns a
			// Promise resolved by respond() when the response arrives.
			// null is returned on context.state === "CLOSED" (race guard).
			const resultPromise = promptCtx(
				this.ctx,
				elevationCtxId,
				"elevation",
				promptMsgBase,
				send,
				60_000, // original elevation timeout: 60s (matches legacy _buildPromptAuth)
			);

			// If prompt() returned null (context already CLOSED), fail cleanly.
			if (resultPromise === null) {
				clearContext(this.ctx, elevationCtxId);
				return null;
			}

			const result = await resultPromise;

			// Context is self-cleaning after prompt resolves (clearPrompt removes the
			// in-flight entry); clear the context shell itself when the prompt settles.
			clearContext(this.ctx, elevationCtxId);

			return result as string | null;
		};
	}

	private clearElevationForSession(sessionId: string): void {
		clearElevationContextsForSession(this.ctx, sessionId, (routeClientId, msg) => {
			this.ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
		});
	}

	private clearElevationForChannel(channelId: string): void {
		clearElevationContextsForChannel(this.ctx, channelId, (routeClientId, msg) => {
			this.ctx.clients.get(routeClientId)?.send(msg as unknown as ProtocolMessage);
		});
	}
}
