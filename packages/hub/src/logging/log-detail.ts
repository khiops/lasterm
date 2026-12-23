import { realpathSync } from "node:fs";
import path from "node:path";
import { LOG_DETAIL_MAX_MS, type ProtocolMessage } from "@lasterm/shared";
import type { LogDetailDAL, LogDetailRow } from "../storage/log-detail-dal.js";
import type { DetailFiles } from "./detail-files.js";
import {
	type ConnectionDetail,
	type DetailLevel,
	DetailRecorder,
	LOCAL_MACHINE,
} from "./detail-recorder.js";
import { type Admitted, type DetailFields, version, word } from "./detail-values.js";

/** The capability of an agent that takes LOG_DETAIL. */
const CAPABILITY = "log-detail";
const MINUTE_MS = 60_000;
/**
 * How often the ends are looked at, what could not be stored is stored, and each
 * agent that records is asked again. Half of the minute each of them has.
 */
const LOOK_EVERY_MS = 30_000;
/** How soon a request held back by messages waiting to leave is tried again. */
const RETRY_MS = 250;
/** The longest logs folder an agent may give. */
const LOGS_DIR_CHARS = 4096;
/** How long a stopping hub waits for its last lines to be written. */
const LAST_LINES_MS = 1_000;

/** What detailed logging needs of a connection to an agent. */
export interface DetailAgent {
	readonly connected: boolean;
	/** Whether everything given to it has left. */
	readonly idle: boolean;
	readonly helloMessage:
		| { readonly capabilities?: unknown; readonly logsDir?: unknown }
		| undefined;
	detail: ConnectionDetail | null;
	send(message: ProtocolMessage): void;
}

/** Why a machine is as it is, the first that applies. The page has a text for each. */
export type MachineLogState =
	| "not_connected"
	| "older_agent"
	| "until"
	| "no_end"
	| "exception"
	| "ended";

export interface MachineLogging {
	/** `local` for the hub's own computer, or a remote host's id. */
	id: string;
	on: boolean;
	state: MachineLogState | null;
	/** When it ends, while on; when it ended by itself, for `ended`. */
	date: string | null;
	agentConnected: boolean;
	logsDir: string | null;
}

export interface LoggingState {
	/** The level config.toml gave when the hub started, when it asks for detail. */
	byHand: "debug" | "trace" | null;
	machines: MachineLogging[];
}

/** No such machine: neither `local` nor a remote host. */
export class UnknownMachineError extends Error {
	constructor() {
		super("No such machine.");
		this.name = "UnknownMachineError";
	}
}

export interface LogDetailOptions {
	readonly dal: LogDetailDAL;
	readonly files: DetailFiles;
	/** The folder this hub's logs are in. */
	readonly logsDir: string;
	readonly hubVersion: string;
	/** `[logging] level` as the hub started. */
	readonly level: string;
	/** Make config.toml stop asking for detail, or throw. */
	readonly quietConfig: () => void;
	/** Whether this is still the connection in force for that host. */
	readonly isCurrent: (hostId: string, agent: DetailAgent) => boolean;
	/** Tell every client that what `state` gives changed. */
	readonly announce: () => void;
}

interface Adopted {
	readonly hostId: string;
	readonly agent: DetailAgent;
	/** The state it was not told yet, since messages were waiting to leave. */
	pending: boolean;
}

const OFF: Omit<LogDetailRow, "machineId"> = { endsAt: null, endedAt: null, excepted: false };

/**
 * Detailed logging, per machine (#1339, SPEC.md § 6.2): which machines are on and
 * until when, kept in meta.db; what each connected agent is asked; and, through
 * its recorder, the hub's own lines.
 *
 * Every method runs to its end without waiting, so that two clients switching at
 * once are served one after the other, and the answers, the state and the
 * requests to the agents follow one order.
 */
export class LogDetail {
	readonly recorder: DetailRecorder;
	private readonly rows = new Map<string, LogDetailRow>();
	/** Rows whose end was found past and could not be stored yet. */
	private readonly unstored = new Set<string>();
	private remoteHosts = new Set<string>();
	/**
	 * Hosts that were remote and are no more: a connection they still have is
	 * nobody's. Until the local agent serves them: they are of this computer then.
	 */
	private readonly formerHosts = new Set<string>();
	private readonly adoptedAgents = new Map<DetailAgent, Adopted>();
	private byHand: "debug" | "trace" | null;
	private readonly looking: NodeJS.Timeout;
	private retrying: NodeJS.Timeout | null = null;
	private announcing: NodeJS.Immediate | null = null;
	private closed = false;

