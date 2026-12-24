import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { DETAIL_FILE_BYTES, isHubDetailFile } from "../logging/detail-files.js";
import type { ArchiveFile } from "../transfers/zip-stream.js";

/**
 * The log files of a logs folder, for a download (#1339): which names they
 * have, and how the hub reads its own. The agent's program reads its own the
 * same way (`crates/lasterm-agent/src/export_logs.rs`).
 *
 * A file is read from its first byte to the last line end within the size it
 * had when it was opened: it may be written, moved or deleted meanwhile. Only
 * regular files, and never through a link. What is open closes when the request
 * it is read for ends (`signal`), whether it is being read or not.
 */

/** What is read of a file at a time, whatever the length of the file or of its lines. */
const BUFFER_BYTES = 64 * 1024;

const AGENT_FILES = [
	/^agent-daemon\.\d{4}-\d{2}-\d{2}\.jsonl$/,
	/^agent-detail\.\d{8}T\d{9}Z\.\d+\.\d+\.jsonl$/,
];

/** Whether `name` is one an agent gives a log file of its own. */
export function isAgentLogFile(name: string): boolean {
	return AGENT_FILES.some((shape) => shape.test(name));
}

const readAt = promisify(fs.read);

/** A log file open for reading, at the size it then had. */
class OpenLog {
	private closed = false;
	private reading = false;

	private constructor(
		private readonly fd: number,
		private readonly size: number,
		private readonly signal: AbortSignal,
	) {
		signal.addEventListener("abort", this.close, { once: true });
	}

	/**
	 * Open `file` if it is a regular one: null for one that is not there, a link
	 * or anything else. Runs to its end without waiting. Throws for a regular
	 * file that cannot be opened.
	 */
	static open(file: string, signal: AbortSignal): OpenLog | null {
		signal.throwIfAborted();
		const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
		// Named again between the look and the opening: it is looked at again.
		for (let attempt = 0; attempt < 5; attempt++) {
			const named = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
			if (named === undefined || !named.isFile()) return null;
			let fd: number;
			try {
				fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
			} catch (error) {
				if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
				throw error;
			}
			try {
				const opened = fs.fstatSync(fd, { bigint: true });
				if (opened.isFile() && opened.ino === named.ino && opened.dev === named.dev) {
					return new OpenLog(fd, Number(opened.size), signal);
				}
			} catch (error) {
				fs.closeSync(fd);
				throw error;
			}
			fs.closeSync(fd);
		}
		throw new Error("a log file was replaced each time it was opened");
	}

	/** Its whole lines, or null when it holds none. */
	async lines(): Promise<AsyncGenerator<Buffer> | null> {
		const end = await this.lastLineEnd();
		return end === 0 ? null : this.upTo(end);
	}

	readonly close = (): void => {
		if (this.closed) return;
		this.closed = true;
		this.signal.removeEventListener("abort", this.close);
		// A read under way still uses it, and closes it once it is done.
		if (!this.reading) fs.closeSync(this.fd);
	};

	/** Where the last line ends within the file's size, looked for from the end; 0 for none. */
	private async lastLineEnd(): Promise<number> {
		const buffer = Buffer.allocUnsafe(BUFFER_BYTES);
		for (let end = this.size; end > 0; ) {
			const start = Math.max(0, end - BUFFER_BYTES);
			const chunk = buffer.subarray(0, end - start);
			await this.fill(chunk, start);
			const at = chunk.lastIndexOf(0x0a);
			if (at !== -1) return start + at + 1;
			end = start;
		}
		return 0;
	}

	private async *upTo(end: number): AsyncGenerator<Buffer> {
		for (let at = 0; at < end; ) {
			// Its own memory: the reader may keep a chunk while the next is read.
			const chunk = Buffer.allocUnsafe(Math.min(BUFFER_BYTES, end - at));
			await this.fill(chunk, at);
			at += chunk.length;
			yield chunk;
		}
	}

