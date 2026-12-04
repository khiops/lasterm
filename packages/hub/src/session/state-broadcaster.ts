/**
 * StateBroadcaster — handles all WebSocket state synchronisation:
 *   - broadcasting SESSION_STATE / CHANNEL_STATE / TITLE_CHANGE to UI clients
 *   - state snapshot construction (STATE_SYNC)
 *   - in-memory + DB status updates for sessions and channels
 *   - client attach/detach tracking
 *   - rate limiting for BELL / NOTIFICATION
 *   - display title resolution + debounced DB writes
 */

import type {
	AgentProcessTitleMessage,
	AgentTitleChangeMessage,
	ChannelCreatedMessage,
	ChannelEndReason,
	ChannelStateMessage,
	CwdChangeMessage,
	FilesPanelMessage,
	FilesPanelState,
	ProtocolMessage,
	SessionStateMessage,
	StateSyncMessage,
	UiAttachOkMessage,
} from "@lasterm/shared";
import { DEFAULT_CHANNEL_NAME, resolveChannelDisplayName } from "@lasterm/shared";
import { HUB_VERSION } from "../build-version.js";
import { isOlderVersion } from "./agent-retirement.js";
import { cwdFields, liveCwdOf } from "./live-cwd.js";
import { socketForwardingRefusedOn } from "./remote-daemon.js";
import type { SharedSessionContext } from "./session-context.js";
import type { WsClient } from "./session-manager.js";
import { SshAgent } from "./ssh-agent.js";

const TITLE_DEBOUNCE_MS = 100;

export class StateBroadcaster {
	/**
	 * The terminals on which the writer's files panel is open (#838), by id, in
	 * memory only. Kept through a terminal's end and its restart under the same
	 * id, as the writer's panel stays on its pane; a hub restarted forgets them,
	 * and each writer's window says its own again once it holds the lock.
	 */
	private readonly filesPanelsOpen = new Set<string>();

	constructor(private readonly ctx: SharedSessionContext) {}

	// ─── Client registry ────────────────────────────────────────────────────

	addClient(client: WsClient): void {
		this.ctx.clients.set(client.id, client);
	}

	removeClient(clientId: string): void {
		const client = this.ctx.clients.get(clientId);
		if (!client) return;
		// NOTE: auth-prompt cancellation/retargeting is owned by SessionManager.removeClient,
		// which must run BEFORE this call. Do NOT cancel prompts here — the retarget logic
		// in session-manager.removeClient needs the pending entries to still be present.
		let failure: { error: unknown } | undefined;
		try {
			// Copy set to avoid mutating while iterating. A detach that throws (its
			// status write on a failing meta.db) does not stop the others.
			for (const channelId of [...client.attachedChannels]) {
				try {
					this.detachClient(clientId, channelId);
				} catch (error) {
					failure ??= { error };
				}
			}
		} finally {
			// A client left here is counted as connected by getOthersCount, and quit
			// would answer 409 for a socket that is gone.
			this.ctx.clients.delete(clientId);
		}
		if (failure) throw failure.error;
	}

	getClientsForChannel(channelId: string): WsClient[] {
		const channel = this.ctx.channels.get(channelId);
		if (!channel) return [];
		const result: WsClient[] = [];
		for (const clientId of channel.clients) {
			const client = this.ctx.clients.get(clientId);
			if (client) result.push(client);
		}
		return result;
	}

	// ─── State snapshot ─────────────────────────────────────────────────────

	/**
	 * The agent serving this host and the one this hub carries, when the first
	 * is strictly older; null otherwise, or when nothing is connected.
	 *
	 * Only an older agent is outdated. A newer one answers when two hubs of
	 * different versions share the local agent (#127), or after a downgrade:
	 * nothing replaces it, so nothing says it should be (#809). A version this
	 * hub cannot read is not reported either: isOlderVersion leaves it alone.
	 *
	 * The hub answers this rather than handing over both versions: it is the
	 * side that knows both, and a client would otherwise have to ask again to
	 * learn the hub's own (#456).
	 */
	private outdatedAgentOn(hostId: string): { running: string; expected: string } | null {
		const running = this.ctx.agents.get(hostId)?.helloMessage?.agentVersion;
		if (running === undefined || !isOlderVersion(running, HUB_VERSION)) return null;
		return { running, expected: HUB_VERSION };
	}

