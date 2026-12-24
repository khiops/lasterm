import { pipeline } from "node:stream";
import { crc32, createDeflateRaw } from "node:zlib";

/**
 * A ZIP written as a stream, each file's sizes and checksum after its bytes (a
 * data descriptor), names in UTF-8. Two forms of it:
 * - the logs of a machine (#1339, `zipStream`): deflated, no ZIP64. Nothing is
 *   known of a file before it is read. When a file cannot be read to its end, or
 *   a limit is passed, the stream fails before the record that ends an archive.
 * - a host's files (#840, `ZipWriter.stored`): as they are, with ZIP64 where a
 *   size, an offset or the count needs it. A file that fails is left out of the
 *   archive's directory, and the archive goes on.
 *
 * Nothing of a file is kept but its line of the directory, which is the
 * archive's last part.
 */

/** A file for an archive. Its bytes are read once, before the next file is asked for. */
export interface ArchiveFile {
	readonly name: string;
	readonly bytes: AsyncIterable<Buffer>;
}

/** What a ZIP without ZIP64 can hold. Lowered by tests. */
export const ZIP_LIMITS = {
	/** Of one file, compressed or not, and of the archive's own offsets. One more says "see ZIP64". */
	bytes: 0xffff_fffe,
	files: 0xffff,
};

export class ZipLimitError extends Error {
	constructor(what: string) {
		super(`the archive is past the ZIP format's limit on ${what}`);
		this.name = "ZipLimitError";
	}
}

/** What a 32-bit size or offset, and a 16-bit count, hold to say "see ZIP64". */
const SEE_ZIP64 = 0xffff_ffff;
const COUNT_SEE_ZIP64 = 0xffff;

/** 2.0: deflate and folders. */
const VERSION = 20;
/** 4.5: ZIP64. */
const VERSION_ZIP64 = 45;
/** Names in UTF-8 (bit 11). */
const UTF8 = 0x0800;
/** Sizes and checksum after the bytes (bit 3). */
const DESCRIPTOR = 0x0008;
const STORE = 0;
const DEFLATE = 8;
/** The MS-DOS attribute of a folder. */
const FOLDER = 0x10;

interface Written {
	readonly name: Buffer;
	readonly offset: number;
	readonly flags: number;
	readonly method: number;
	readonly attributes: number;
	readonly crc: number;
	readonly compressed: number;
	readonly size: number;
}

/** `date` as MS-DOS keeps it, in this computer's time. */
function dosTime(date: Date): number {
	const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
	const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
	return ((day << 16) | time) >>> 0;
}

/** The ZIP64 extra field holding `values`, or nothing without one. */
function zip64Extra(values: readonly number[]): Buffer {
	if (values.length === 0) return Buffer.alloc(0);
	const extra = Buffer.alloc(4 + 8 * values.length);
	extra.writeUInt16LE(0x0001, 0);
	extra.writeUInt16LE(8 * values.length, 2);
	for (const [index, value] of values.entries()) {
		extra.writeBigUInt64LE(BigInt(value), 4 + 8 * index);
	}
	return extra;
}

/** `zip64`: the file's sizes are 64-bit ones in its descriptor, which this has to announce. */
function localHeader(
	name: Buffer,
	time: number,
	flags: number,
	method: number,
	zip64: boolean,
): Buffer {
	const header = Buffer.alloc(30);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(zip64 ? VERSION_ZIP64 : VERSION, 4);
	header.writeUInt16LE(flags, 6);
	header.writeUInt16LE(method, 8);
	header.writeUInt32LE(time, 10);
	// Checksum and sizes stay zero: they are in the descriptor, and a folder has none.
	const extra = zip64Extra(zip64 ? [0, 0] : []);
	if (zip64) {
		header.writeUInt32LE(SEE_ZIP64, 18);
		header.writeUInt32LE(SEE_ZIP64, 22);
	}
	header.writeUInt16LE(name.length, 26);
	header.writeUInt16LE(extra.length, 28);
	return Buffer.concat([header, name, extra]);
}

