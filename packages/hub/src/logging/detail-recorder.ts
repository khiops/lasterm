import type { ErrorMessage, ProtocolMessage } from "@lasterm/shared";
import { ErrorCode } from "@lasterm/shared";
import {
	type Admitted,
	amount,
	code,
	type DetailFields,
	id,
	program,
	programs,
	version,
	word,
} from "./detail-values.js";

/** This computer, as against a remote host's id. */
export const LOCAL_MACHINE = "local";

/** The most often a counted type, or a kind of typing, is written per terminal. */
const EVERY_MS = 10_000;

/** Where the messages of a type go in the detail. */
type Shown =
	/** A line each. */
	| "listed"
	/** Counted per terminal: what a terminal can repeat. */
	| "counted"
	/** Counted for the whole connection. */
	| "counted-for-connection"
	/** One line, then none for that terminal and type for a while, and no number. */
	| "typing";

/** Every message between the hub and an agent. Any other type is listed as `other`. */
const TYPES: ReadonlyMap<string, readonly [Admitted, Shown]> = new Map<
	string,
	readonly [Admitted, Shown]
>([
	["HELLO", [word("HELLO"), "listed"]],
	["AUTH", [word("AUTH"), "listed"]],
	["SPAWN", [word("SPAWN"), "listed"]],
	["SPAWN_OK", [word("SPAWN_OK"), "listed"]],
	["SPAWN_ERR", [word("SPAWN_ERR"), "listed"]],
	["ATTACH", [word("ATTACH"), "listed"]],
	["ATTACH_OK", [word("ATTACH_OK"), "listed"]],
	["CHANNEL_EXIT", [word("CHANNEL_EXIT"), "listed"]],
	["DESTROY", [word("DESTROY"), "listed"]],
	["AGENT_CHANNEL_STATE", [word("AGENT_CHANNEL_STATE"), "listed"]],
	["CHANNEL_STATE_END", [word("CHANNEL_STATE_END"), "listed"]],
	["ENV_QUERY", [word("ENV_QUERY"), "listed"]],
	["ENV", [word("ENV"), "listed"]],
	["FILES_LIST", [word("FILES_LIST"), "listed"]],
	["FILES_STAT", [word("FILES_STAT"), "listed"]],
	["FILES_ENTRIES", [word("FILES_ENTRIES"), "listed"]],
	["FILES_ERR", [word("FILES_ERR"), "listed"]],
	["CWD_QUERY", [word("CWD_QUERY"), "listed"]],
	["STOP", [word("STOP"), "listed"]],
	["STOP_ACCEPTED", [word("STOP_ACCEPTED"), "listed"]],
	["ERROR", [word("ERROR"), "listed"]],
	["LOG", [word("LOG"), "listed"]],
	["LOG_DETAIL", [word("LOG_DETAIL"), "listed"]],
	["OUTPUT", [word("OUTPUT"), "counted"]],
	["RESIZE", [word("RESIZE"), "counted"]],
	["SNAPSHOT_REQ", [word("SNAPSHOT_REQ"), "counted"]],
	["SNAPSHOT_RES", [word("SNAPSHOT_RES"), "counted"]],
	["BELL", [word("BELL"), "counted"]],
	["TITLE_CHANGE", [word("TITLE_CHANGE"), "counted"]],
	["PROCESS_TITLE", [word("PROCESS_TITLE"), "counted"]],
	["NOTIFICATION", [word("NOTIFICATION"), "counted"]],
	["CWD_CHANGE", [word("CWD_CHANGE"), "counted"]],
	["HEARTBEAT", [word("HEARTBEAT"), "counted-for-connection"]],
	["HEARTBEAT_ACK", [word("HEARTBEAT_ACK"), "counted-for-connection"]],
	["INPUT", [word("INPUT"), "typing"]],
	["PASTE", [word("PASTE"), "typing"]],
	["PASTE_CANCEL", [word("PASTE_CANCEL"), "typing"]],
	["PASTE_ACK", [word("PASTE_ACK"), "typing"]],
	["PASTE_CLOSED", [word("PASTE_CLOSED"), "typing"]],
]);
const UNKNOWN: readonly [Admitted, Shown] = [word("other"), "listed"];