	constructor(private readonly options: LogDetailOptions) {
		const { level, dal } = options;
		this.byHand = level === "debug" || level === "trace" ? level : null;
		for (const row of dal.list()) this.rows.set(row.machineId, row);
		this.remoteHosts = new Set(dal.remoteHosts());
		this.recorder = new DetailRecorder({
			remoteMachine: (hostId) => (this.remoteHosts.has(hostId) ? hostId : null),
			isOn: (machine) => this.isOn(machine),
			write: (line) => {
				// A connection can end after its hub did: no file is opened for that.
				if (!this.closed) options.files.write(line);
			},
		});
		this.look();
		for (const machine of this.machines()) {
			if (this.isOn(machine)) this.sayOn(machine);
		}
		this.looking = setInterval(() => this.lookAndRenew(), LOOK_EVERY_MS).unref();
	}

	/** One line about a host, local or remote, or, with null, about the hub itself. */
	note(
		hostId: string | null,
		level: DetailLevel,
		message: Admitted,
		fields: DetailFields = {},
	): void {
		if (hostId !== null && this.formerHosts.has(hostId)) return;
		const machine = hostId !== null && this.remoteHosts.has(hostId) ? hostId : LOCAL_MACHINE;
		if (this.isOn(machine)) this.recorder.line(machine, level, message, fields);
	}

	// ─── The state ────────────────────────────────────────────────────────────

	state(): LoggingState {
		this.look();
		return { byHand: this.byHand, machines: this.machines().map((id) => this.view(id)) };
	}

	/** Turn one machine on or off. Throws, having changed nothing, if that cannot be stored. */
	switchMachine(machine: string, on: boolean): LoggingState {
		if (machine !== LOCAL_MACHINE && !this.remoteHosts.has(machine)) {
			throw new UnknownMachineError();
		}
		this.look();
		this.apply([machine], on);
		return this.state();
	}

	switchAll(on: boolean): LoggingState {
		this.look();
		if (!on && this.byHand !== null) this.endByHand();
		else this.apply(this.machines(), on);
		return this.state();
	}

	private apply(machines: readonly string[], on: boolean): void {
		const changing = machines.filter((machine) => !on || !this.isOn(machine));
		if (changing.length === 0) return;
		const wereOn = changing.filter((machine) => this.isOn(machine));
		const endsAt = on && this.byHand === null ? this.dayFromNow() : null;
		const rows = changing.map((machine) => this.switched(machine, on, endsAt));
		this.options.dal.save(rows);
		for (const row of rows) {
			this.rows.set(row.machineId, row);
			this.unstored.delete(row.machineId);
		}
		if (on) for (const machine of changing) this.sayOn(machine);
		this.ended(wereOn);
		this.tell(changing);
		this.announce();
	}

	private switched(machine: string, on: boolean, endsAt: number | null): LogDetailRow {
		const row = this.row(machine);
		const excepted = !on && (row.excepted || this.byHand !== null);
		return { ...row, endsAt, endedAt: null, excepted };
	}

	/**
	 * "Turn off everywhere" while config.toml asked for detail: the file first, so
	 * that a failure leaves what is in force as it was, and asking again completes it.
	 */
	private endByHand(): void {
		this.options.quietConfig();
		const wereOn = this.machines().filter((machine) => this.isOn(machine));
		this.options.dal.clear();
		this.rows.clear();
		this.unstored.clear();
		this.byHand = null;
		this.ended(wereOn);
		this.tell(this.machines());
		this.announce();
	}

	/** A remote host was added, removed, or changed kind. Its row went with it. */
	hostsChanged(): void {
		const now = new Set(this.options.dal.remoteHosts());
		const before = this.remoteHosts;
		this.remoteHosts = now;
		for (const hostId of before) {
			if (now.has(hostId)) continue;
			this.formerHosts.add(hostId);
			this.rows.delete(hostId);
			this.unstored.delete(hostId);
			this.recorder.forget(hostId);
		}
		const added = [...now].filter((hostId) => !before.has(hostId));
		for (const hostId of added) this.formerHosts.delete(hostId);
		// One changed back while its connection stayed is a host like another.
		this.tell(added);
		this.closeFilesIfOff();
		this.announce();
	}

