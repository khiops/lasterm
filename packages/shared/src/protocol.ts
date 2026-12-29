// lasterm Protocol message types
//
// Naming strategy for ambiguous messages:
// - Messages that differ between agent and UI contexts use a prefix: Agent* / Ui*
// - Messages identical in both contexts are defined once and shared
//
// Wire format: snake_case (codec handles conversion at boundaries)
// TypeScript interfaces: camelCase

import type { ChannelStatus, HostArch, HostOs, SessionStatus } from "./entities.js";
import type {
	TransferAcceptedMessage,
	TransferCancelMessage,
	TransferConflictMessage,
	TransferDiscardMessage,
	TransferDoneMessage,
	TransferErrorMessage,
	TransferProgressMessage,
	TransferResolveMessage,
	TransferResumeMessage,
	TransferRetryMessage,
	TransferStartMessage,
	TransferStateMessage,
	TransferSyncEntry,
} from "./transfer-protocol.js";

// ---------------------------------------------------------------------------
// Shared sub-types
// ---------------------------------------------------------------------------

export interface SnapshotData {
	serialized: string;
	cols: number;
	rows: number;
	cursorX: number;
	cursorY: number;
	/** The program is in the alternate screen (#1012). Absent from an older agent. */
	alternateScreen?: boolean;
	/**
	 * Every input mode the program set, as escape sequences that set each one
	 * whatever a terminal held before (#1012). Absent from an older agent.
	 */
	inputModes?: string;
}

// ---------------------------------------------------------------------------
// Hub ↔ Agent messages
// ---------------------------------------------------------------------------

/** Agent → Hub: first message after connection, announces capabilities */
export interface HelloMessage {
	type: "HELLO";
	version: number; // always 1 for MVP
	agentVersion: string;
	capabilities: string[]; // "multiplex", "snapshot", "resize"
	visualHints?: {
		badge?: { text: string; color: string };
		themeOverlay?: Record<string, string>;
	};
	availableShells?: string[];
	defaultShell?: string;
	/**
	 * The folder the agent keeps its log files in, on its own machine (#1339).
	 * Absent from an older agent, and from one that has no such folder.
	 */
	logsDir?: string;
}

/**
 * What a terminal's environment starts from (#576): the agent's own
 * environment, or only the variables programs need to run, taken from it.
 */
export type EnvMode = "minimal" | "inherit";

/** Hub → Agent: spawn a new PTY channel */
export interface AgentSpawnMessage {
	type: "SPAWN";
	requestId: string;
	channelId?: string;
	shell?: string;
	args?: string[];
	cwd?: string;
	/** Set after `envUnset`: the scopes', the launch profile's and the request's. */
	env?: Record<string, string>;
	cols: number;
	rows: number;
	directProcess?: boolean;
	elevated?: boolean;
	elevationSecret?: string;
	elevationMethod?: string;
	customCommand?: string;
	/** Required: an agent answers a SPAWN without it with INVALID_MESSAGE. */
	envMode: EnvMode;
	/** Removed from the base before `env` is applied: what a profile set to `null`. */
	envUnset?: string[];
	/** A login shell: a Unix agent adds `-l` for a shell known to take it. */
	loginShell?: boolean;
	/**
	 * The launch profile's `reportDirectory` (#839): a Windows agent starts a
	 * PowerShell whose `args` run nothing of their own with a prompt that
	 * reports its directory. Left out when off.
	 */
	reportDirectory?: boolean;
}

/**
 * Hub → Agent: the variables a terminal would start with in `mode`, before
 * the profile changes anything.
 */
export interface AgentEnvQueryMessage {
	type: "ENV_QUERY";
	requestId: string;
	mode: EnvMode;
}

/**
 * Agent → Hub: the answer to ENV_QUERY. The values can be secrets: never
 * logged, never stored.
 */
export interface AgentEnvMessage {
	type: "ENV";
	requestId: string;
	env: Record<string, string>;
	/** The OS the agent runs on: "linux", "windows", "darwin"… */
	os: string;
}

/**
 * Hub → Agent: list the folder `path`, names starting with `.` too when
 * `hidden` (#1201). Answered with FILES_ENTRIES, or FILES_ERR.
 */
export interface AgentFilesListMessage {
	type: "FILES_LIST";
	requestId: string;
	path: string;
	hidden: boolean;
}

/** Hub → Agent: what `path` is, a link not followed (#1201). */
export interface AgentFilesStatMessage {
	type: "FILES_STAT";
	requestId: string;
	path: string;
}

/** One entry of FILES_ENTRIES, as the wire carries it (camelCase once decoded). */
export interface AgentFileEntry {
	name: string;
	kind: "file" | "directory" | "symlink" | "other";
	size: number | null;
	mtimeMs: number | null;
	mode: number | null;
	attributes: number | null;
	owner: string | null;
	group: string | null;
	linkTarget?: string;
	linkKind?: "file" | "directory" | "other" | "missing";
}

/**
 * Agent → Hub: entries answering FILES_LIST, a batch at a time, the last with
 * `done`; or the one entry answering FILES_STAT. Names, owners and groups are
 * the user's: never logged.
 */
export interface AgentFilesEntriesMessage {
	type: "FILES_ENTRIES";
	requestId: string;
	entries: AgentFileEntry[];
	done: boolean;
}

/** Agent → Hub: why FILES_LIST or FILES_STAT failed. */
export interface AgentFilesErrMessage {
	type: "FILES_ERR";
	requestId: string;
	code: string;
	message: string;
}

/** Agent → Hub: PTY spawned successfully */
export interface AgentSpawnOkMessage {
	type: "SPAWN_OK";
	requestId: string;
	channelId: string;
}

/** Agent → Hub: PTY spawn failed */
export interface AgentSpawnErrMessage {
	type: "SPAWN_ERR";
	requestId: string;
	code: string; // "SHELL_NOT_FOUND", "PERMISSION_DENIED", etc.
	message: string;
}

/** Hub → Agent: send user input to a channel's PTY */
export interface InputMessage {
	type: "INPUT";
	channelId: string;
	data: Uint8Array;
}

/**
 * UI → Hub, and Hub → Agent: chunk `seq` of a paste (#1014), the text without
 * markers, which the agent writes itself. The UI's `pasteId` is its own; the
 * hub sends the agent an id of its own and maps the answers back.
 */
export interface PasteMessage {
	type: "PASTE";
	channelId: string;
	pasteId: number;
	seq: number;
	data: Uint8Array;
	last: boolean;
}