/**
 * Whether a message says that something is typed: no log may have a line for
 * each (SECURITY.md § 7.2). An agent answers each INPUT to a terminal that is
 * gone, or whose queue is full, with an ERROR naming that terminal; one with a
 * request id answers a request.
 */
export function tellsOfTyping(message: ProtocolMessage): boolean {
	return TYPES.get(message.type)?.[1] === "typing" || isRefusal(message);
}

function isRefusal(message: ProtocolMessage): boolean {
	if (message.type !== "ERROR") return false;
	const { code: refusal, channelId, requestId } = message as ErrorMessage;
	return (
		channelId !== undefined &&
		requestId === undefined &&
		(refusal === ErrorCode.INPUT_DROPPED || refusal === ErrorCode.CHANNEL_NOT_FOUND)
	);
}

export type DetailLevel = "debug" | "info" | "warn" | "error";

/** The steps of a connection to an agent. */
export type ConnectionStep =
	| "started"
	| "ssh_ready"
	| "agent_deployed"
	| "agent_started"
	| "hello"
	| "adopted";

/** Why a connection failed: a category, never the other side's words. */
export type FailureCategory =
	| "aborted"
	| "agent_deploy"
	| "agent_missing"
	| "agent_refused_hub"
	| "agent_unreachable"
	| "agent_version"
	| "authentication"
	| "host_key"
	| "inventory"
	| "jump_host"
	| "malformed_frame"
	| "network"
	| "timeout"
	| "other";

type Way = "received" | "sent";

interface Count {
	readonly way: Way;
	readonly type: Admitted;
	readonly channelId: Admitted | undefined;
	/** On a clock that setting the time does not move. */
	readonly since: number;
	messages: number;
	bytes: number | undefined;
}

export interface DetailSink {
	/** The machine a remote host's lines go to, or null when it has none any more. */
	remoteMachine(hostId: string): string | null;
	/** Whether that machine is on now. Finding its end past ends its recording. */
	isOn(machine: string): boolean;
	write(line: string): void;
}

/**
 * Makes the lines of detailed logging, each judged when it is logged. It holds
 * the counts under way per connection, which go with it, and the times typing was
 * last told, which go once they are past.
 */
export class DetailRecorder {
	private readonly connections = new Set<ConnectionDetail>();
	/** Oldest first. Not cleared by an end: turning off and on adds no line. */
	private readonly told = new Map<string, number>();
	private timer: NodeJS.Timeout | null = null;
	private lastConnection = 0;

	constructor(private readonly sink: DetailSink) {}

	/** One more connection to an agent: a remote host's, or null for the local agent's. */
	connection(hostId: string | null): ConnectionDetail {
		this.lastConnection += 1;
		return new ConnectionDetail(this, this.lastConnection, hostId);
	}

	/** A connection to a remote host given up before it was tried. */
	refused(hostId: string, category: FailureCategory): void {
		const connection = this.connection(hostId);
		connection.step("started");
		connection.failed(category);
	}

	/** The machine the lines about this host, or about the hub's own computer, go to. */
	machineOf(hostId: string | null): string | null {
		return hostId === null ? LOCAL_MACHINE : this.sink.remoteMachine(hostId);
	}

	isOn(machine: string | null): machine is string {
		return machine !== null && this.sink.isOn(machine);
	}

	/** One line of a machine that is on. */
	line(machine: string, level: DetailLevel, message: Admitted, fields: DetailFields): void {
		this.sink.write(
			JSON.stringify({
				ts: new Date().toISOString(),
				lvl: level,
				msg: message,
				...(machine !== LOCAL_MACHINE && { hostId: machine }),
				...fields,
			}),
		);
	}

	/** Whether typing of this kind may be told again now; if so, it counts as told. */
	mayTell(kind: string): boolean {
		const now = performance.now();
		for (const [old, at] of this.told) {
			if (now - at < EVERY_MS) break;
			this.told.delete(old);
		}
		if (this.told.has(kind)) return false;
		this.told.set(kind, now);
		return true;
	}

