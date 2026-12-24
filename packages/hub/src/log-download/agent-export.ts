import type { ClientChannel, Client as SshClient } from "ssh2";
import { SHELL_START_CEILING_MS, shellStartAllowance } from "../session/ssh-exec.js";
import type { ArchiveFile } from "../transfers/zip-stream.js";
import { isAgentLogFile } from "./log-files.js";

/**
 * The log files of a remote agent, as its installed program writes them on the
 * output of an SSH command (`lasterm-agent --export-logs`, #1339; the format is
 * in docs/PROTOCOL.md, "The export of an agent's logs").
 *
 * Nothing the host printed reaches a log or an answer: a failure is said in the
 * hub's own words.
 */

/** What starts the output, after whatever the account's shell printed. */
const START = Buffer.from("\0lasterm-export-logs 1\n");
/** How much a shell may print before the program does. */
const PRELUDE_BYTES = 64 * 1024;
/** The longest record line: a file's name, and room to spare. */
const RECORD_BYTES = 256;
/** The most one `data` record carries. */
const DATA_BYTES = 64 * 1024;
/** How much of stderr is kept, the end of it, until the program has answered. */
const STDERR_BYTES = 64 * 1024;
/** How long the program may take to answer, on top of the shell's start-up (#749). */
const ANSWER_MS = 30_000;
/** How long the program may then stay silent while the hub waits for it. */
const SILENT_MS = 60_000;
/** How long the end of a command's stderr may come after the end of its stdout. */
const STDERR_WITHIN_MS = 2_000;
/** How long a command that ended without an answer waits to learn that its connection did too. */
const LOST_WITHIN_MS = 250;

/** How the argument parser of a program that does not know the option refuses it. */
const OPTION_REFUSED = /^error: unexpected argument '--export-logs' found\r?$/m;

export type ExportFailureCode = "HOST_NOT_CONNECTED" | "AGENT_TOO_OLD" | "LOGS_UNREADABLE";

export class ExportFailure extends Error {
	constructor(
		readonly code: ExportFailureCode,
		message: string,
	) {
		super(message);
		this.name = "ExportFailure";
	}
}

function unreadable(why: string): ExportFailure {
	return new ExportFailure("LOGS_UNREADABLE", why);
}

/**
 * The output of a command, taken as it is asked for: while nobody asks, ssh2
 * stops opening the channel's window, and the program waits. stderr shares that
 * window, so it is read, and dropped once the program has answered, only while
 * stdout is waited for.
 */
class CommandOutput {
	private held: Buffer = Buffer.alloc(0);
	private ended = false;
	private stderr: Buffer | null = Buffer.alloc(0);
	private wake: () => void = () => {};
	readonly closed: Promise<void>;

	constructor(
		private readonly channel: ClientChannel,
		private readonly signal: AbortSignal,
	) {
		this.closed = new Promise((resolve) => channel.once("close", () => resolve()));
		channel.on("error", () => {});
		channel.on("readable", () => this.wake());
		channel.on("end", () => {
			this.ended = true;
			this.wake();
		});
		channel.stderr.on("error", () => {});
		channel.stderr.on("data", (chunk: Buffer) => {
			if (this.stderr === null) return;
			this.stderr = Buffer.concat([this.stderr, chunk]).subarray(-STDERR_BYTES);
		});
		channel.stderr.pause();
		signal.addEventListener("abort", this.leave, { once: true });
		if (signal.aborted) this.leave();
	}

	/** The client left: the program ends, and a wait with it. */
	private readonly leave = (): void => {
		closeChannel(this.channel);
		this.wake();
	};

	/** Skip to what follows `mark`, which must start within the first `within` bytes; false when the output ended before it. */
	async skipPast(mark: Buffer, within: number, deadline: number): Promise<boolean> {
		for (;;) {
			const at = this.held.subarray(0, within + mark.length).indexOf(mark);
			if (at !== -1) {
				this.held = this.held.subarray(at + mark.length);
				return true;
			}
			if (this.held.length >= within + mark.length) {
				throw unreadable("the host printed too much before the agent's program answered");
			}
			if (!(await this.more(deadline - Date.now()))) return false;
		}
	}

	/** The next line, without its end. */
	async line(): Promise<string> {
		for (;;) {
			const at = this.held.subarray(0, RECORD_BYTES).indexOf(0x0a);
			if (at !== -1) {
				const line = this.held.toString("latin1", 0, at);
				this.held = this.held.subarray(at + 1);
				return line;
			}
			if (this.held.length >= RECORD_BYTES) throw unreadable("the agent's program gave no record");
			if (!(await this.more(SILENT_MS))) throw this.endedEarly();
		}
	}

	/** Exactly `length` bytes, as they come. */
	async *bytes(length: number): AsyncGenerator<Buffer> {
		for (let left = length; left > 0; ) {
			if (this.held.length === 0 && !(await this.more(SILENT_MS))) throw this.endedEarly();
			const chunk = this.held.subarray(0, left);
			this.held = this.held.subarray(chunk.length);
			left -= chunk.length;
			yield chunk;
		}
	}

	/** What the command said on stderr, once it has all come. */
	async said(): Promise<string> {
		this.channel.stderr.resume();
		await this.within(STDERR_WITHIN_MS, this.closed);
		return this.stderr?.toString("utf8") ?? "";
	}

	/** The program answered: nothing it says on stderr is needed any more. */
	answered(): void {
		this.stderr = null;
	}

	/** Let go of the channel: the program ends at its next write. */
	close(): void {
		this.signal.removeEventListener("abort", this.leave);
		closeChannel(this.channel);
	}

	private endedEarly(): ExportFailure {
		return unreadable("the agent's program ended before the end of its logs");
	}