/** UI → Hub, and Hub → Agent: stop a paste (#1014). */
export interface PasteCancelMessage {
	type: "PASTE_CANCEL";
	channelId: string;
	pasteId: number;
}

/**
 * Agent → Hub, and Hub → UI: the terminal took chunk `seq` of the paste; for
 * a bracketed paste's last chunk, its end marker too (#1014).
 */
export interface PasteAckMessage {
	type: "PASTE_ACK";
	channelId: string;
	pasteId: number;
	seq: number;
}

/** Why a paste ended before its end (#1014). */
export type PasteClosedReason =
	| "cancelled"
	| "superseded"
	| "out_of_order"
	| "overflow"
	| "connection"
	| "unknown"
	| "unsupported"
	| "agent_lost";

/**
 * Agent → Hub, and Hub → UI: the paste ended before its end (#1014).
 * `written` is how many of its data bytes reached the terminal, from the
 * agent; absent when the hub closed it (`unsupported`, `agent_lost`).
 */
export interface PasteClosedMessage {
	type: "PASTE_CLOSED";
	channelId: string;
	pasteId: number;
	reason: PasteClosedReason;
	written?: number;
}

/** Agent → Hub (also Hub → UI): PTY output data */
export interface OutputMessage {
	type: "OUTPUT";
	channelId: string;
	seq: number;
	ts: string; // ISO 8601
	data: Uint8Array;
}

/** Hub → Agent (also UI → Hub): resize PTY */
export interface ResizeMessage {
	type: "RESIZE";
	channelId: string;
	cols: number;
	rows: number;
}

/** Hub → Agent: request a terminal snapshot */
export interface SnapshotReqMessage {
	type: "SNAPSHOT_REQ";
	channelId: string;
}

/** Agent → Hub: terminal snapshot response */
export interface AgentSnapshotResMessage {
	type: "SNAPSHOT_RES";
	channelId: string;
	snapshot: SnapshotData;
	lastSeq: number;
}

/** Hub → Agent: attach to an existing channel (re-connect after drop) */
export interface AgentAttachMessage {
	type: "ATTACH";
	channelId: string;
	/**
	 * Echoed in the ATTACH_OK or the ERROR that answers this ATTACH, and in
	 * nothing else: an ERROR about the same channel for another reason, an
	 * INPUT's, does not answer it (#767).
	 */
	requestId: string;
}

/** Agent → Hub: attach acknowledged, includes current snapshot */
export interface AgentAttachOkMessage {
	type: "ATTACH_OK";
	channelId: string;
	/** The ATTACH's, echoed. Absent from an agent older than it (#767). */
	requestId?: string;
	snapshot: SnapshotData;
	lastSeq: number;
}

/** Agent → Hub: PTY exited */
export interface ChannelExitMessage {
	type: "CHANNEL_EXIT";
	channelId: string;
	exitCode: number;
	signal?: string;
	/**
	 * The terminal's final screen, when its program ended by itself (#933).
	 * Absent from an older agent, for a terminal the hub destroyed, and for a
	 * screen too large to carry.
	 */
	screen?: SnapshotData;
}

/** Hub → Agent: destroy a channel and its PTY */
export interface DestroyMessage {
	type: "DESTROY";
	channelId: string;
}

/** Hub → Agent: liveness check */
export interface HeartbeatMessage {
	type: "HEARTBEAT";
	ts: string; // ISO 8601
}

/** Agent → Hub: liveness acknowledgement */
export interface HeartbeatAckMessage {
	type: "HEARTBEAT_ACK";
	ts: string; // ISO 8601, echoed from HEARTBEAT
}

/** Either direction: structured error */
export interface ErrorMessage {
	type: "ERROR";
	code: string;
	message: string;
	channelId?: string;
	hostId?: string;
	/**
	 * The request this ERROR answers, and none other. Agent → Hub, on the ERROR
	 * that answers an ATTACH only: that ATTACH's request id (#767). Hub → UI, on
	 * every ERROR that answers a SPAWN naming one: that SPAWN's (#777). Absent
	 * from every other ERROR.
	 */
	requestId?: string;
	/**
	 * Agent → Hub, on `OTHER_HUBS_HOLD_CHANNELS` only: how many channels other
	 * hubs hold on the daemon that refused a STOP (#127). Absent on every other
	 * ERROR.
	 */
	otherOwnerChannels?: number;
	/**
	 * Hub → UI, on `HOST_UNREACHABLE` only: the status of the host's session as
	 * the hub knows it when it refuses, the one SESSION_STATE carries (#605).
	 * `disconnected` while the hub reaches for the host again; `active` when
	 * the host came back over another connection while the terminal waited on
	 * the one that went. For a host its user disconnected, whatever its session
	 * is, `closed` when it has none (#648).
	 */
	hostStatus?: SessionStatus;
	/**
	 * Hub → UI, on `CHANNEL_DEAD` answering an ATTACH only: what the terminal
	 * last printed, as far as the spool still holds it (#927). Absent on every
	 * other ERROR, and from a hub older than that.
	 */
	lastOutput?: EndedOutput;
	/**
	 * Hub → UI, on `CHANNEL_DEAD` answering an ATTACH only: the end it is
	 * about, as `ChannelStateMessage.endId` names it, and that end's exit code
	 * and reason, each when the hub holds one (#932).
	 */
	endId?: string;
	exitCode?: number;
	endReason?: ChannelEndReason;
}

/**
 * An ended terminal's last output, for a pane to show under its exit card
 * (#927): the newest snapshot and the output stored after it, or, with no
 * snapshot, all its output from the start. What is sent always continues
 * where it starts — the snapshot, or an empty screen — and fits one message.
 */
export interface EndedOutput {
	snapshot: SnapshotData | null;
	/** The output after the snapshot, as one element; empty when there is none to send. */
	tail: Uint8Array[];
	/** There was output to send and it was not sent: too large, or its snapshot was. */
	truncated?: true;
	/**
	 * The terminal's last size, which the pane draws the replay at. Resizes are
	 * not stored: output first drawn at another size is redrawn at this one.
	 */
	cols: number;
	rows: number;
}

/** Agent → Hub (daemon mode): metadata for each alive channel on hub connect/reconnect */
export interface AgentChannelStateMessage {
	type: "AGENT_CHANNEL_STATE";
	channelId: string;
	title: string;
	pid: number;
	alive: boolean;
}

/**
 * Agent → Hub (daemon mode, `stop-accepted`): the daemon took the STOP and is
 * shutting down; its connection ends once its terminals are torn down. A
 * close counts as the stop only after this (#700).
 */
export interface StopAcceptedMessage {
	type: "STOP_ACCEPTED";
}