	/** The recording of a machine ends: write its counts under way, whatever is on. */
	finish(machine: string): void {
		for (const connection of [...this.connections]) {
			if (this.machineOf(connection.hostId) === machine) connection.writeCounts(machine);
		}
	}

	/** A host is no machine of its own any more: nothing more is written of it. */
	forget(hostId: string): void {
		for (const connection of [...this.connections]) {
			if (connection.hostId === hostId) connection.dropCounts();
		}
	}

	/** Write every count under way: the hub stops. */
	finishAll(): void {
		for (const connection of [...this.connections]) {
			const machine = this.machineOf(connection.hostId);
			if (this.isOn(machine)) connection.writeCounts(machine);
		}
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
	}

	/** This connection has counts under way. */
	counting(connection: ConnectionDetail): void {
		this.connections.add(connection);
		this.timer ??= this.wakeIn(EVERY_MS);
	}

	notCounting(connection: ConnectionDetail): void {
		this.connections.delete(connection);
	}

	private wakeIn(ms: number): NodeJS.Timeout {
		return setTimeout(() => this.writeDue(), ms).unref();
	}

	private writeDue(): void {
		this.timer = null;
		const due = performance.now() - EVERY_MS;
		for (const connection of [...this.connections]) {
			const machine = this.machineOf(connection.hostId);
			if (this.isOn(machine)) connection.writeCounts(machine, (count) => count.since <= due);
		}
		let oldest = Number.POSITIVE_INFINITY;
		for (const connection of this.connections) {
			oldest = Math.min(oldest, connection.oldestCount());
		}
		if (oldest === Number.POSITIVE_INFINITY) return;
		this.timer = this.wakeIn(Math.max(1, Math.ceil(oldest - due)));
	}
}

/** What the detail says of one connection to an agent. */
export class ConnectionDetail {
	private readonly counts = new Map<string, Count>();
	private sawHello = false;
	private adopted = false;
	private over = false;

	constructor(
		private readonly recorder: DetailRecorder,
		private readonly number: number,
		/** The remote host it reaches; null for the local agent. */
		readonly hostId: string | null,
	) {}

	step(step: ConnectionStep, fields: DetailFields = {}): void {
		if (step === "adopted") this.adopted = true;
		this.note("debug", word("connection step"), { step: word<ConnectionStep>(step), ...fields });
	}

	/** An attempt failed, and the person is asked for what the next one needs. */
	refusedOnce(category: FailureCategory): void {
		this.note("warn", word("connection step"), {
			step: word<"failed">("failed"),
			category: word<FailureCategory>(category),
		});
	}

	/** It could not be used. Said once, and nothing says it closed after that. */
	failed(category: FailureCategory): void {
		if (this.over) return;
		this.end("warn", {
			step: word<"failed">("failed"),
			category: word<FailureCategory>(category),
		});
	}

	/**
	 * Its transport ended. Before HELLO, who opened it says how it failed; and
	 * until it is adopted, who waits for what its agent holds is heard first.
	 */
	closed(): void {
		if (this.over || !this.sawHello) return;
		const end = () => {
			if (!this.over) this.end("info", { step: word<"closed">("closed") });
		};
		if (this.adopted) end();
		else setImmediate(end);
	}

	/** Messages started to be dropped, its queue being full. */
	dropping(): void {
		this.note("warn", word("send queue full, dropping messages"), {});
	}

	received(message: ProtocolMessage): void {
		this.message("received", message);
		if (message.type !== "HELLO" || this.sawHello) return;
		this.sawHello = true;
		this.step("hello");
	}

	sent(message: ProtocolMessage): void {
		this.message("sent", message);
	}

	note(level: DetailLevel, message: Admitted, fields: DetailFields): void {
		const machine = this.recorder.machineOf(this.hostId);
		if (!this.recorder.isOn(machine)) return;
		this.recorder.line(machine, level, message, { connection: amount(this.number), ...fields });
	}