	/** Wait for more of stdout, `ms` at most; false once it has ended. */
	private async more(ms: number): Promise<boolean> {
		for (;;) {
			if (this.signal.aborted) throw unreadable("the client left");
			const available = this.channel.readableLength;
			const chunk =
				available === 0
					? (this.channel.read() as Buffer | null)
					: (this.channel.read(Math.min(available, DATA_BYTES)) as Buffer | null);
			if (chunk !== null) {
				this.held = this.held.length === 0 ? chunk : Buffer.concat([this.held, chunk]);
				return true;
			}
			if (this.ended) return false;
			this.channel.stderr.resume();
			const woken = await this.within(ms, new Promise<void>((resolve) => (this.wake = resolve)));
			this.channel.stderr.pause();
			if (!woken) throw unreadable("the agent's program did not answer in time");
		}
	}

	private within(ms: number, what: Promise<void>): Promise<boolean> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve(false), Math.max(0, ms));
			void what.then(() => {
				clearTimeout(timer);
				resolve(true);
			});
		});
	}
}

/** A paused channel says it closed only once what it holds is read: let it flow into nothing. */
function closeChannel(channel: ClientChannel): void {
	channel.removeAllListeners("readable");
	channel.on("error", () => {});
	channel.resume();
	channel.stderr.resume();
	try {
		channel.close();
	} catch {
		// The connection is gone, and the channel with it.
	}
}

/** Run `command`; the channel closes at once when it opens after the client left or too late. */
function run(
	client: SshClient,
	command: string,
	deadline: number,
	signal: AbortSignal,
): Promise<ClientChannel> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const settle = (): boolean => {
			if (settled) return false;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", leave);
			return true;
		};
		const leave = (): void => {
			if (settle()) reject(unreadable("the client left"));
		};
		const timer = setTimeout(() => {
			if (settle()) reject(unreadable("the host did not run the agent's program in time"));
		}, deadline - Date.now());
		signal.addEventListener("abort", leave, { once: true });
		try {
			client.exec(command, (error, channel) => {
				if (error) {
					if (settle()) reject(unreadable("the host refused to run the agent's program"));
				} else if (settle()) resolve(channel);
				else closeChannel(channel);
			});
		} catch {
			if (settle()) reject(unreadable("the host refused to run the agent's program"));
		}
	});
}

/** Whether `client` is gone, or goes within a moment: its command may end just before it. */
function lostSoon(client: SshClient, lost: () => boolean): Promise<boolean> {
	if (lost()) return Promise.resolve(true);
	return new Promise((resolve) => {
		const done = (): void => {
			clearTimeout(timer);
			client.off("close", done);
			resolve(lost());
		};
		const timer = setTimeout(done, LOST_WITHIN_MS);
		client.once("close", done);
	});
}

/**
 * The files `command` exports over `client`, each read before the next is asked
 * for. It ends once the program said that it gave everything, and fails for any
 * other end. `lost` says whether the connection is no more the one in force.
 */
export async function* exportedFiles(
	client: SshClient,
	command: string,
	lost: () => boolean,
	signal: AbortSignal,
): AsyncGenerator<ArchiveFile> {
	const deadline = Date.now() + ANSWER_MS + (shellStartAllowance(client) ?? SHELL_START_CEILING_MS);
	let given = false;
	let output: CommandOutput | null = null;
	try {
		if (signal.aborted) throw unreadable("the client left");
		output = new CommandOutput(await run(client, command, deadline, signal), signal);
		if (!(await output.skipPast(START, PRELUDE_BYTES, deadline))) {
			if (OPTION_REFUSED.test(await output.said())) {
				throw new ExportFailure(
					"AGENT_TOO_OLD",
					"The agent installed on this host is too old to give its logs",
				);
			}
			throw unreadable("the agent's program did not run on this host");
		}
		output.answered();
		const names = new Set<string>();
		let record = await output.line();
		while (record !== "end") {
			const name = /^file (.+)$/.exec(record)?.[1];
			if (name === undefined || !isAgentLogFile(name) || names.has(name)) {
				throw unreadable(
					record === "failed"
						? "the agent's program could not read its logs"
						: "the agent's program gave something else than its logs",
				);
			}
			names.add(name);
			const { bytes, next } = fileRecords(output);
			given = true;
			yield { name, bytes };
			record = await next;
		}
	} catch (error) {
		if (error instanceof ExportFailure && error.code === "AGENT_TOO_OLD") throw error;
		if (!given && !signal.aborted && (await lostSoon(client, lost))) {
			throw new ExportFailure("HOST_NOT_CONNECTED", "The connection to the host was lost");
		}
		throw error;
	} finally {
		output?.close();
	}
}

/** The bytes of one file, and, once they are read, the record that follows them. */
function fileRecords(output: CommandOutput): {
	bytes: AsyncGenerator<Buffer>;
	next: Promise<string>;
} {
	let after: (record: string) => void = () => {};
	const next = new Promise<string>((resolve) => {
		after = resolve;
	});
	async function* bytes(): AsyncGenerator<Buffer> {
		let last: number | undefined;
		for (;;) {
			const record = await output.line();
			const length = /^data (\d{1,5})$/.exec(record)?.[1];
			if (length === undefined) {
				if (record !== "failed" && last !== 0x0a) {
					throw unreadable("the agent's program gave a file that does not end at a line");
				}
				after(record);
				return;
			}
			if (Number(length) < 1 || Number(length) > DATA_BYTES)
				throw unreadable("the agent's program gave no record");
			for await (const chunk of output.bytes(Number(length))) {
				last = chunk.at(-1);
				yield chunk;
			}
		}
	}
	return { bytes: bytes(), next };
}