/** Agent → Hub (daemon mode): sentinel marking end of AGENT_CHANNEL_STATE enumeration */
export interface ChannelStateEndMessage {
	type: "CHANNEL_STATE_END";
	/**
	 * How many channels other hubs hold on this daemon. Informational: those
	 * channels are not this hub's to act on, and the agent does not even say
	 * which they are (#127). Every agent since 0.13.0 sends it.
	 */
	otherOwnerChannels: number;
}

/**
 * Hub → Agent (daemon mode): the first frame after HELLO, which a daemon
 * requires before it acts on anything else.
 *
 * `token` is checked against the daemon's `auth.json` when it has one.
 * `hubKey` names the hub, so the daemon can give each hub its own channels;
 * it is this hub's secret and is never logged on either side (#127). A daemon
 * refuses an AUTH without it, or with an empty one.
 */
export interface AgentAuthMessage {
	type: "AUTH";
	token: string;
	hubKey: string;
}

/**
 * Hub → Agent (daemon mode): stop the daemon.
 *
 * Without `force`, a daemon still holding channels of other hubs refuses with
 * `ERROR { code: OTHER_HUBS_HOLD_CHANNELS }` and stops nothing. Otherwise it
 * shuts down as it does on SIGTERM, which ends every channel it holds.
 */
export interface AgentStopMessage {
	type: "STOP";
	force: boolean;
}

/** The longest time one LOG_DETAIL can ask for: 24 hours, in milliseconds. */
export const LOG_DETAIL_MAX_MS = 86_400_000;

/**
 * Hub → Agent (`log-detail`, #1339): what this hub wants of the agent's
 * detailed logging from now on, in place of what it asked before. `remainingMs`
 * is a whole number from 1 to `LOG_DETAIL_MAX_MS`; past it the wish ends by
 * itself. No answer: a value out of range gets the ERROR of any message that
 * cannot be read, and changes nothing.
 */
export type AgentLogDetailMessage =
	| { type: "LOG_DETAIL"; level: "off" }
	| { type: "LOG_DETAIL"; level: "debug" | "trace"; remainingMs: number };

/** Agent → Hub: terminal title changed (OSC 0/2) */
export interface AgentTitleChangeMessage {
	type: "TITLE_CHANGE";
	channelId: string;
	title: string; // already sanitized by agent
	displayTitle?: string;
}

/** Agent → Hub: foreground process name changed (polled from PTY PID). */
export interface AgentProcessTitleMessage {
	type: "PROCESS_TITLE";
	channelId: string;
	title: string;
	displayTitle?: string;
}

/**
 * Where the directory of a CWD_CHANGE came from (#834).
 *
 * - `shell`: the shell said so in its output (OSC 7, OSC 9;9, OSC 633;P;Cwd=,
 *   OSC 1337;CurrentDir=). With `cwd: null`, it said it is on `otherHost`.
 * - `process`: read from the shell's process. With `cwd: null`, the process
 *   cannot tell: its directory is gone, it cannot be read, or it does not
 *   follow the shell's (PowerShell).
 * - `start`: the directory the agent started the terminal in, before any read.
 */
export type CwdSource = "shell" | "process" | "start";

/** What a terminal's working directory is now, as a CWD_CHANGE says it. */
export interface LiveCwd {
	/** Null when unknown. */
	cwd: string | null;
	source: CwdSource;
	/** False while a program holds the terminal; absent where it cannot be read (Windows). */
	atPrompt?: boolean;
	/** The program holding the terminal, when it is not the shell. */
	foreground?: string;
	/** The host a session nested in the terminal is on, when the shell reported another host. */
	otherHost?: string;
}

/**
 * Agent → Hub, and Hub → the clients attached to the channel: a terminal's
 * working directory as it is now (#834). Sent when it changes, and in answer
 * to CWD_QUERY. The directory is user content: never logged, on either side.
 */
export interface CwdChangeMessage extends LiveCwd {
	type: "CWD_CHANGE";
	channelId: string;
}

/**
 * Hub → Agent: read a terminal's working directory afresh (#834). Answered
 * with CWD_CHANGE, or with `ERROR { code: CHANNEL_NOT_FOUND, channelId }`.
 */
export interface AgentCwdQueryMessage {
	type: "CWD_QUERY";
	channelId: string;
}

/** Agent → Hub: terminal bell (BEL character, \x07) */
export interface AgentBellMessage {
	type: "BELL";
	channelId: string;
}

/** Agent → Hub: OSC 9 desktop notification */
export interface AgentNotificationMessage {
	type: "NOTIFICATION";
	channelId: string;
	message: string;
}

/**
 * Hub → UI, to the clients attached to the channel: input typed into this
 * terminal was dropped, since it takes no input. Relayed from the agent's
 * `ERROR { code: INPUT_DROPPED }`, once per gap as the agent says it (#767).
 */
export interface InputDroppedMessage {
	type: "INPUT_DROPPED";
	channelId: string;
}

/** Agent → Hub: structured log line (forwarded to hub log sink) */
export interface AgentLogMessage {
	type: "LOG";
	channelId: string;
	level: string;
	msg: string;
}

// ---------------------------------------------------------------------------
// Hub ↔ UI messages (WebSocket)
// ---------------------------------------------------------------------------

/** UI → Hub: authenticate the WebSocket connection */
export interface AuthMessage {
	type: "AUTH";
	token: string;
	/**
	 * A ULID naming the window this socket belongs to: the same across the
	 * window's reloads and reconnections, never the same in two windows (#846).
	 * The hub recognises by it, under the same token, a write lock's holder
	 * that comes back within the grace, and gives it the lock back. Absent from
	 * a client older than that, whose holder hands the lock on at once.
	 */
	windowId?: string;
}

/** Hub → UI: authentication succeeded */
export interface AuthOkMessage {
	type: "AUTH_OK";
	clientId: string;
	/**
	 * This hub echoes a SPAWN's `requestId` in the SPAWN_OK and in every ERROR
	 * that answers it, so an ERROR without it answers something else (#777).
	 * Absent from a hub older than that: its answers name no SPAWN.
	 */
	echoesSpawnRequestId?: boolean;
}

/** Hub → UI: authentication failed */
export interface AuthFailMessage {
	type: "AUTH_FAIL";
	message: string;
}

/**
 * Hub → UI: someone disconnected this device from the list of devices (#96). The hub closes the
 * socket right after. The window says so, and does not connect again until someone asks it to:
 * its credential still works.
 */
export interface DisconnectedMessage {
	type: "DISCONNECTED";
}

