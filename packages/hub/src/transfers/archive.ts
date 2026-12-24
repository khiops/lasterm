import { FileAccessError, REASONS } from "../files/host-files.js";
import type { ArchiveReader } from "../files/host-files-service.js";
import { type OpenedFile, sameLook } from "../files/read-backend.js";
import { MAX_PATH_LENGTH, TREE_LIMITS, type TreeLimits } from "../files/tree.js";
import { ZipWriter } from "./zip-stream.js";

/**
 * Several files and folders of a host as one ZIP, for a browser (#840): the plan
 * a person agreed to, and the bytes of its archive, read as they are sent.
 *
 * What fails is left out and listed in the archive's last entry. A lost host
 * fails the archive instead: a short one never looks whole. Nothing here logs: a
 * path or a name is the user's.
 */

/** One file or folder of a plan. */
export interface PlanEntry {
	/** Its path on the host. */
	readonly source: string;
	/** Its path in the archive, `/` between names. */
	readonly dest: string;
	readonly kind: "file" | "directory";
}

/** Something that is not in an archive, and why, in words. */
export interface LeftOut {
	readonly source: string;
	readonly reason: string;
}

export interface ArchivePlan {
	/** The archive's own name. */
	readonly name: string;
	readonly entries: readonly PlanEntry[];
	/** What was left out before the archive was asked for. */
	readonly skipped: readonly LeftOut[];
}

/** The longest name of an archive, in characters. */
const MAX_NAME_LENGTH = 255;

/** Why a plan is not taken. Its message names no entry. */
export class PlanRefused extends Error {
	constructor(
		readonly code: "INVALID_PLAN" | "TOO_MANY_ITEMS",
		message: string,
	) {
		super(message);
		this.name = "PlanRefused";
	}
}