	/**
	 * How many channels other hubs hold on the agent serving this host, when
	 * there are any, as its last CHANNEL_STATE_END said (#127). Informational:
	 * this hub never acts on them, but replacing that agent would end them.
	 */
	private otherOwnerChannelsOn(hostId: string): number | null {
		const count = this.ctx.agents.get(hostId)?.otherOwnerChannels;
		return count !== undefined && count > 0 ? count : null;
	}

	/** What a SESSION_STATE or a STATE_SYNC entry says about the agent serving a host. */
	private agentStatusOn(
		hostId: string,
	): Pick<
		SessionStateMessage,
		| "outdatedAgent"
		| "otherOwnerChannels"
		| "connectedThroughRemoteDaemon"
		| "sftpUnavailable"
		| "socketForwardingRefused"
		| "remoteDaemonUnavailable"
	> {
		const agent = this.ctx.agents.get(hostId);
		const connectedThroughRemoteDaemon =
			agent instanceof SshAgent && agent.connected && agent.usedRemoteDaemon;
		// A fact of the server its connection reached, said for as long as that
		// connection is the host's (#722).
		const sftpUnavailable = agent instanceof SshAgent && agent.sftpSupport?.offered === false;
		// A fact the hub remembers of the host's server, connected or not:
		// what the next connection does follows it (#765).
		const refusals = this.ctx.socketForwardingRefusals;
		const socketForwardingRefused =
			refusals.has(hostId) &&
			socketForwardingRefusedOn(
				this.ctx.metaDal.getHost(hostId),
				this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
				refusals,
			);
		// A fact of the connection that is the host's, as SFTP's (#755).
		const remoteDaemonUnavailable =
			agent instanceof SshAgent && agent.connected ? agent.remoteDaemonUnavailable : null;
		const outdatedAgent = this.outdatedAgentOn(hostId);
		const otherOwnerChannels = this.otherOwnerChannelsOn(hostId);
		return {
			...(connectedThroughRemoteDaemon && { connectedThroughRemoteDaemon: true }),
			...(outdatedAgent !== null && { outdatedAgent }),
			...(otherOwnerChannels !== null && { otherOwnerChannels }),
			...(sftpUnavailable && { sftpUnavailable: true }),
			...(socketForwardingRefused && { socketForwardingRefused: true }),
			...(remoteDaemonUnavailable !== null && { remoteDaemonUnavailable }),
		};
	}

	/** What a SESSION_STATE says of a host its user disconnected (#648): nothing otherwise. */
	private userDisconnectedOn(hostId: string): Pick<SessionStateMessage, "disconnectedByUser"> {
		return this.ctx.userDisconnectedHosts.has(hostId) ? { disconnectedByUser: true } : {};
	}