/** UI → Hub: request to spawn a channel on a host */
export interface UiSpawnMessage {
	type: "SPAWN";
	hostId: string;
	/**
	 * A ULID naming this SPAWN, echoed in the SPAWN_OK and in every ERROR that
	 * answers it (#777). The client's socket carries every ERROR the hub has
	 * for it, most of them naming no host, and only this tells its answer from
	 * the rest. Optional: a client older than it sends none.
	 */
	requestId?: string;
	shell?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	groupId?: string;
	cols?: number;
	rows?: number;
	directProcess?: boolean;
	launchProfileId?: string;
	elevated?: boolean;
	/**
	 * Restart a terminal that has died, keeping it the same terminal.
	 *
	 * A dead channel has no session and no agent left — the hub it belonged to
	 * may be gone — so bringing it back is a spawn, not a restart of something
	 * running. Naming its id here keeps the tab, the scrollback and the
	 * settings that hang off it, where a plain spawn would leave the dead one
	 * behind and open a stranger beside it.
	 */
	reuseChannelId?: string;
	/**
	 * Nobody asked for this start: a pane following "When a terminal ends", or
	 * waiting for its host (#605). On a host its user disconnected, the hub
	 * refuses it with HOST_UNREACHABLE rather than connect the host again,
	 * which only that user's own gesture does (#648). Anywhere else it changes
	 * nothing.
	 */
	automatic?: boolean;
	/**
	 * A folder opened from File Explorer (#1236): this computer's path. The hub
	 * refuses the SPAWN with INVALID_INPUT, before any session is acquired, when
	 * the host does not exist or its stored type is not `local`. The connection
	 * the SPAWN then uses is not checked: one still open under a host converted
	 * to `local` meanwhile can receive the path (accepted in #1236). Absent:
	 * false.
	 */
	localOnly?: boolean;
	/** A named choice from Explorer. Require the exact local profile and directory. */
	explorerProfile?: boolean;
}

/** Hub → UI: channel spawned successfully */
export interface UiSpawnOkMessage {
	type: "SPAWN_OK";
	channelId: string;
	hostId: string;
	sessionId: string;
	/** The SPAWN's, echoed; absent when it named none (#777). */
	requestId?: string;
	/** As on ATTACH_OK (#1012): the pane brackets its pastes itself. Absent from an older hub. */
	adaptsInput?: boolean;
	/** As on ATTACH_OK (#1014): the pane sends its pastes as PASTE chunks. Absent from an older hub. */
	streamsPaste?: boolean;
}

/** UI → Hub: attach this client to an existing channel */
export interface UiAttachMessage {
	type: "ATTACH";
	channelId: string;
}

/** Hub → UI: attach acknowledged, includes snapshot + tail for replay */
export interface UiAttachOkMessage {
	type: "ATTACH_OK";
	channelId: string;
	snapshot: SnapshotData | null;
	tail: Uint8Array[];
	writeLockHolder: string | null;
	cached: boolean;
	/**
	 * Output between this snapshot and now was dropped rather than sent.
	 *
	 * A terminal stream is stateful: escape sequences set attributes, move the
	 * cursor, enter and leave the alternate screen. A piece of one cut anywhere
	 * but a boundary leaves the emulator in a state nobody chose, and it shows
	 * something wrong without ever saying so. When there is more than can be
	 * sent, the snapshot goes alone — a screen that is coherent and old — and
	 * this says the rest is missing so the pane can too.
	 */
	truncated?: boolean;
	dynamicTitle?: string;
	processTitle?: string;
	displayTitle?: string;
	/**
	 * The terminal's size: its PTY's, which every pane but the deciding one
	 * draws it at (#831). Absent from a hub older than that.
	 */
	cols?: number;
	rows?: number;
	/**
	 * The terminal's working directory as its agent last said it (#834), null
	 * when unknown. Absent, with `cwdSource`, until the agent has said it.
	 */
	cwd?: string | null;
	cwdSource?: CwdSource;
	/** The host a session nested in the terminal is on, when it reported one (#1196). */
	otherHost?: string;
	/** The program holding the terminal, when it is not the shell. */
	foreground?: string;
	/**
	 * Whether the writer's files panel is open on this terminal (#838), as the
	 * hub keeps it. Absent from a hub older than that.
	 */
	filesPanel?: FilesPanelState;
	/**
	 * Whether the agent that takes this terminal's input now writes paste
	 * markers and cursor keys in its program's form, so the pane brackets its
	 * pastes itself (#1012). Absent from an older hub.
	 */
	adaptsInput?: boolean;
	/**
	 * Whether the agent that takes this terminal's input takes a paste as
	 * PASTE chunks, so the pane streams its pastes (#1014). Absent from an
	 * older hub.
	 */
	streamsPaste?: boolean;
}

/**
 * The files panel of a terminal's writer, as the hub keeps it per terminal, in
 * memory (#838): open when the window holding the write lock has its panel
 * open and attached to that terminal. Closed until a writer says otherwise.
 */
export interface FilesPanelState {
	open: boolean;
}

/**
 * Both ways (#838). UI → Hub: the window holding the terminal's write lock
 * says whether its files panel is open on it, and nobody else may: from any
 * other client it is refused with `ERROR { code: WRITE_LOCK_DENIED }`. Hub →
 * UI: the state changed, told to every client attached to the terminal, that
 * one included. A writer's panel is open on one terminal at a time: its
 * opening on one closes it on every other the same client holds the lock on.
 */
export interface FilesPanelMessage {
	type: "FILES_PANEL";
	channelId: string;
	open: boolean;
}

/**
 * Hub → UI: the size of a terminal's PTY changed (#831).
 *
 * A terminal has one size, and one client decides it: the one holding its
 * write lock. Sent to every client attached to the channel, that one
 * included, whenever the size changes; a client attaching reads it in
 * ATTACH_OK.
 */
export interface ChannelSizeMessage {
	type: "CHANNEL_SIZE";
	channelId: string;
	cols: number;
	rows: number;
}

/**
 * Hub → UI, to every client: a terminal's recording started, ended, or an
 * automatic start was refused (#80). `title`, `hostLabel` and `startedAt`
 * come with a start, so a pane can name the file it saves without a fetch.
 */
export interface RecordingStateMessage {
	type: "RECORDING_STATE";
	channelId: string;
	recordingId: string | null;
	title?: string;
	hostLabel?: string;
	startedAt?: string;
	endReason?: string;
	refused?: "cap" | "storage";
}

/** UI → Hub: detach this client from a channel (keep channel alive) */
export interface DetachMessage {
	type: "DETACH";
	channelId: string;
}