	private async fill(chunk: Buffer, from: number): Promise<void> {
		for (let filled = 0; filled < chunk.length; ) {
			if (this.closed) throw new Error("a log file was closed before its end");
			this.reading = true;
			let bytesRead: number;
			try {
				({ bytesRead } = await readAt(
					this.fd,
					chunk,
					filled,
					chunk.length - filled,
					from + filled,
				));
			} finally {
				this.reading = false;
				if (this.closed) fs.closeSync(this.fd);
			}
			if (bytesRead === 0) throw new Error("a log file ended before its size");
			filled += bytesRead;
		}
	}
}

/** The names in `dir`, in order. A folder that does not exist has none, and is not created. */
function namesIn(dir: string): string[] {
	try {
		return fs.readdirSync(dir).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/**
 * Every log file of the hub's computer, the agent's and the hub's, whole.
 * `hub.jsonl.old` and `hub.jsonl` are opened together before anything else:
 * the hub itself moves one over the other, without waiting, as this does.
 */
export async function* hubComputerFiles(
	dir: string,
	signal: AbortSignal,
): AsyncGenerator<ArchiveFile> {
	const pair = new Map<string, OpenLog | null>();
	try {
		for (const name of ["hub.jsonl.old", "hub.jsonl"]) {
			pair.set(name, OpenLog.open(path.join(dir, name), signal));
		}
		const names = namesIn(dir);
		const order = [
			...names.filter(isAgentLogFile),
			...pair.keys(),
			...names.filter(isHubDetailFile),
		];
		for (const name of order) {
			const file = pair.has(name) ? pair.get(name) : OpenLog.open(path.join(dir, name), signal);
			if (!file) continue;
			try {
				const bytes = await file.lines();
				if (bytes !== null) yield { name, bytes };
			} finally {
				file.close();
			}
		}
	} finally {
		for (const file of pair.values()) file?.close();
	}
}

/** The hub's detail files, each reduced to the lines about `hostId`; those without one are left out. */
export async function* detailAbout(
	dir: string,
	hostId: string,
	signal: AbortSignal,
): AsyncGenerator<ArchiveFile> {
	for (const name of namesIn(dir).filter(isHubDetailFile)) {
		const file = OpenLog.open(path.join(dir, name), signal);
		if (file === null) continue;
		try {
			const lines = await file.lines();
			if (lines === null) continue;
			const found = linesAbout(lines, hostId);
			const first = await found.next();
			if (first.done !== true) yield { name, bytes: startingWith(first.value, found) };
		} finally {
			file.close();
		}
	}
}

/** `first`, then what `rest` has left. */
export async function* startingWith<T>(first: T, rest: AsyncGenerator<T>): AsyncGenerator<T> {
	yield first;
	yield* rest;
}

/**
 * The lines of `chunks` whose object names `hostId` at its top, byte for byte,
 * wherever the chunks cut them. A line longer than any the hub writes is not
 * one of its own, and is passed over without being kept.
 */
export async function* linesAbout(
	chunks: AsyncIterable<Buffer>,
	hostId: string,
): AsyncGenerator<Buffer> {
	let begun: Buffer[] = [];
	let length = 0;
	for await (const chunk of chunks) {
		const found: Buffer[] = [];
		let from = 0;
		for (let at = chunk.indexOf(0x0a); at !== -1; at = chunk.indexOf(0x0a, from)) {
			const rest = chunk.subarray(from, at + 1);
			if (length + rest.length <= DETAIL_FILE_BYTES) {
				const line = begun.length === 0 ? rest : Buffer.concat([...begun, rest]);
				if (isAbout(line, hostId)) found.push(line);
			}
			begun = [];
			length = 0;
			from = at + 1;
		}
		const cut = chunk.subarray(from);
		length += cut.length;
		if (length > DETAIL_FILE_BYTES) begun = [];
		else if (cut.length > 0) begun.push(cut);
		if (found.length > 0) yield Buffer.concat(found);
	}
}

function isAbout(line: Buffer, hostId: string): boolean {
	// Most lines are another machine's, and need no parsing to be passed over.
	if (!line.includes(hostId)) return false;
	try {
		const entry = JSON.parse(line.toString("utf8")) as { hostId?: unknown } | null;
		return entry?.hostId === hostId;
	} catch {
		return false;
	}
}