	getStateSnapshot(): StateSyncMessage {
		const sessions: StateSyncMessage["sessions"] = [];
		for (const [hostId, state] of this.ctx.sessions) {
			if (state.status !== "closed") {
				sessions.push({
					sessionId: state.id,
					hostId,
					status: state.status,
					...this.agentStatusOn(hostId),
				});
			}
		}
		const channels: StateSyncMessage["channels"] = [];
		for (const [channelId, ch] of this.ctx.channels) {
			if (ch.status !== "dead") {
				channels.push({
					channelId,
					sessionId: ch.sessionId,
					status: ch.status,
					displayTitle: ch.displayTitle,
					...cwdFields(ch.liveCwd),
					filesPanel: this.filesPanelOf(channelId),
				});
			}
		}
		// And the ones killed on purpose that it still lists. A window that was
		// away when one was killed, or that opens later, learns it here rather
		// than from a report it never heard: a pane finding such a terminal ended
		// would otherwise take it for a shell that exited, and follow "When a
		// terminal ends" to bring it back (#592). One stopped with its agent or
		// its hub is not listed: found later, it follows the setting anyway.
		const listed = new Set(channels.map((entry) => entry.channelId));
		for (const ended of this.ctx.metaDal.listKilledChannels()) {
			if (listed.has(ended.id)) continue;
			channels.push({
				channelId: ended.id,
				sessionId: ended.sessionId,
				status: "dead",
				...(ended.exitCode !== null && { exitCode: ended.exitCode }),
				endReason: ended.endReason,
			});
		}
		// A host whose connection ran its terminals has no session left once
		// disconnected, so these are listed by host, sessions or not (#648).
		const userDisconnectedHosts = [...this.ctx.userDisconnectedHosts];
		return {
			type: "STATE_SYNC",
			sessions,
			channels,
			...(userDisconnectedHosts.length > 0 && { userDisconnectedHosts }),
		};
	}

	// ─── Status updates (in-memory + DB + broadcast) ────────────────────────

	updateSessionStatus(
		hostId: string,
		sessionId: string,
		status: import("@lasterm/shared").SessionStatus,
	): void {
		const state = this.ctx.sessions.get(hostId);
		// Inactive transitions reflect lost or cancelled work even if storage is
		// temporarily unavailable. Announce an active connection only once saved.
		if (status !== "active" && state?.id === sessionId) state.status = status;
		this.ctx.metaDal.updateSessionStatus(sessionId, status);
		if (status === "active" && state?.id === sessionId) {
			state.status = "active";
		}
		const stateMsg: SessionStateMessage = {
			type: "SESSION_STATE",
			sessionId,
			hostId,
			status,
			...this.agentStatusOn(hostId),
			...this.userDisconnectedOn(hostId),
		};
		this.broadcastToAllClients(stateMsg);
	}

	/**
	 * Say again what this host's session is, when what is known about its agent
	 * has changed and its status has not: nothing is written, only broadcast.
	 */
	announceSessionState(hostId: string): void {
		const state = this.ctx.sessions.get(hostId);
		if (state === undefined) return;
		this.broadcastToAllClients({
			type: "SESSION_STATE",
			sessionId: state.id,
			hostId,
			status: state.status,
			...this.agentStatusOn(hostId),
			...this.userDisconnectedOn(hostId),
		} satisfies SessionStateMessage);
	}

	/**
	 * Record a channel's status and tell every client.
	 *
	 * `endReason` goes with a `dead` the hub caused (#580): `killed` for one
	 * stopped on purpose, `stopped` for one that ended with its agent or its
	 * hub. Every end heard while the hub quits, and not killed, is `stopped`:
	 * the quit stops the local agent, and with it the terminals, whichever way
	 * their end reaches here. Nothing may start again meanwhile, and a pane
	 * closing on one could delete a terminal the next launch should still list.
	 *
	 * It is stored with the end, and cleared when the terminal runs again: a
	 * pane that finds the end later, at a reload or the next launch, follows
	 * "When a terminal ends" unless it reads there that it was killed (#592).
	 */
	updateChannelStatus(
		channelId: string,
		sessionId: string,
		status: import("@lasterm/shared").ChannelStatus,
		exitCode?: number,
		endReason?: ChannelEndReason,
	): void {
		const ch = this.ctx.channels.get(channelId);
		const reason =
			status !== "dead"
				? undefined
				: (endReason ?? (this.ctx.quitState === "QUITTING" ? "stopped" : undefined));
		// During SSH recovery, the old terminal stays available for another
		// inventory attempt until its historical end is safely recorded.
		const historicalEnd = reason === "ssh_daemon_lost";
		if (ch && !historicalEnd) ch.status = status;
		this.ctx.metaDal.updateChannelStatus(channelId, status, exitCode, reason);
		// The id meta.db gave this end, or kept for an end told again (#932).
		const endId = status === "dead" ? this.ctx.metaDal.getChannel(channelId)?.endId : undefined;
		if (ch && historicalEnd) ch.status = status;

		const stateMsg: ChannelStateMessage = {
			type: "CHANNEL_STATE",
			channelId,
			sessionId,
			status,
			...(exitCode !== undefined && { exitCode }),
			// Said with the end only.
			...(reason !== undefined && { endReason: reason }),
			...(endId !== undefined && { endId }),
		};
		// Every client, as STATE_SYNC and CHANNEL_CREATED go: each of them holds
		// every channel in its state, and a window can show a terminal without
		// being attached to it — a pane still opening, one that was refused, one
		// in a window whose socket was replaced. Told only when attached, such a
		// window never heard its terminal end, and kept offering to reconnect to
		// it (#559). A status changes a handful of times in a channel's life, so
		// this is a few messages, not a stream.
		this.broadcastToAllClients(stateMsg);
	}

