import { type FileHandle, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import * as path from "node:path";

/** The most every `hub-detail` file of a folder takes together. */
export const DETAIL_FOLDER_BYTES = 48_000_000;
/** The most one file takes; what room is made for before it is created. */
export const DETAIL_FILE_BYTES = 1_000_000;
/** The most lines waiting for the disk take. */
const QUEUE_BYTES = 1024 * 1024;
/** A write that has not returned after this long is said as a loss. */
const WRITE_STUCK_AFTER_MS = 5_000;

const FILE_NAME = /^hub-detail\.(\d{8})T(\d{9})Z\.\d+\.\d+\.jsonl$/;

/** Whether `name` is one a detail file of the hub has. */
export function isHubDetailFile(name: string): boolean {
	return FILE_NAME.test(name);
}

export interface DetailFilesOptions {
	/** Told the first time lines are lost, or may be, since recording began. */
	readonly onLoss: () => void;
	readonly folderBytes?: number;
	readonly fileBytes?: number;
	readonly queueBytes?: number;
	/** Deletes one finished file; tests make it fail. */
	readonly remove?: (file: string) => Promise<void>;
}

interface CurrentFile {
	readonly handle: FileHandle;
	written: number;
}

interface FoundFile {
	readonly file: string;
	/** The time in its name, as `YYYYMMDDhhmmssmmm`. */
	readonly time: string;
	readonly size: number;
}

/** Stands for "finish the current file" among the lines. */
const FINISH = Symbol("finish");

/**
 * The files the hub's detailed logging goes to (#1339, STORAGE.md § 12.3):
 * `hub-detail.<UTC time>.<pid>.<number>.jsonl`, bounded in bytes over the folder.
 * No file is ever renamed, and no other name is counted or deleted.
 *
 * **Which files are finished.** The folder is in the state directory, whose lock
 * the hub holds for as long as it runs, and which the kernel releases with the
 * process: no other hub writes there. Every file but this object's current one
 * is therefore finished, one a crash left included.
 *
 * **Nothing here waits for the disk.** `write` queues, bounded in bytes, and one
 * writer empties the queue. A line that cannot be written is dropped.
 */
export class DetailFiles {
	private readonly queue: (string | typeof FINISH)[] = [];
	private queuedBytes = 0;
	private writer: Promise<void> | null = null;
	private current: CurrentFile | null = null;
	private nextNumber = 1;
	private lossSaid = false;
	private readonly folderBytes: number;
	private readonly fileBytes: number;
	private readonly queueBytes: number;
	private readonly remove: (file: string) => Promise<void>;

	constructor(
		private readonly dir: string,
		private readonly options: DetailFilesOptions,
	) {
		this.folderBytes = options.folderBytes ?? DETAIL_FOLDER_BYTES;
		this.fileBytes = options.fileBytes ?? DETAIL_FILE_BYTES;
		this.queueBytes = options.queueBytes ?? QUEUE_BYTES;
		this.remove = options.remove ?? unlink;
	}

	/** Queue one line, without its line break. */
	write(line: string): void {
		const text = `${line}\n`;
		const size = Buffer.byteLength(text);
		if (size > this.fileBytes || this.queuedBytes + size > this.queueBytes) {
			this.lost();
			return;
		}
		this.queue.push(text);
		this.queuedBytes += size;
		this.start();
	}

	/** Close the current file once what is queued is written: recording ended. */
	finish(): void {
		if (this.queue.at(-1) === FINISH) return;
		this.queue.push(FINISH);
		this.start();
	}

	/** Wait until everything queued is written, at most `withinMs`. */
	async flush(withinMs: number): Promise<void> {
		if (this.writer === null) return;
		let timer: NodeJS.Timeout | undefined;
		const expired = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, withinMs);
		});
		await Promise.race([this.writer, expired]);
		clearTimeout(timer);
	}

	private lost(): void {
		if (this.lossSaid) return;
		this.lossSaid = true;
		this.options.onLoss();
	}

	private start(): void {
		if (this.writer !== null) return;
		const stuck = setTimeout(() => this.lost(), WRITE_STUCK_AFTER_MS).unref();
		this.writer = this.empty(stuck).finally(() => {
			clearTimeout(stuck);
			this.writer = null;
			if (this.queue.length > 0) this.start();
		});
	}

	/** `stuck` goes off when one step takes too long. */
	private async empty(stuck: NodeJS.Timeout): Promise<void> {
		while (this.queue.length > 0) {
			stuck.refresh();
			if (this.queue[0] === FINISH) {
				this.queue.shift();
				await this.closeCurrent();
				this.lossSaid = false;
				continue;
			}
			try {
				await this.writeSome();
			} catch {
				this.lost();
			}
		}
	}

	/** Write the first lines of the queue that fit in one file. Taken off it, written or lost. */
	private async writeSome(): Promise<void> {
		const first = this.queue[0] as string;
		if (
			this.current !== null &&
			(this.current.written + Buffer.byteLength(first) > this.fileBytes ||
				(await isGone(this.current.handle)))
		) {
			await this.closeCurrent();
		}
		const room = this.fileBytes - (this.current?.written ?? 0);
		let text = "";
		let size = 0;
		for (;;) {
			const line = this.queue[0];
			if (typeof line !== "string") break;
			const bytes = Buffer.byteLength(line);
			if (size + bytes > room) break;
			this.queue.shift();
			this.queuedBytes -= bytes;
			text += line;
			size += bytes;
		}
		this.current ??= await this.create();
		const { handle, written } = this.current;
		try {
			await writeAt(handle, Buffer.from(text), written);
		} catch (error) {
			// Part of it may be there: cut back to whole lines. A file that cannot be
			// is finished as it is, a part of a line at its end, and the next line
			// starts another.
			try {
				await handle.truncate(written);
			} catch {
				await this.closeCurrent();
			}
			throw error;
		}
		this.current.written = written + size;
	}

	private async closeCurrent(): Promise<void> {
		const current = this.current;
		this.current = null;
		try {
			await current?.handle.close();
		} catch {
			// Nothing more is written to it either way.
		}
	}

	private async create(): Promise<CurrentFile> {
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const files = await this.files();
		await this.makeRoom(files);
		const latest = files.at(-1)?.time ?? "";
		const now = digits(Date.now());
		// Later than every file there, so that a clock set back does not make it
		// the oldest.
		const time = now > latest ? now : digits(parseDigits(latest) + 1);
		if (time <= latest) throw new Error("no later file name is left");
		const name = `hub-detail.${time.slice(0, 8)}T${time.slice(8)}Z.${process.pid}.${this.nextNumber}.jsonl`;
		this.nextNumber += 1;
		return { handle: await open(path.join(this.dir, name), "wx", 0o600), written: 0 };
	}

	/** Delete the oldest files until one more fits, or refuse. */
	private async makeRoom(files: readonly FoundFile[]): Promise<void> {
		const allowed = this.folderBytes - this.fileBytes;
		let total = files.reduce((sum, { size }) => sum + size, 0);
		for (const { file, size } of files) {
			if (total <= allowed) return;
			try {
				// A link put there since it was listed is not a file of ours.
				if (!(await lstat(file)).isFile()) continue;
				await this.remove(file);
				total -= size;
			} catch {
				// It stays, and still counts.
			}
		}
		if (total > allowed) throw new Error("no room left for detailed logging");
	}

	/** The regular files with a detail name, oldest first. */
	private async files(): Promise<FoundFile[]> {
		const found: FoundFile[] = [];
		for (const name of await readdir(this.dir)) {
			const match = FILE_NAME.exec(name);
			if (match === null) continue;
			const file = path.join(this.dir, name);
			try {
				const stat = await lstat(file);
				if (stat.isFile()) found.push({ file, time: `${match[1]}${match[2]}`, size: stat.size });
			} catch (error) {
				// Gone since it was listed: a person deleted it.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		return found.sort((a, b) => (`${a.time} ${a.file}` < `${b.time} ${b.file}` ? -1 : 1));
	}
}

/** Whether the file was deleted under its writer. */
async function isGone(handle: FileHandle): Promise<boolean> {
	try {
		return (await handle.stat()).nlink === 0;
	} catch {
		return true;
	}
}

async function writeAt(handle: FileHandle, data: Buffer, position: number): Promise<void> {
	let done = 0;
	while (done < data.length) {
		const { bytesWritten } = await handle.write(data, done, data.length - done, position + done);
		if (bytesWritten === 0) throw new Error("nothing was written");
		done += bytesWritten;
	}
}

/** A moment as `YYYYMMDDhhmmssmmm`, in UTC. */
function digits(ms: number): string {
	return new Date(ms).toISOString().replace(/\D/g, "");
}

function parseDigits(text: string): number {
	const part = (from: number, to: number): number => Number(text.slice(from, to));
	return Date.UTC(
		part(0, 4),
		part(4, 6) - 1,
		part(6, 8),
		part(8, 10),
		part(10, 12),
		part(12, 14),
		part(14, 17),
	);
}
