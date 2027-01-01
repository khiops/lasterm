// Protocol and runtime constants for lasterm

// PROTOCOL_VERSION is checked by AgentConnection.handleData with strict equality
// (hub closes the connection if the Rust agent version does not match).
export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_SIZE = 10 * 1024 * 1024; // 10 MB
export const DEFAULT_PORT = 4100;
export const PORT_RANGE_START = 4100;
export const PORT_RANGE_END = 4199;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_MISS_LIMIT = 3;
/** How often a browser page asks the hub, with a PING, whether it still answers (#1562). */
export const PING_INTERVAL_MS = 15_000;
/** How long one wait for an answer lasts. */
export const PING_ANSWER_MS = 7_500;
/** The same when the page is shown again, or the network comes back. */
export const PING_WAKE_ANSWER_MS = 3_000;
/** How many waits in a row end without an answer before the connection is given up. */
export const PING_MISS_LIMIT = 2;
export const OUTPUT_BATCH_MS = 16;
export const OUTPUT_BATCH_BYTES = 4096;
export const SNAPSHOT_IDLE_MS = 3000;
export const SNAPSHOT_FORCED_MS = 5000;
export const MAX_CHANNELS_PER_AGENT = 50;
export const SSH_RECONNECT_INITIAL_MS = 1000;
export const SSH_RECONNECT_MAX_MS = 30_000;
export const SSH_RECONNECT_TIMEOUT_MS = 5 * 60 * 1000; // 5 min
export const SESSION_DETACH_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
export const CHUNK_MAX_BYTES = 256 * 1024; // 256 KB
export const CHUNK_FLUSH_MS = 1000;
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_CODE_EXPIRY_MS = 60_000;
export const MAX_ENV_ENTRIES = 100;
export const DEFAULT_CHANNEL_NAME = "Terminal";

/**
 * Resolve the display name for a channel using strict title source mode.
 *
 * Priority:
 *   1. Custom title (F2 rename) — always honored
 *   2. Source-specific title (dynamic/process/static) — only the configured source
 *   3. DEFAULT_CHANNEL_NAME
 *
 * Pure function — no Vue/Pinia deps. Usable in stores, composables, and components.
 */
export function resolveChannelDisplayName(
	channel:
		| { title?: string | null; dynamicTitle?: string | null; processTitle?: string | null }
		| null
		| undefined,
	titleSource: "dynamic" | "static" | "process" = "dynamic",
	staticTitle = "",
): string {
	if (channel?.title) return channel.title;
	switch (titleSource) {
		case "dynamic":
			if (channel?.dynamicTitle) return channel.dynamicTitle;
			break;
		case "process":
			if (channel?.processTitle) return channel.processTitle;
			break;
		case "static":
			if (staticTitle) return staticTitle;
			break;
	}
	// Fallback chain: dynamicTitle → processTitle → default
	if (channel?.dynamicTitle) return channel.dynamicTitle;
	if (channel?.processTitle) return channel.processTitle;
	return DEFAULT_CHANNEL_NAME;
}