function descriptor(file: Pick<Written, "crc" | "compressed" | "size">, zip64: boolean): Buffer {
	const bytes = Buffer.alloc(zip64 ? 24 : 16);
	bytes.writeUInt32LE(0x08074b50, 0);
	bytes.writeUInt32LE(file.crc, 4);
	if (zip64) {
		bytes.writeBigUInt64LE(BigInt(file.compressed), 8);
		bytes.writeBigUInt64LE(BigInt(file.size), 16);
	} else {
		bytes.writeUInt32LE(file.compressed, 8);
		bytes.writeUInt32LE(file.size, 12);
	}
	return bytes;
}

function directoryEntry(file: Written, time: number): Buffer {
	// In the order the ZIP64 field has them, each only where its own field is full.
	const large = [file.size, file.compressed, file.offset].filter((value) => value >= SEE_ZIP64);
	const extra = zip64Extra(large);
	const version = large.length > 0 ? VERSION_ZIP64 : VERSION;
	const entry = Buffer.alloc(46);
	entry.writeUInt32LE(0x02014b50, 0);
	entry.writeUInt16LE(version, 4);
	entry.writeUInt16LE(version, 6);
	entry.writeUInt16LE(file.flags, 8);
	entry.writeUInt16LE(file.method, 10);
	entry.writeUInt32LE(time, 12);
	entry.writeUInt32LE(file.crc, 16);
	entry.writeUInt32LE(Math.min(file.compressed, SEE_ZIP64), 20);
	entry.writeUInt32LE(Math.min(file.size, SEE_ZIP64), 24);
	entry.writeUInt16LE(file.name.length, 28);
	entry.writeUInt16LE(extra.length, 30);
	entry.writeUInt32LE(file.attributes, 38);
	entry.writeUInt32LE(Math.min(file.offset, SEE_ZIP64), 42);
	return Buffer.concat([entry, file.name, extra]);
}

function endOfDirectory(files: number, bytes: number, offset: number, zip64: boolean): Buffer {
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Math.min(files, COUNT_SEE_ZIP64), 8);
	end.writeUInt16LE(Math.min(files, COUNT_SEE_ZIP64), 10);
	end.writeUInt32LE(Math.min(bytes, SEE_ZIP64), 12);
	end.writeUInt32LE(Math.min(offset, SEE_ZIP64), 16);
	if (!zip64 || (files < COUNT_SEE_ZIP64 && bytes < SEE_ZIP64 && offset < SEE_ZIP64)) return end;
	const large = Buffer.alloc(56);
	large.writeUInt32LE(0x06064b50, 0);
	// What follows this field.
	large.writeBigUInt64LE(44n, 4);
	large.writeUInt16LE(VERSION_ZIP64, 12);
	large.writeUInt16LE(VERSION_ZIP64, 14);
	large.writeBigUInt64LE(BigInt(files), 24);
	large.writeBigUInt64LE(BigInt(files), 32);
	large.writeBigUInt64LE(BigInt(bytes), 40);
	large.writeBigUInt64LE(BigInt(offset), 48);
	const locator = Buffer.alloc(20);
	locator.writeUInt32LE(0x07064b50, 0);
	locator.writeBigUInt64LE(BigInt(offset + bytes), 8);
	locator.writeUInt32LE(1, 16);
	return Buffer.concat([large, locator, end]);
}

function within(bytes: number, what: string): void {
	if (bytes > ZIP_LIMITS.bytes) throw new ZipLimitError(what);
}

/**
 * The parts of one ZIP, each given as the bytes to send next. A file whose bytes
 * fail is in the archive's directory no more than if it had not been asked for,
 * and what it sent before stays in the stream: programs that read an archive by
 * its directory do not see it.
 */
export class ZipWriter {
	private readonly written: Written[] = [];
	private readonly time: number;
	private at = 0;
	private directoryAt = 0;

	/** `date` is every entry's. */
	constructor(date: Date = new Date()) {
		this.time = dosTime(date);
	}