function invalid(message: string): PlanRefused {
	return new PlanRefused("INVALID_PLAN", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One name of a path: no separator, no control character, no half of a surrogate
 * pair, which UTF-8 cannot say, and not a folder's own or its parent's.
 */
function isName(name: string): boolean {
	return name !== "" && name !== "." && name !== ".." && !/[/\\\p{Cc}\p{Cs}]/u.test(name);
}

/** The plan a request's body holds; throws `PlanRefused`. */
export function readPlan(
	body: unknown,
	limits: Pick<TreeLimits, "files" | "entries"> = TREE_LIMITS,
): ArchivePlan {
	if (!isRecord(body)) throw invalid("The plan must be an object");
	const { name, entries, skipped } = body;
	if (typeof name !== "string" || name.length > MAX_NAME_LENGTH) {
		throw invalid(`name must be text of at most ${MAX_NAME_LENGTH} characters`);
	}
	if (!isName(name)) throw invalid("name must be one file name");
	if (!Array.isArray(entries) || !Array.isArray(skipped)) {
		throw invalid("entries and skipped must be lists");
	}
	if (
		entries.length + skipped.length > limits.entries ||
		entries.filter((entry) => isRecord(entry) && entry.kind === "file").length > limits.files
	) {
		throw new PlanRefused("TOO_MANY_ITEMS", "The plan holds more than one download can take");
	}
	const kinds = new Map<string, PlanEntry["kind"]>();
	const planned = entries.map((entry): PlanEntry => {
		if (!isRecord(entry)) throw invalid("Each entry must be an object");
		const { source, dest, kind } = entry;
		if (kind !== "file" && kind !== "directory") {
			throw invalid("An entry's kind must be file or directory");
		}
		if (typeof source !== "string" || source === "" || source.length > MAX_PATH_LENGTH) {
			throw invalid(`An entry's source must be a path of at most ${MAX_PATH_LENGTH} characters`);
		}
		if (
			typeof dest !== "string" ||
			dest.length > MAX_PATH_LENGTH ||
			// Absolute on Windows. A folder `C:` is one too: its entry is `C:/`.
			/^[a-z]:(\/|$)/i.test(dest) ||
			!dest.split("/").every(isName)
		) {
			throw invalid("An entry's dest must be a relative path of plain names");
		}
		if (kinds.has(dest)) throw invalid("Two entries have the same dest");
		kinds.set(dest, kind);
		return { source, dest, kind };
	});
	for (const { dest } of planned) {
		const parent = dest.lastIndexOf("/");
		if (parent !== -1 && kinds.get(dest.slice(0, parent)) !== "directory") {
			throw invalid("An entry is in a folder the plan does not have");
		}
	}
	const leftOut = skipped.map((item): LeftOut => {
		if (!isRecord(item) || typeof item.source !== "string" || typeof item.reason !== "string") {
			throw invalid("What was left out must have a source and a reason");
		}
		return { source: item.source, reason: item.reason };
	});
	return { name, entries: planned, skipped: leftOut };
}

/** The host stopped answering while its archive was made. */
export class HostLost extends Error {
	constructor() {
		super("the connection to the host was lost");
		this.name = "HostLost";
	}
}

/** A file's own failure, told apart from what ends the archive. */
class Unread extends Error {}

/** Why the host's file was not read. Never the host's own words. */
function reasonOf(error: unknown): string {
	const code = error instanceof FileAccessError ? error.code : null;
	if (code !== null && code in REASONS) return REASONS[code as keyof typeof REASONS];
	if (code === "UNSUPPORTED_PATH") return "its path cannot be asked for";
	return "it could not be read";
}

/** All the bytes of `file`, seen unchanged once they are read; an `Unread` otherwise. */
async function* unchangedBytes(
	file: OpenedFile,
	signal: AbortSignal,
): AsyncGenerator<Buffer, void, undefined> {
	const { look } = file;
	try {
		let length = 0;
		if (look.size > 0) {
			const source = await file.read(0, look.size);
			const stop = (): void => {
				source.destroy();
			};
			signal.addEventListener("abort", stop, { once: true });
			if (signal.aborted) stop();
			try {
				for await (const chunk of source as AsyncIterable<Buffer>) {
					length += chunk.length;
					yield chunk;
				}
			} finally {
				signal.removeEventListener("abort", stop);
			}
		}
		if (length !== look.size || !sameLook(await file.recheck(), look)) {
			throw new FileAccessError("FILE_CHANGED", REASONS.FILE_CHANGED);
		}
	} catch (error) {
		throw new Unread("not read", { cause: error });
	}
}

/** The first free name for the list of what was left out, compared without regard to case. */
function listName(plan: ArchivePlan): string {
	const taken = new Set(plan.entries.map(({ dest }) => dest.toLowerCase()));
	let name = "LASTERM-SKIPPED.txt";
	for (let n = 2; taken.has(name.toLowerCase()); n++) name = `LASTERM-SKIPPED (${n}).txt`;
	return name;
}

/** `text` on one line: a control character, or another line break, as its code. */
function oneLine(text: string): string {
	return text.replace(
		/[\p{Cc}\u2028\u2029]/gu,
		(character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

/**
 * The bytes of the archive of `plan`. Fails with `HostLost` once a file failed
 * and the host does not prove it still answers, and once `signal` is aborted,
 * after which nothing more is opened.
 */
export async function* archiveStream(
	plan: ArchivePlan,
	reader: ArchiveReader,
	signal: AbortSignal,
): AsyncGenerator<Buffer, void, undefined> {
	const zip = new ZipWriter();
	const leftOut = [...plan.skipped];

	const failed = async (source: string, error: unknown): Promise<void> => {
		signal.throwIfAborted();
		// Whatever the failure says: a file cut short looks like one that changed.
		if (!(await reader.answers(signal))) throw new HostLost();
		leftOut.push({ source, reason: reasonOf(error) });
	};

	for (const { source, dest, kind } of plan.entries) {
		signal.throwIfAborted();
		if (kind === "directory") {
			yield* zip.folder(dest);
			continue;
		}
		let file: OpenedFile;
		try {
			file = await reader.open(source);
		} catch (error) {
			await failed(source, error);
			continue;
		}
		let closed = false;
		const close = (): void => {
			if (closed) return;
			closed = true;
			void file.close();
		};
		// A read that is only starting ends with its file.
		signal.addEventListener("abort", close, { once: true });
		try {
			signal.throwIfAborted();
			yield* zip.stored(dest, file.look.size, unchangedBytes(file, signal));
		} catch (error) {
			if (!(error instanceof Unread)) throw error;
			// Before anything more is asked of the host.
			close();
			await failed(source, error.cause);
		} finally {
			signal.removeEventListener("abort", close);
			close();
		}
	}
	signal.throwIfAborted();
	if (leftOut.length > 0) {
		const lines = leftOut.map(({ source, reason }) => `${oneLine(source)}\t${oneLine(reason)}\n`);
		const list = Buffer.from(lines.join(""), "utf8");
		yield* zip.stored(listName(plan), list.length, [list]);
	}
	yield* zip.directory();
	yield zip.end();
}