// --- Write-lock messages ---

/** UI → Hub: claim exclusive write access for this client */
export interface WriteClaimMessage {
	type: "WRITE_CLAIM";
	channelId: string;
}

/** UI → Hub: voluntarily release write lock */
export interface WriteReleaseMessage {
	type: "WRITE_RELEASE";
	channelId: string;
}

/** UI → Hub (privileged): forcibly steal write lock from current holder */
export interface WriteForceMessage {
	type: "WRITE_FORCE";
	channelId: string;
}

/** Hub → UI (to current lock holder): another client wants write access */
export interface WriteRequestMessage {
	type: "WRITE_REQUEST";
	channelId: string;
	fromClientId: string;
}

/** Hub → UI (to requester): write lock granted */
export interface WriteGrantMessage {
	type: "WRITE_GRANT";
	channelId: string;
	toClientId: string;
}

/** Hub → UI (to requester): write lock denied */
export interface WriteDenyMessage {
	type: "WRITE_DENY";
	channelId: string;
	toClientId: string;
}

/** Hub → UI (to current holder): write lock was forcibly revoked */
export interface WriteRevokedMessage {
	type: "WRITE_REVOKED";
	channelId: string;
}

/** Hub → UI: current write lock state for a channel */
export interface WriteLockMessage {
	type: "WRITE_LOCK";
	channelId: string;
	holder: string | null; // clientId or null
	/**
	 * With `holder: null`: the lock is kept for the holder that just left, in
	 * case its window comes back within the grace (#846). Nobody types into the
	 * terminal or resizes it meanwhile; a WRITE_CLAIM or WRITE_FORCE still takes
	 * the lock, and ends the wait. Absent when the lock is simply free.
	 */
	reserved?: true;
}

// --- State notifications ---

/** Hub → UI: session lifecycle state change */
export interface SessionStateMessage {
	/** StateBroadcaster.agentStatusOn sets true only for a live remote daemon connection. */
	connectedThroughRemoteDaemon?: boolean;
	type: "SESSION_STATE";
	sessionId: string;
	hostId: string;
	status: SessionStatus;
	/**
	 * Set only when the agent serving this host holds channels of other hubs,
	 * as its `CHANNEL_STATE_END` last said. Informational: this hub neither
	 * sees nor touches them, but replacing that agent would end them (#127).
	 */
	otherOwnerChannels?: number;
	/**
	 * Set only when the agent answering here is older than the one this hub
	 * carries.
	 *
	 * A hub deploys an agent matched to itself, so an older one was started by
	 * an older hub and is still there — a remote daemon holding terminals, most
	 * often (#79). Its terminals are worth more than a version number, so
	 * nothing is done about it: it is said, and the person decides (#456). A
	 * newer agent, or one whose version the hub cannot read, is not reported
	 * (#809).
	 *
	 * The hub sends the comparison rather than its ingredients, because it is
	 * the side that knows both and the client would otherwise need a second
	 * request to learn the hub's own version.
	 */
	outdatedAgent?: { running: string; expected: string };
	/**
	 * Set only when the SSH server of the connection serving this host refused
	 * the SFTP subsystem, as the hub asked once connected (#722). Not an error:
	 * the hub sends its agent over the SSH command channel instead, and a client
	 * says so as a note on the host.
	 */
	sftpUnavailable?: boolean;
	/**
	 * Set only when the host keeps a daemon (#79) and this hub saw its SSH
	 * server refuse the socket forwarding a daemon is reached through (#765).
	 * The hub reaches the daemon through a relay there, and the host's
	 * terminals still outlive its connection (#755); a client says so as a
	 * note on the host.
	 */
	socketForwardingRefused?: boolean;
	/**
	 * Set only while the host's connection runs its agent on stdio although
	 * the host keeps a daemon, because the Windows host's SSH session does not
	 * let a process outlive it: the agent's own words for why (#755). Absent
	 * once a later connection reaches a daemon, or the host is disconnected.
	 * A client says so as a note on the host.
	 */
	remoteDaemonUnavailable?: string;
	/**
	 * Set only while the host's user has disconnected it (#648): the hub does
	 * not reach for it again until someone acts on it. Absent from every
	 * SESSION_STATE sent once they have.
	 */
	disconnectedByUser?: boolean;
}

/**
 * Why a terminal ended, when the hub ended it itself (#580).
 *
 * - `killed`: someone stopped that terminal, or its session, on purpose: a
 *   kill (`DELETE /api/channels/:id`), a session closed
 *   (`DELETE /api/sessions/:id`), a restart that ended its shell and then
 *   failed (`POST /api/channels/:id/restart`, #1113). Never undone by "When a
 *   terminal ends", whether the pane saw the end or found it later.
 * - `stopped`: it ended with its agent or its hub, as a whole was stopped: the
 *   agent replaced, the hub quitting. Nobody aimed at that terminal. A pane
 *   that sees it happen leaves it be, rather than race the replacement or the
 *   quit; one that finds it later follows the setting, as for a shell that
 *   exited (#592).
 *
 * A shell that exited, or a terminal the hub found gone, carries no reason.
 *
 * The hub stores it with the end (`channels.end_reason`) and clears it when
 * the terminal runs again, so that it reaches a pane that finds the end
 * later: in the channel list (`end_reason`), and for `killed` or
 * `ssh_daemon_detached` in STATE_SYNC.
 */
export type ChannelEndReason = "killed" | "stopped" | "ssh_daemon_lost" | "ssh_daemon_detached";

/** Hub → UI: channel lifecycle state change */
export interface ChannelStateMessage {
	type: "CHANNEL_STATE";
	channelId: string;
	sessionId: string;
	status: ChannelStatus;
	exitCode?: number;
	/**
	 * Only on a `dead` report, when the hub ended the terminal itself. A pane
	 * never restarts or closes on such an end as it happens (#580). The hub
	 * stores it, so a pane that finds the end later knows it too, and keeps
	 * asking over a `killed` one (#592).
	 */
	endReason?: ChannelEndReason;
	/**
	 * Only on a `dead` report: the id the hub gave this end of the terminal,
	 * new at each end (#932). Absent for an end recorded before end ids.
	 */
	endId?: string;
}

/**
 * Hub → UI: a new channel was just created on this hub.
 * Broadcast to all connected clients so observers learn about channels
 * spawned by other clients without a manual fetchChannels.
 * Carries creation-time fields only (no groupId, title, or icon —
 * those are not yet persisted at spawn time).
 */