	/** How many entries the archive has, and how many bytes were given so far. */
	get count(): number {
		return this.written.length;
	}

	get length(): number {
		return this.at;
	}

	/** An empty folder; what it holds comes as entries of its own. */
	*folder(path: string): Generator<Buffer, void, undefined> {
		const name = Buffer.from(`${path}/`, "utf8");
		const flags = UTF8;
		const offset = this.at;
		yield this.sent(localHeader(name, this.time, flags, STORE, false));
		this.written.push({
			name,
			offset,
			flags,
			method: STORE,
			attributes: FOLDER,
			crc: 0,
			compressed: 0,
			size: 0,
		});
	}

	/** A file as it is, of `size` bytes. */
	async *stored(
		path: string,
		size: number,
		bytes: AsyncIterable<Buffer> | Iterable<Buffer>,
	): AsyncGenerator<Buffer, void, undefined> {
		const name = Buffer.from(path, "utf8");
		const flags = UTF8 | DESCRIPTOR;
		const zip64 = size >= SEE_ZIP64;
		const offset = this.at;
		yield this.sent(localHeader(name, this.time, flags, STORE, zip64));
		let crc = 0;
		for await (const chunk of bytes) {
			crc = crc32(chunk, crc);
			yield this.sent(chunk);
		}
		const file = { name, offset, flags, method: STORE, attributes: 0, crc, compressed: size, size };
		yield this.sent(descriptor(file, zip64));
		this.written.push(file);
	}

	/** A file, deflated, within the limits of a ZIP without ZIP64. */
	async *deflated(file: ArchiveFile): AsyncGenerator<Buffer, void, undefined> {
		const name = Buffer.from(file.name, "utf8");
		const flags = UTF8 | DESCRIPTOR;
		const offset = this.at;
		yield this.sent(localHeader(name, this.time, flags, DEFLATE, false));

		let crc = 0;
		let size = 0;
		let compressed = 0;
		async function* counted(): AsyncGenerator<Buffer> {
			for await (const chunk of file.bytes) {
				crc = crc32(chunk, crc);
				size += chunk.length;
				within(size, "a file's size");
				yield chunk;
			}
		}
		// Its reader hears of a failure of the source, which destroys it; leaving
		// the loop before its end destroys it too, and lets go of the source.
		const deflated = pipeline(counted, createDeflateRaw(), () => {});
		for await (const chunk of deflated as AsyncIterable<Buffer>) {
			compressed += chunk.length;
			within(compressed, "a file's size");
			yield this.sent(chunk);
		}
		const entry = { name, offset, flags, method: DEFLATE, attributes: 0, crc, compressed, size };
		yield this.sent(descriptor(entry, false));
		this.written.push(entry);
	}

	/** The archive's directory, once every entry is given. `end` follows. */
	*directory(): Generator<Buffer, void, undefined> {
		this.directoryAt = this.at;
		for (const file of this.written) yield this.sent(directoryEntry(file, this.time));
	}

	/** What makes the archive whole; `zip64` as false for one kept within `ZIP_LIMITS`. */
	end(zip64 = true): Buffer {
		return endOfDirectory(this.count, this.at - this.directoryAt, this.directoryAt, zip64);
	}

	private sent(bytes: Buffer): Buffer {
		this.at += bytes.length;
		return bytes;
	}
}

/** The bytes of a ZIP of `files`, in their order. `date` is every file's. */
export async function* zipStream(
	files: AsyncIterable<ArchiveFile>,
	date: Date = new Date(),
): AsyncGenerator<Buffer, void, undefined> {
	const zip = new ZipWriter(date);
	for await (const file of files) {
		if (zip.count >= ZIP_LIMITS.files) throw new ZipLimitError("files");
		within(zip.length, "an archive's size");
		yield* zip.deflated(file);
	}
	within(zip.length, "an archive's size");
	yield* zip.directory();
	const end = zip.end(false);
	within(zip.length + end.length, "an archive's size");
	yield end;
}