export const ErrorCode = {
	AUTH_REQUIRED: "AUTH_REQUIRED",
	AUTH_INVALID: "AUTH_INVALID",
	CHANNEL_NOT_FOUND: "CHANNEL_NOT_FOUND",
	NOT_ATTACHED: "NOT_ATTACHED",
	WRITE_LOCK_HELD: "WRITE_LOCK_HELD",
	HOST_NOT_FOUND: "HOST_NOT_FOUND",
	SSH_FAILED: "SSH_FAILED",
	AGENT_ERROR: "AGENT_ERROR",
	FRAME_TOO_LARGE: "FRAME_TOO_LARGE",
	PROTOCOL_ERROR: "PROTOCOL_ERROR",
	SHELL_NOT_FOUND: "SHELL_NOT_FOUND",
	PERMISSION_DENIED: "PERMISSION_DENIED",
	PTY_SPAWN_FAILED: "PTY_SPAWN_FAILED",
	INVALID_MESSAGE: "INVALID_MESSAGE",
	/** Agent: a newer connection of this same hub took this one's place. */
	DISPLACED: "DISPLACED",
	/**
	 * Agent, with `channelId`: input to that terminal is being dropped, since it
	 * takes no input and its queue is full. Once per gap (#740); the hub tells
	 * the windows showing it with INPUT_DROPPED (#767).
	 */
	INPUT_DROPPED: "INPUT_DROPPED",
	/** Agent: a STOP without `force`, refused while other hubs hold channels there (#127). */
	OTHER_HUBS_HOLD_CHANNELS: "OTHER_HUBS_HOLD_CHANNELS",
	/** REST stop-keeping: the connected agent did not reach a remote daemon. */
	NO_DAEMON_CONNECTION: "NO_DAEMON_CONNECTION",
	AGENT_UPDATE_STORE_ONLY: "AGENT_UPDATE_STORE_ONLY",
	/**
	 * REST connect with `daemon_only` (#701): the host's stored OS is not
	 * known yet, and which way a daemon is reached depends on it (#755).
	 */
	DAEMON_NOT_POSSIBLE: "DAEMON_NOT_POSSIBLE",
	/** Connect with `daemon_only` (#701): nothing listens on the daemon's socket. */
	NO_AGENT_RUNNING: "NO_AGENT_RUNNING",
	/**
	 * Connect with `daemon_only` (#701): the daemon's socket could not be
	 * reached, and the host cannot say whether one listens, or its relay
	 * failed (#755); also an inventory the daemon did not send in time.
	 */
	DAEMON_UNREACHABLE: "DAEMON_UNREACHABLE",
	/** Connect with `daemon_only` (#701): the daemon answered, then refused this hub's AUTH. */
	AGENT_REFUSED_HUB: "AGENT_REFUSED_HUB",
	/** Connect with `daemon_only` (#701): the host's destination changed while connecting. */
	HOST_CHANGED: "HOST_CHANGED",
	SSH_PORTS_ROUTE_CHANGED: "SSH_PORTS_ROUTE_CHANGED",
	/**
	 * Stop-keeping and Replace (#701): the daemon holds a terminal another
	 * host record of this hub tracks; stopping it from here would end it.
	 */
	OTHER_HOST_TERMINALS: "OTHER_HOST_TERMINALS",
	/** Stop-keeping and Replace (#701): the daemon has not said which terminals it holds. */
	AGENT_INVENTORY_UNKNOWN: "AGENT_INVENTORY_UNKNOWN",
	/** Replace (#701): the daemon still runs terminals this hub shows as ended. */
	TERMINALS_SHOWN_ENDED: "TERMINALS_SHOWN_ENDED",
	/** REST PUT host: use stop-keeping before revoking a connected daemon policy. */
	DAEMON_CONNECTED: "DAEMON_CONNECTED",
	/** REST: the host has no agent connected to this hub, so there is nobody to ask (#576), including POST /api/hosts/:id/agent/stop-keeping. */
	HOST_NOT_CONNECTED: "HOST_NOT_CONNECTED",
	/**
	 * SPAWN, and the restart route: the host is away. The hub lost it and is
	 * reaching for it again, or lost it while the terminal was starting. Says
	 * nothing about the terminal: started again once the host is back, it may
	 * well run (#605). Also a SPAWN marked `automatic` on a host its user
	 * disconnected, which nothing but that user brings back (#648).
	 */
	HOST_UNREACHABLE: "HOST_UNREACHABLE",
	/** SessionManager refuses host actions while Replace holds its stop marker. */
	HOST_BUSY: "HOST_BUSY",
	/**
	 * REST, reconnect, disconnect and POST /api/hosts/:id/agent/stop-keeping: closing this host's connection would end
	 * terminals. Consent is read by readHostConnectionBody or readStopKeepingBody (#648).
	 * DELETE /api/hosts/:id also counts tracked terminals, with force in the query (#910).
	 */
	TERMINALS_WOULD_END: "TERMINALS_WOULD_END",
	/**
	 * REST, disconnect, reconnect, DELETE /api/sessions/:id, stop-keeping and
	 * replace: closing this host's connection would stop uploads to it, which
	 * the request did not say to (#833). Forced, they are interrupted, and a
	 * retry resumes them.
	 */
	TRANSFERS_WOULD_STOP: "TRANSFERS_WOULD_STOP",
	/**
	 * DELETE /api/hosts/:id: transfersOn counts uploads Disconnect would stop:
	 * preparation, operations in flight, folder creation, or a source present
	 * and files queued, sending or verifying. No force overrides this refusal.
	 * An upload whose remaining files only wait on a conflict answer is not
	 * counted; its rows are deleted with the host (#910).
	 */
	TRANSFERS_RUNNING: "TRANSFERS_RUNNING",
	/** REST: neither the machine nor the hub has a log to give about it (#1339). */
	NO_LOGS: "NO_LOGS",
	/** REST: the agent installed on the host does not know how to give its logs (#1339). */
	AGENT_TOO_OLD: "AGENT_TOO_OLD",
	/** REST: the logs of a machine could not be read (#1339). */
	LOGS_UNREADABLE: "LOGS_UNREADABLE",
	/** REST, connect, reconnect, disconnect and POST /api/hosts/:id/agent/stop-keeping: the host is the local one, which has no connection to act on (#648). */
	NOT_SSH_HOST: "NOT_SSH_HOST",
	/** REST: the host's agent did not answer in time (#576). */
	AGENT_TIMEOUT: "AGENT_TIMEOUT",
	/**
	 * SPAWN, and the host menu's Connect: the person asked for an SSH password
	 * or key passphrase cancelled, so the host was not reached. Nothing failed:
	 * a pane shows no reason for it, and no toast says it (#812). Also the
	 * `code` of a TEST_CONNECT_FAIL the same cancel ended (#815).
	 */
	AUTH_CANCELLED: "AUTH_CANCELLED",
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * What a final screen's redraw starts with (#933): the whole screen as the
 * scroll region, origin and insert modes off, autowrap on, and US ASCII in
 * G0 to G3 with G0 shifted in. `serialized` and the character sets it ends
 * with assume that state, which the output before it may have changed.
 */
export const FINAL_SCREEN_REDRAW_PREFIX =
	"\x1b[r\x1b[?6l\x1b[4l\x1b[?7h\x1b(B\x1b)B\x1b*B\x1b+B\x0f";