export interface ChannelCreatedMessage {
	type: "CHANNEL_CREATED";
	hostId: string;
	channelId: string;
	sessionId: string;
	/** Absent for a terminal with no shell of its own: its agent's default (#583). */
	shell?: string;
	args?: string[];
	cwd?: string;
	cols: number;
	rows: number;
	status: ChannelStatus;
	displayTitle: string;
	createdAt: string;
	updatedAt: string;
}

/** Hub → UI: full state snapshot sent immediately after AUTH_OK */
export interface StateSyncMessage {
	type: "STATE_SYNC";
	sessions: Array<{
		/** Same live connection fact as SessionStateMessage.connectedThroughRemoteDaemon. */
		connectedThroughRemoteDaemon?: boolean;
		sessionId: string;
		hostId: string;
		status: SessionStatus;
		/** Set only when the agent is older. See SessionStateMessage. */
		outdatedAgent?: { running: string; expected: string };
		/** Set only when other hubs hold channels there. See SessionStateMessage. */
		otherOwnerChannels?: number;
		/** Set only when the server refused SFTP. See SessionStateMessage. */
		sftpUnavailable?: boolean;
		/** Set only when the server refused socket forwarding. See SessionStateMessage. */
		socketForwardingRefused?: boolean;
		/** Set only while no daemon can be kept there. See SessionStateMessage. */
		remoteDaemonUnavailable?: string;
	}>;
	/**
	 * The hosts their user disconnected, sessions or not: a host whose
	 * connection ran its terminals has none left (#648). Absent when there
	 * are none.
	 */
	userDisconnectedHosts?: string[];
	/**
	 * The uploads the hub holds as interrupted, those a hub restart left
	 * included (#860), for a window to offer to resume or discard. Absent when
	 * there are none.
	 */
	transfers?: TransferSyncEntry[];
	/**
	 * Every channel the hub holds that has not ended, and any retained dead
	 * channels whose reason is `killed` or `ssh_daemon_detached`. A window
	 * that missed the live event can preserve detached panes and suppress
	 * automatic restart. Other channels absent from here have ended or are unknown.
	 */
	channels: Array<{
		channelId: string;
		sessionId: string;
		status: ChannelStatus;
		exitCode?: number;
		displayTitle?: string;
		/** Only on a `dead` entry: `killed` or `ssh_daemon_detached`. */
		endReason?: ChannelEndReason;
		/** As in ATTACH_OK (#834): on a channel that has not ended, once its agent said it. */
		cwd?: string | null;
		cwdSource?: CwdSource;
		/** As in ATTACH_OK (#1196). */
		otherHost?: string;
		foreground?: string;
		/** As in ATTACH_OK (#838): on a channel that has not ended. */
		filesPanel?: FilesPanelState;
	}>;
}

// --- Ping / pong (WebSocket keepalive) ---

/** UI → Hub: keepalive ping */
export interface PingMessage {
	type: "PING";
}

/** Hub → UI: keepalive pong */
export interface PongMessage {
	type: "PONG";
}

// --- SSH host fingerprint verification ---

/** Hub → UI: unknown host fingerprint, waiting for user decision */
export interface HostVerifyMessage {
	type: "HOST_VERIFY";
	hostId: string;
	fingerprint: string;
	algorithm: string;
	/** Set when the stored fingerprint differs from the server's current key (MITM warning). */
	oldFingerprint?: string;
	/** Correlation ID — must be echoed in HOST_VERIFY_RESPONSE for mismatch prompts. */
	promptId: string;
	/** Set on first connection (TOFU) — no stored fingerprint yet. */
	firstConnect?: boolean;
	/** The address that presented the key: the host may not be saved yet, so its id names nothing. */
	hostname?: string;
	/**
	 * What this machine's OpenSSH configuration already says about this key.
	 *
	 * `trusted` — the very key is in `known_hosts`, and the prompt can say so
	 * and offer to take that as reason enough from now on. `other-key` — the
	 * host is known there under a *different* key, which is the case the loud
	 * warning exists for and never a reason to trust.
	 */
	knownHosts?: {
		verdict: "trusted" | "other-key";
		/** The file that holds the line, as a person would name it. */
		file: string;
		/** 1-based, as `ssh -v` reports it. */
		line: number;
	};
}

/** UI → Hub: user decision on unknown fingerprint */
export interface HostVerifyResponseMessage {
	type: "HOST_VERIFY_RESPONSE";
	hostId: string;
	action: "trust_permanent" | "trust_once" | "reject";
	/** Must match the promptId from HostVerifyMessage when responding to a mismatch prompt. */
	promptId: string;
}

/** Hub → Client: prompt user to verify an unknown remote agent binary. */
export interface AgentBinaryVerifyMessage {
	type: "AGENT_BINARY_VERIFY";
	promptId: string;
	hostId: string;
	hostname: string;
	remotePath: string;
	remoteSha256: string;
	os: HostOs;
	arch: HostArch;
	/** true if SHA256 changed vs previously pinned value */
	mismatch: boolean;
	/** Previous pinned SHA256 (only when mismatch=true) */
	pinnedSha256?: string;
	/** SHA256 shown by the preceding approval, when the binary found now differs from it. */
	previousSha256?: string;
}

/** Client → Hub: user's trust decision for an unknown remote agent binary. */
export interface AgentBinaryVerifyResponseMessage {
	type: "AGENT_BINARY_VERIFY_RESPONSE";
	promptId: string;
	action: "trust_permanent" | "trust_once" | "reject";
}

export interface SshDaemonMigrationConfirmMessage {
	type: "SSH_DAEMON_MIGRATION_CONFIRM";
	promptId: string;
	deliveryEpoch: number;
	hostId: string;
	destination: string;
}

export interface SshDaemonMigrationResponseMessage {
	type: "SSH_DAEMON_MIGRATION_RESPONSE";
	promptId: string;
	deliveryEpoch: number;
	accept: boolean;
}

export type AgentFetchProgressPhase = "download" | "verify";

/** Hub -> UI: progress for an agent binary fetch job. */
export interface AgentFetchProgressMessage {
	type: "AGENT_FETCH_PROGRESS";
	jobId: string;
	os: HostOs;
	arch: HostArch;
	downloaded: number;
	total?: number;
	phase: AgentFetchProgressPhase;
}

/** Hub -> UI: terminal success for an agent binary fetch job. */
export interface AgentFetchDoneMessage {
	type: "AGENT_FETCH_DONE";
	jobId: string;
	path: string;
}

/** Hub -> UI: terminal failure for an agent binary fetch job. */
export interface AgentFetchErrorMessage {
	type: "AGENT_FETCH_ERROR";
	jobId: string;
	code: string;
	message: string;
}