	// ─── Client attach/detach ────────────────────────────────────────────────

	detachClient(clientId: string, channelId: string): void {
		const channel = this.ctx.channels.get(channelId);
		if (channel) {
			channel.clients.delete(clientId);
			// live → orphan when last client detaches (and channel is still live)
			if (channel.clients.size === 0 && channel.status === "live") {
				this.updateChannelStatus(channelId, channel.sessionId, "orphan");
				this.ctx.scheduler.onDetach(channelId);
				this.checkSessionDetached(channel.hostId);
			}
		}
		this.ctx.clients.get(clientId)?.attachedChannels.delete(channelId);
	}

	/** If all clients detached from all channels of a host, session → detached */
	checkSessionDetached(hostId: string): void {
		const session = this.ctx.sessions.get(hostId);
		if (session?.status !== "active") return;

		// Check if any channel for this session is still live
		for (const ch of this.ctx.channels.values()) {
			if (ch.hostId === hostId && ch.status === "live") return;
		}

		this.updateSessionStatus(hostId, session.id, "detached");
	}

	/** A terminal of a host went live: its detached session is active again (SPEC.md § 4.2). */
	reactivateDetachedSession(hostId: string): void {
		const session = this.ctx.sessions.get(hostId);
		if (session?.status === "detached") {
			this.updateSessionStatus(hostId, session.id, "active");
		}
	}

	// ─── Broadcast primitives ────────────────────────────────────────────────

	broadcastToChannel(channelId: string, msg: ProtocolMessage): void {
		const channel = this.ctx.channels.get(channelId);
		if (!channel) return;
		for (const clientId of channel.clients) {
			this.ctx.clients.get(clientId)?.send(msg);
		}
	}

	broadcastToAllClients(msg: ProtocolMessage): void {
		for (const client of this.ctx.clients.values()) {
			client.send(msg);
		}
	}

	/**
	 * Broadcast a CHANNEL_CREATED message to all connected clients so observers
	 * learn about new channels without a manual fetchChannels.  The UI filters
	 * by host on the receiving end; the spawning client deduplicates against the
	 * channel it already obtained via fetchChannels after SPAWN_OK.
	 */
	broadcastChannelCreated(msg: ChannelCreatedMessage): void {
		this.broadcastToAllClients(msg);
	}

	// ─── Title management ───────────────────────────────────────────────────

	/**
	 * A rename is a fact about the record, not about a running terminal. The one
	 * being renamed is often dead — a tab kept for later — and then nothing holds
	 * it in memory and nobody is attached to it. Speaking only to its clients
	 * told nobody: the hub stored the new name, answered 200, and the tab kept
	 * the old one until the next reload.
	 */
	notifyChannelRenamed(channelId: string): void {
		const channel = this.ctx.channels.get(channelId);
		const dbChannel = this.ctx.metaDal.getChannel(channelId);
		if (!channel && !dbChannel) return;

		const msg = {
			type: "TITLE_CHANGE" as const,
			channelId,
			title: channel?.dynamicTitle ?? dbChannel?.dynamicTitle ?? "",
			displayTitle: this.resolveDisplayTitle(channelId),
		};
		if (channel && channel.clients.size > 0) {
			this.broadcastToChannel(channelId, msg);
		} else {
			this.broadcastToAllClients(msg);
		}
	}