	writeCounts(machine: string, which: (count: Count) => boolean = () => true): void {
		for (const [key, count] of this.counts) {
			if (!which(count)) continue;
			this.counts.delete(key);
			this.recorder.line(
				machine,
				"debug",
				count.way === "received" ? word("messages received") : word("messages sent"),
				{
					type: count.type,
					connection: amount(this.number),
					channelId: count.channelId,
					count: amount(count.messages),
					bytes: count.bytes === undefined ? undefined : amount(count.bytes),
					overMs: amount(performance.now() - count.since),
				},
			);
		}
		if (this.counts.size === 0) this.recorder.notCounting(this);
	}

	dropCounts(): void {
		this.counts.clear();
		this.recorder.notCounting(this);
	}

	oldestCount(): number {
		let oldest = Number.POSITIVE_INFINITY;
		for (const { since } of this.counts.values()) oldest = Math.min(oldest, since);
		return oldest;
	}

	private end(level: DetailLevel, fields: DetailFields): void {
		this.over = true;
		this.note(level, word("connection step"), fields);
		const machine = this.recorder.machineOf(this.hostId);
		if (this.recorder.isOn(machine)) this.writeCounts(machine);
		else this.dropCounts();
	}

	private message(way: Way, message: ProtocolMessage): void {
		const machine = this.recorder.machineOf(this.hostId);
		if (!this.recorder.isOn(machine)) return;
		const [type, shown] = TYPES.get(message.type) ?? UNKNOWN;
		const channel = (message as { channelId?: unknown }).channelId;
		// Empty on a LOG about no terminal.
		const channelId = channel === undefined || channel === "" ? undefined : id(channel);
		const heading = way === "received" ? word("message received") : word("message sent");

		if (shown === "typing" || isRefusal(message)) {
			if (!this.recorder.mayTell(`${machine} ${type} ${channelId}`)) return;
			const refusal = shown === "typing" ? undefined : code((message as ErrorMessage).code);
			this.recorder.line(machine, "debug", heading, { type, channelId, code: refusal });
			return;
		}
		if (shown === "counted" || shown === "counted-for-connection") {
			this.count(way, type, shown === "counted" ? channelId : undefined, message);
			return;
		}
		this.recorder.line(machine, "debug", heading, {
			type,
			connection: amount(this.number),
			channelId,
			...fieldsOf(message),
		});
		// Nothing more comes of that terminal: its counts are its last lines.
		if (message.type === "CHANNEL_EXIT") {
			this.writeCounts(machine, (count) => count.channelId === channelId);
		}
	}

	private count(
		way: Way,
		type: Admitted,
		channelId: Admitted | undefined,
		message: ProtocolMessage,
	): void {
		const key = `${way} ${type} ${channelId ?? ""}`;
		let count = this.counts.get(key);
		if (count === undefined) {
			count = {
				way,
				type,
				channelId,
				since: performance.now(),
				messages: 0,
				bytes: message.type === "OUTPUT" ? 0 : undefined,
			};
			this.counts.set(key, count);
			this.recorder.counting(this);
		}
		count.messages += 1;
		if (message.type === "OUTPUT") {
			count.bytes = (count.bytes ?? 0) + (message.data?.byteLength ?? 0);
		}
	}
}

/** What a listed message shows beside its type and its terminal. */
function fieldsOf(message: ProtocolMessage): DetailFields {
	const {
		requestId,
		code: theirs,
		agentVersion,
		availableShells,
		defaultShell,
		shell,
		args,
		env,
		envUnset,
		cols,
		rows,
	} = message as Record<string, unknown>;
	const common: DetailFields = {
		requestId: requestId === undefined ? undefined : id(requestId),
		code: theirs === undefined ? undefined : code(theirs),
	};
	if (message.type === "HELLO") {
		return {
			...common,
			agentVersion: version(agentVersion),
			shells: programs(availableShells),
			defaultShell: program(defaultShell),
		};
	}
	if (message.type === "SPAWN") {
		return {
			...common,
			program: program(shell),
			argCount: amount(Array.isArray(args) ? args.length : 0),
			envCount: amount(Object.keys(env ?? {}).length),
			envUnsetCount: amount(Array.isArray(envUnset) ? envUnset.length : 0),
			cols: amount(cols),
			rows: amount(rows),
		};
	}
	return common;
}
