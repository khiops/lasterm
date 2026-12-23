import { pipeline } from "node:stream";
import { crc32, createDeflateRaw } from "node:zlib";

/**
 * A ZIP written as a stream (#1339): deflated, each file's sizes and checksum
 * after its bytes (a data descriptor), names in UTF-8, no ZIP64. Nothing is
 * known of a file before it is read, and nothing of it is kept: what waits for
 * the reader is one file's compressor.
 *
 * The directory of the archive is its last part, and the record that ends it is
 * what makes it open. When a file cannot be read to its end, or a limit is
 * passed, the stream fails before writing that record.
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

/** 2.0: deflate. */
const VERSION = 20;
/** Sizes and checksum after the bytes (bit 3), names in UTF-8 (bit 11). */
const FLAGS = 0x0808;
const DEFLATE = 8;

interface Written {
	readonly name: Buffer;
	readonly offset: number;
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

function localHeader(name: Buffer, time: number): Buffer {
	const header = Buffer.alloc(30);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(VERSION, 4);
	header.writeUInt16LE(FLAGS, 6);
	header.writeUInt16LE(DEFLATE, 8);
	header.writeUInt32LE(time, 10);
	// Checksum and sizes stay zero: they are in the descriptor.
	header.writeUInt16LE(name.length, 26);
	return Buffer.concat([header, name]);
}

function descriptor(file: Written): Buffer {
	const bytes = Buffer.alloc(16);
	bytes.writeUInt32LE(0x08074b50, 0);
	bytes.writeUInt32LE(file.crc, 4);
	bytes.writeUInt32LE(file.compressed, 8);
	bytes.writeUInt32LE(file.size, 12);
	return bytes;
}

function directoryEntry(file: Written, time: number): Buffer {
	const entry = Buffer.alloc(46);
	entry.writeUInt32LE(0x02014b50, 0);
	entry.writeUInt16LE(VERSION, 4);
	entry.writeUInt16LE(VERSION, 6);
	entry.writeUInt16LE(FLAGS, 8);
	entry.writeUInt16LE(DEFLATE, 10);
	entry.writeUInt32LE(time, 12);
	entry.writeUInt32LE(file.crc, 16);
	entry.writeUInt32LE(file.compressed, 20);
	entry.writeUInt32LE(file.size, 24);
	entry.writeUInt16LE(file.name.length, 28);
	entry.writeUInt32LE(file.offset, 42);
	return Buffer.concat([entry, file.name]);
}

function endOfDirectory(files: number, bytes: number, offset: number): Buffer {
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files, 8);
	end.writeUInt16LE(files, 10);
	end.writeUInt32LE(bytes, 12);
	end.writeUInt32LE(offset, 16);
	return end;
}

/** The bytes of a ZIP of `files`, in their order. `date` is every file's. */
export async function* zipStream(
	files: AsyncIterable<ArchiveFile>,
	date: Date = new Date(),
): AsyncGenerator<Buffer, void, undefined> {
	const time = dosTime(date);
	const written: Written[] = [];
	let offset = 0;
	const within = (bytes: number, what: string): void => {
		if (bytes > ZIP_LIMITS.bytes) throw new ZipLimitError(what);
	};
	for await (const file of files) {
		if (written.length >= ZIP_LIMITS.files) throw new ZipLimitError("files");
		within(offset, "an archive's size");
		const name = Buffer.from(file.name, "utf8");
		const start = offset;
		const header = localHeader(name, time);
		offset += header.length;
		yield header;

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
			yield chunk;
		}
		const entry: Written = { name, offset: start, crc, compressed, size };
		written.push(entry);
		offset += compressed;
		const after = descriptor(entry);
		offset += after.length;
		yield after;
	}
	within(offset, "an archive's size");
	let directory = 0;
	for (const file of written) {
		const entry = directoryEntry(file, time);
		directory += entry.length;
		yield entry;
	}
	const end = endOfDirectory(written.length, directory, offset);
	within(offset + directory + end.length, "an archive's size");
	yield end;
}