	broadcastDisplayTitles(): void {
		for (const [channelId, channel] of this.ctx.channels) {
			const displayTitle = this.resolveDisplayTitle(channelId);
			const msg = {
				type: "TITLE_CHANGE" as const,
				channelId,
				title: channel.dynamicTitle ?? "",
				displayTitle,
			};
			this.broadcastToChannel(channelId, msg);
		}
	}

	resolveDisplayTitle(channelId: string): string {
		// A terminal that has ended keeps its name: the row outlives the process,
		// and a tab still shows it. Only a channel this hub has never heard of has
		// no name to resolve.
		const state = this.ctx.channels.get(channelId);
		const dbChannel = this.ctx.metaDal.getChannel(channelId);
		if (!state && !dbChannel) return DEFAULT_CHANNEL_NAME;

		const titleConfig = this.ctx.configResolver?.uiConfig.title ?? {};
		const source = titleConfig.source ?? "dynamic";
		const staticTitle = titleConfig.staticTitle ?? "";

		const resolved = resolveChannelDisplayName(
			{
				// Custom title (F2 rename) from DB — always wins
				title: dbChannel?.title ?? null,
				dynamicTitle: state?.dynamicTitle ?? dbChannel?.dynamicTitle ?? null,
				processTitle: state?.processTitle ?? dbChannel?.processTitle ?? null,
			},
			source,
			staticTitle,
		);
		if (state) state.displayTitle = resolved;
		return resolved;
	}

	handleTitleChange(msg: AgentTitleChangeMessage): void {
		const channel = this.ctx.channels.get(msg.channelId);
		if (!channel) {
			this.ctx.hubLogger?.log(
				"warn",
				"state-broadcaster: TITLE_CHANGE for unknown channel, ignored",
				{ channelId: msg.channelId },
			);
			return;
		}

		// Update in-memory state before resolving displayTitle
		channel.dynamicTitle = msg.title;

		// Resolve displayTitle and broadcast enriched message to UI clients
		const displayTitle = this.resolveDisplayTitle(msg.channelId);
		this.broadcastToChannel(msg.channelId, { ...msg, displayTitle });

		// Debounce DB writes
		this.clearTitleDebounce(msg.channelId);
		this.ctx.titleDebounceTimers.set(
			msg.channelId,
			setTimeout(() => {
				this.ctx.titleDebounceTimers.delete(msg.channelId);
				this.ctx.metaDal.updateDynamicTitle(msg.channelId, msg.title);
			}, TITLE_DEBOUNCE_MS),
		);
	}