/** Hub -> UI: informational notification that the remote agent was synchronized. */
export interface AgentSyncedMessage {
	type: "AGENT_SYNCED";
	hostId: string;
	hostname: string;
	message: string;
}

/**
 * Hub → UI: configuration was written, by some client or by the API.
 *
 * Every client re-reads what it holds of that scope. The one that made the
 * change already shows it, and re-reads the same value. Without this, a
 * setting changed in one window stayed unseen in every other until a reload
 * (#479).
 */
export interface ConfigChangedMessage {
	type: "CONFIG_CHANGED";
	/**
	 * `ui` for the behaviour sections, `appearance` for the theme in use and its
	 * colours; `logging` for what `GET /api/logging` gives (#1339), an end reached
	 * or an agent connected included; the others are terminal-profile layers, the
	 * window background among them.
	 */
	scope: "ui" | "appearance" | "logging" | "global" | "host" | "channel";
	uiSection?: "keybindings";
	hostId?: string;
	channelId?: string;
}

/**
 * Hub → UI: hosts or host groups were written, by some client or by the API.
 *
 * Every client reads that list again. The one that made the change already
 * shows it, and reads the same list. Without this, a host created, edited or
 * deleted in one window stayed unseen in every other until a reload (#783).
 * The hub sends one for a burst of writes, an import among them.
 */
export interface HostsChangedMessage {
	type: "HOSTS_CHANGED";
	/** `hosts` for `GET /api/hosts`, `groups` for `GET /api/host-groups`, `both` for both. */
	scope: "hosts" | "groups" | "both";
}

/** A confirmed write changed data used by the local Explorer profile menu. */
export interface LaunchProfilesChangedMessage {
	type: "LAUNCH_PROFILES_CHANGED";
}

/** Hub → UI: request a secret from the user during SSH connection */
export interface AuthPromptMessage {
	type: "AUTH_PROMPT";
	hostId: string;
	promptType: "password" | "passphrase" | "elevation";
	message: string;
	/** Correlation ID for this prompt, echoed in AUTH_PROMPT_RESPONSE. */
	promptId: string;
	/**
	 * Rises each time the hub sends this prompt again, to another client when
	 * the one it was asked of has gone. Echoed in AUTH_PROMPT_RESPONSE, so an
	 * answer to an earlier sending is ignored.
	 */
	deliveryEpoch: number;
}

/** UI → Hub: user provides the secret (or cancels) */
export interface AuthPromptResponseMessage {
	type: "AUTH_PROMPT_RESPONSE";
	hostId: string;
	secret: string | null; // null = user cancelled
	/** Opt-in: cache secret in hub memory for this session (15 min TTL). */
	rememberSession?: boolean;
	/** The promptId of the AUTH_PROMPT this answers. */
	promptId: string;
	/** The deliveryEpoch of the AUTH_PROMPT this answers. */
	deliveryEpoch: number;
}

/**
 * Hub → UI: dismiss a pending auth prompt dialog (prompt was cancelled server-side,
 * e.g. because the session was closed or another client answered first).
 */
export interface PromptCancelMessage {
	type: "PROMPT_CANCEL";
	/** The promptId of the AUTH_PROMPT that should be dismissed. */
	promptId: string;
}

/**
 * Hub → UI: the SPAWN carrying `requestId` waits while the hub connects
 * `hostId` (#1034). Sent once per such SPAWN, before the connection's first
 * wait. Each wait of a connection has its own bound, and a host's may be longer
 * than the pane's own clock, so the pane waits for the SPAWN's answer instead.
 */
export interface HostConnectingMessage {
	type: "HOST_CONNECTING";
	hostId: string;
	requestId?: string;
}

/** UI → Hub: test SSH connectivity (with optional auth prompting) */
export interface TestConnectMessage {
	type: "TEST_CONNECT";
	hostId: string; // real host ID for saved hosts, client-generated temp ID for unsaved
	hostname: string;
	port: number;
	sshAuth: "agent" | "key" | "password";
	sshKeyPath?: string;
	sshUser?: string;
	sshProxyHostId?: string;
	sshProxySpec?: string;
	/** With `sshProxyHostId`: the user and port the jump is reached with over its host's (#1047). */
	sshProxyUser?: string;
	sshProxyPort?: number;
	/**
	 * The `~/.ssh/config` alias of the entry the host was picked from, for the
	 * settings the hub resolves through it (`IdentityAgent none`, known_hosts
	 * names), as a session of the saved host applies them (#1037).
	 */
	sshConfigHost?: string;
	/**
	 * The connection timeout in the form, in seconds (#1034). The hub ignores a
	 * value that is not a whole number from 20 to 120, as if absent.
	 */
	connectTimeoutSeconds?: number;
}

/** Hub → UI: test connectivity succeeded */
/** What a successful connection test learned about the remote, for its first session. */
export interface TestConnectPlatform {
	/** The system as the remote reported it: `uname -sm`, or the Windows architecture. */
	system: string;
	/** The agent target, when the system is one Lasterm builds an agent for. */
	os?: string;
	arch?: string;
	/**
	 * `ready`: the hub already holds that agent. `download`: it is fetched from the
	 * release `agentVersion` on the first session. `unsupported`: no agent is built
	 * for this system. `unknown`: the hub could not tell.
	 */
	agent: "ready" | "download" | "unsupported" | "unknown";
	agentVersion: string;
}

export interface TestConnectOkMessage {
	type: "TEST_CONNECT_OK";
	hostId: string;
	/** Absent when the remote let nothing be read. */
	platform?: TestConnectPlatform;
}

/** Hub → UI: test connectivity failed */
export interface TestConnectFailMessage {
	type: "TEST_CONNECT_FAIL";
	hostId: string;
	message: string;
	/**
	 * `AUTH_CANCELLED`: the person cancelled the password or passphrase asked
	 * for. Nothing failed, and the test ends without a result (#815). Absent
	 * for a test that failed.
	 */
	code?: string;
}

// ---------------------------------------------------------------------------
// Union types
// ---------------------------------------------------------------------------

/** All messages that the Agent sends to the Hub */
export type AgentMessage =
	| HelloMessage
	| AgentSpawnOkMessage
	| AgentSpawnErrMessage
	| OutputMessage
	| AgentSnapshotResMessage
	| AgentAttachOkMessage
	| ChannelExitMessage
	| HeartbeatAckMessage
	| AgentChannelStateMessage
	| ChannelStateEndMessage
	| StopAcceptedMessage
	| AgentTitleChangeMessage
	| AgentProcessTitleMessage
	| CwdChangeMessage
	| AgentBellMessage
	| AgentNotificationMessage
	| AgentLogMessage
	| AgentEnvMessage
	| AgentFilesEntriesMessage
	| AgentFilesErrMessage
	| ErrorMessage
	| PasteAckMessage
	| PasteClosedMessage;