	private machines(): string[] {
		return [LOCAL_MACHINE, ...this.remoteHosts];
	}

	private row(machine: string): LogDetailRow {
		return this.rows.get(machine) ?? { machineId: machine, ...OFF };
	}

	/** Judged now. An end found past is one for good. */
	private isOn(machine: string): boolean {
		const row = this.rows.get(machine);
		if (this.byHand !== null) return row?.excepted !== true;
		if (row === undefined || row.endsAt === null) return false;
		if (Date.now() < row.endsAt) return true;
		this.rows.set(machine, { ...row, endsAt: null, endedAt: row.endsAt });
		this.unstored.add(machine);
		this.store();
		this.ended([machine]);
		this.tell([machine]);
		this.announce();
		return false;
	}

	/** Look at every end, by hand excepted; store what could not be; ask the agents again. */
	private look(): void {
		if (this.byHand === null) {
			const now = Date.now();
			for (const [machine, row] of [...this.rows]) {
				if (row.endsAt !== null && row.endsAt > now + LOG_DETAIL_MAX_MS + MINUTE_MS) {
					// The clock was set back.
					this.rows.set(machine, { ...row, endsAt: this.dayFromNow() });
					this.unstored.add(machine);
					this.announce();
				} else if (row.endedAt !== null && row.endedAt > now) {
					this.rows.set(machine, { ...row, endedAt: Math.floor(now / MINUTE_MS) * MINUTE_MS });
					this.unstored.add(machine);
					this.announce();
				} else {
					this.isOn(machine);
				}
			}
		}
		this.store();
	}

	/** Store what was found and is not kept yet: a hub that dies must not forget an end. */
	private store(): void {
		if (this.unstored.size === 0) return;
		try {
			this.options.dal.save([...this.unstored].map((machine) => this.row(machine)));
			this.unstored.clear();
		} catch {
			// Kept for the next look. What is in force does not wait for it.
		}
	}

	private lookAndRenew(): void {
		this.look();
		this.tell(this.machines().filter((machine) => this.isOn(machine)));
	}

	private dayFromNow(): number {
		return Math.ceil((Date.now() + LOG_DETAIL_MAX_MS) / MINUTE_MS) * MINUTE_MS;
	}

	private sayOn(machine: string): void {
		this.recorder.line(machine, "info", word("detailed logging on"), {
			hubVersion: version(this.options.hubVersion),
		});
	}

	private ended(machines: readonly string[]): void {
		for (const machine of machines) this.recorder.finish(machine);
		this.closeFilesIfOff();
	}

	private closeFilesIfOff(): void {
		const on =
			this.byHand !== null
				? this.machines().some((machine) => !this.row(machine).excepted)
				: [...this.rows.values()].some((row) => row.endsAt !== null);
		if (!on) this.options.files.finish();
	}

	private view(machine: string): MachineLogging {
		const on = this.isOn(machine);
		const row = this.row(machine);
		const agents = [...this.adoptedAgents.values()].filter(
			(adopted) => this.machineOf(adopted) === machine && this.inForce(adopted),
		);
		const connected = agents.length > 0;
		const older = agents.some(({ agent }) => !takesLogDetail(agent));
		const endsAt = this.byHand === null ? row.endsAt : null;

		let state: MachineLogState | null = null;
		if (on) {
			if (machine !== LOCAL_MACHINE && !connected) state = "not_connected";
			else if (older) state = "older_agent";
			else state = endsAt === null ? "no_end" : "until";
		} else if (this.byHand !== null) state = "exception";
		else if (row.endedAt !== null) state = "ended";
		const date = on ? endsAt : state === "ended" ? row.endedAt : null;

		return {
			id: machine,
			on,
			state,
			date: date === null ? null : new Date(date).toISOString(),
			agentConnected: connected,
			logsDir:
				machine === LOCAL_MACHINE
					? realFolder(this.options.logsDir)
					: logsDirOf(agents[0]?.agent.helloMessage?.logsDir),
		};
	}

	// ─── The agents ───────────────────────────────────────────────────────────