	clearTitleDebounce(channelId: string): void {
		const timer = this.ctx.titleDebounceTimers.get(channelId);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.ctx.titleDebounceTimers.delete(channelId);
		}
	}

	handleProcessTitle(msg: AgentProcessTitleMessage): void {
		const channel = this.ctx.channels.get(msg.channelId);
		if (!channel) {
			this.ctx.hubLogger?.log(
				"warn",
				"state-broadcaster: PROCESS_TITLE for unknown channel, ignored",
				{ channelId: msg.channelId },
			);
			return;
		}

		// Update in-memory state before resolving displayTitle
		channel.processTitle = msg.title;

		// Resolve displayTitle and broadcast enriched message to UI clients
		const displayTitle = this.resolveDisplayTitle(msg.channelId);
		this.broadcastToChannel(msg.channelId, { ...msg, displayTitle });

		// Debounce DB writes
		this.clearProcessTitleDebounce(msg.channelId);
		this.ctx.processTitleDebounceTimers.set(
			msg.channelId,
			setTimeout(() => {
				this.ctx.processTitleDebounceTimers.delete(msg.channelId);
				this.ctx.metaDal.updateProcessTitle(msg.channelId, msg.title);
			}, TITLE_DEBOUNCE_MS),
		);
	}

	/**
	 * A terminal's working directory, as its agent says it (#834): kept in
	 * memory for ATTACH_OK and STATE_SYNC, and relayed to the clients attached
	 * to it. Never written to `channels.cwd`, which stays the directory it
	 * started in, and never logged: a directory is user content.
	 */
	handleCwdChange(msg: CwdChangeMessage): void {
		const channel = this.ctx.channels.get(msg.channelId);
		const live = liveCwdOf(msg as unknown as Record<string, unknown>);
		if (!channel || live === null) {
			this.ctx.hubLogger?.log("debug", "state-broadcaster: CWD_CHANGE ignored", {
				channelId: msg.channelId,
				known: channel !== undefined,
			});
			return;
		}
		channel.liveCwd = live;
		this.ctx.hubLogger?.log("debug", "state-broadcaster: CWD_CHANGE", {
			channelId: msg.channelId,
			source: live.source,
			known: live.cwd !== null,
		});
		this.broadcastToChannel(msg.channelId, {
			type: "CWD_CHANGE",
			channelId: msg.channelId,
			...live,
		} satisfies CwdChangeMessage);
	}

	/**
	 * Whether the writer's files panel is open on a terminal (#838): closed
	 * until its writer says otherwise. ATTACH_OK and STATE_SYNC carry it.
	 */
	filesPanelOf(channelId: string): FilesPanelState {
		return { open: this.filesPanelsOpen.has(channelId) };
	}

	/**
	 * Record what the writer's files panel is on a terminal (#838), as the WS
	 * handler lets the write lock's holder say it, and tell every client
	 * attached to the terminal when it changed, that one included. A terminal
	 * the hub does not hold is left alone.
	 */
	setFilesPanel(channelId: string, open: boolean): void {
		if (!this.ctx.channels.has(channelId)) return;
		if (this.filesPanelsOpen.has(channelId) === open) return;
		if (open) this.filesPanelsOpen.add(channelId);
		else this.filesPanelsOpen.delete(channelId);
		this.ctx.hubLogger?.log("debug", "state-broadcaster: FILES_PANEL", { channelId, open });
		this.broadcastToChannel(channelId, {
			type: "FILES_PANEL",
			channelId,
			open,
		} satisfies FilesPanelMessage);
	}

	/** What ATTACH_OK says of a terminal's working directory (#834). */
	cwdFieldsOf(
		channelId: string,
	): Pick<UiAttachOkMessage, "cwd" | "cwdSource" | "foreground" | "otherHost"> {
		return cwdFields(this.ctx.channels.get(channelId)?.liveCwd);
	}

	clearProcessTitleDebounce(channelId: string): void {
		const timer = this.ctx.processTitleDebounceTimers.get(channelId);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.ctx.processTitleDebounceTimers.delete(channelId);
		}
	}

	// ─── Rate limiting ───────────────────────────────────────────────────────

	/**
	 * Sliding-window rate limiter: returns true if the event is allowed.
	 * Keeps at most `maxPerSecond` timestamps within the last 1000ms per channel.
	 */
	rateLimitCheck(store: Map<string, number[]>, channelId: string, maxPerSecond: number): boolean {
		const now = Date.now();
		const cutoff = now - 1000;
		let timestamps = store.get(channelId);
		if (!timestamps) {
			timestamps = [];
			store.set(channelId, timestamps);
		}
		// Evict entries older than 1 second
		while (timestamps.length > 0 && (timestamps[0] ?? 0) < cutoff) {
			timestamps.shift();
		}
		if (timestamps.length >= maxPerSecond) {
			return false;
		}
		timestamps.push(now);
		return true;
	}
}