/** All messages that the Hub sends to the Agent */
export type HubToAgentMessage =
	| AgentAuthMessage
	| AgentStopMessage
	| AgentLogDetailMessage
	| AgentSpawnMessage
	| AgentEnvQueryMessage
	| AgentFilesListMessage
	| AgentFilesStatMessage
	| InputMessage
	| PasteMessage
	| PasteCancelMessage
	| ResizeMessage
	| SnapshotReqMessage
	| AgentAttachMessage
	| DestroyMessage
	| AgentCwdQueryMessage
	| HeartbeatMessage
	| ErrorMessage;

/** All messages that the UI sends to the Hub */
export type UiMessage =
	| AuthMessage
	| UiSpawnMessage
	| UiAttachMessage
	| DetachMessage
	| InputMessage
	| PasteMessage
	| PasteCancelMessage
	| ResizeMessage
	| FilesPanelMessage
	| WriteClaimMessage
	| WriteReleaseMessage
	| WriteForceMessage
	| WriteGrantMessage
	| WriteDenyMessage
	| PingMessage
	| HostVerifyResponseMessage
	| AuthPromptResponseMessage
	| AgentBinaryVerifyResponseMessage
	| SshDaemonMigrationResponseMessage
	| TestConnectMessage
	| TransferStartMessage
	| TransferResolveMessage
	| TransferRetryMessage
	| TransferCancelMessage
	| TransferResumeMessage
	| TransferDiscardMessage
	| ErrorMessage;

/** All messages that the Hub sends to the UI */
export type HubToUiMessage =
	| AuthOkMessage
	| AuthFailMessage
	| DisconnectedMessage
	| UiSpawnOkMessage
	| UiAttachOkMessage
	| ChannelSizeMessage
	| RecordingStateMessage
	| FilesPanelMessage
	| OutputMessage
	| SessionStateMessage
	| ChannelStateMessage
	| ChannelCreatedMessage
	| StateSyncMessage
	| WriteRequestMessage
	| WriteGrantMessage
	| WriteDenyMessage
	| WriteRevokedMessage
	| WriteLockMessage
	| AgentTitleChangeMessage
	| AgentProcessTitleMessage
	| CwdChangeMessage
	| AgentBellMessage
	| AgentNotificationMessage
	| InputDroppedMessage
	| PasteAckMessage
	| PasteClosedMessage
	| PongMessage
	| HostVerifyMessage
	| AuthPromptMessage
	| PromptCancelMessage
	| HostConnectingMessage
	| TestConnectOkMessage
	| TestConnectFailMessage
	| AgentBinaryVerifyMessage
	| SshDaemonMigrationConfirmMessage
	| AgentFetchProgressMessage
	| AgentFetchDoneMessage
	| AgentFetchErrorMessage
	| AgentSyncedMessage
	| ConfigChangedMessage
	| HostsChangedMessage
	| LaunchProfilesChangedMessage
	| TransferAcceptedMessage
	| TransferProgressMessage
	| TransferConflictMessage
	| TransferDoneMessage
	| TransferStateMessage
	| TransferErrorMessage
	| ErrorMessage;

/** Master union of every distinct protocol message type */
export type ProtocolMessage =
	| HelloMessage
	| AgentSpawnMessage
	| AgentSpawnOkMessage
	| AgentSpawnErrMessage
	| InputMessage
	| OutputMessage
	| ResizeMessage
	| SnapshotReqMessage
	| AgentSnapshotResMessage
	| AgentAttachMessage
	| AgentAttachOkMessage
	| ChannelExitMessage
	| DestroyMessage
	| HeartbeatMessage
	| HeartbeatAckMessage
	| AgentAuthMessage
	| AgentStopMessage
	| AgentLogDetailMessage
	| AgentEnvQueryMessage
	| AgentEnvMessage
	| AgentFilesListMessage
	| AgentFilesStatMessage
	| AgentFilesEntriesMessage
	| AgentFilesErrMessage
	| AgentCwdQueryMessage
	| CwdChangeMessage
	| AuthMessage
	| AuthOkMessage
	| AuthFailMessage
	| DisconnectedMessage
	| UiSpawnMessage
	| UiSpawnOkMessage
	| UiAttachMessage
	| UiAttachOkMessage
	| ChannelSizeMessage
	| RecordingStateMessage
	| FilesPanelMessage
	| DetachMessage
	| WriteClaimMessage
	| WriteReleaseMessage
	| WriteForceMessage
	| WriteRequestMessage
	| WriteGrantMessage
	| WriteDenyMessage
	| WriteRevokedMessage
	| WriteLockMessage
	| SessionStateMessage
	| ChannelStateMessage
	| ChannelCreatedMessage
	| StateSyncMessage
	| PingMessage
	| PongMessage
	| HostVerifyMessage
	| HostVerifyResponseMessage
	| AuthPromptMessage
	| AuthPromptResponseMessage
	| PromptCancelMessage
	| AgentChannelStateMessage
	| ChannelStateEndMessage
	| StopAcceptedMessage
	| AgentTitleChangeMessage
	| AgentProcessTitleMessage
	| AgentBellMessage
	| AgentNotificationMessage
	| InputDroppedMessage
	| PasteMessage
	| PasteCancelMessage
	| PasteAckMessage
	| PasteClosedMessage
	| HostConnectingMessage
	| TestConnectMessage
	| TestConnectOkMessage
	| TestConnectFailMessage
	| AgentBinaryVerifyMessage
	| AgentBinaryVerifyResponseMessage
	| SshDaemonMigrationConfirmMessage
	| SshDaemonMigrationResponseMessage
	| AgentFetchProgressMessage
	| AgentFetchDoneMessage
	| AgentFetchErrorMessage
	| AgentSyncedMessage
	| ConfigChangedMessage
	| HostsChangedMessage
	| LaunchProfilesChangedMessage
	| TransferStartMessage
	| TransferResolveMessage
	| TransferRetryMessage
	| TransferCancelMessage
	| TransferResumeMessage
	| TransferDiscardMessage
	| TransferAcceptedMessage
	| TransferProgressMessage
	| TransferConflictMessage
	| TransferDoneMessage
	| TransferStateMessage
	| TransferErrorMessage
	| ErrorMessage;