	/**
	 * The hub accepted this connection for use, after asking what its agent holds:
	 * the agent is told its machine's state, `off` included.
	 */
	adopted(hostId: string, agent: DetailAgent): void {
		if (agent.detail?.hostId === null) this.formerHosts.delete(hostId);
		const adopted: Adopted = { hostId, agent, pending: true };
		if (this.closed || this.adoptedAgents.has(agent) || !this.inForce(adopted)) return;
		this.adoptedAgents.set(agent, adopted);
		agent.detail?.step("adopted");
		this.sendPending();
		this.announce();
	}

	/** That connection ended, or was let go. */
	left(agent: DetailAgent): void {
		if (this.adoptedAgents.delete(agent)) this.announce();
	}

	private machineOf({ hostId, agent }: Adopted): string | null {
		return this.recorder.machineOf(agent.detail === null ? hostId : agent.detail.hostId);
	}

	private inForce({ hostId, agent }: Adopted): boolean {
		return agent.connected && this.options.isCurrent(hostId, agent);
	}

	/** Tell the agents of these machines their state, each as soon as it can take it. */
	private tell(machines: readonly string[]): void {
		for (const adopted of this.adoptedAgents.values()) {
			const machine = this.machineOf(adopted);
			if (machine !== null && machines.includes(machine)) adopted.pending = true;
		}
		// Not from here: this can run inside the reading or sending of a message.
		if (!this.closed) setImmediate(() => this.sendPending());
	}

	private sendPending(): void {
		if (this.closed) return;
		let waiting = false;
		for (const adopted of [...this.adoptedAgents.values()]) {
			if (!adopted.pending) continue;
			const machine = this.machineOf(adopted);
			const { agent } = adopted;
			if (machine === null || !this.inForce(adopted) || !takesLogDetail(agent)) {
				adopted.pending = false;
				continue;
			}
			if (!agent.idle) {
				waiting = true;
				continue;
			}
			// Before sending: judging the machine can find its end past, which asks
			// for this again.
			const wish = this.wishFor(machine);
			adopted.pending = false;
			try {
				agent.send(wish);
			} catch {
				// Its connection closed in between. The others still get theirs.
			}
		}
		if (waiting) {
			this.retrying ??= setTimeout(() => {
				this.retrying = null;
				this.sendPending();
			}, RETRY_MS).unref();
		}
	}

	private wishFor(machine: string): ProtocolMessage {
		if (!this.isOn(machine)) return { type: "LOG_DETAIL", level: "off" };
		if (this.byHand !== null) {
			return { type: "LOG_DETAIL", level: this.byHand, remainingMs: LOG_DETAIL_MAX_MS };
		}
		const left = (this.row(machine).endsAt ?? 0) - Date.now();
		return {
			type: "LOG_DETAIL",
			level: "debug",
			remainingMs: Math.min(LOG_DETAIL_MAX_MS, Math.max(1, Math.round(left))),
		};
	}

	// ─── The end ──────────────────────────────────────────────────────────────

	private announce(): void {
		if (this.closed) return;
		this.announcing ??= setImmediate(() => {
			this.announcing = null;
			this.options.announce();
		});
	}

	/** The hub stops: write what is under way, within a bound. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.recorder.finishAll();
		this.closed = true;
		clearInterval(this.looking);
		if (this.retrying !== null) clearTimeout(this.retrying);
		if (this.announcing !== null) clearImmediate(this.announcing);
		this.adoptedAgents.clear();
		this.options.files.finish();
		await this.options.files.flush(LAST_LINES_MS);
	}
}

function takesLogDetail(agent: DetailAgent): boolean {
	const capabilities = agent.helloMessage?.capabilities;
	return Array.isArray(capabilities) && capabilities.includes(CAPABILITY);
}

/** A folder an agent gave, unless it is nothing a page should show as one. */
export function logsDirOf(given: unknown): string | null {
	if (typeof given !== "string" || given === "" || given.length > LOGS_DIR_CHARS) return null;
	return /\p{Cc}/u.test(given) ? null : given;
}

/**
 * Where a folder really is, one not created yet included. Windows keeps what a
 * Store app creates under AppData in its package's own folder, and shows it to that
 * app alone under the usual path, where nobody else would find it.
 */
function realFolder(folder: string): string {
	try {
		return realpathSync.native(folder);
	} catch {
		// Not created yet: its parent, the hub's state directory, exists.
	}
	try {
		return path.join(realpathSync.native(path.dirname(folder)), path.basename(folder));
	} catch {
		return folder;
	}
}
