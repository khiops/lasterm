/**
 * What browsing a host's files answers (#832), whichever way the hub reaches
 * them: the hub's own file system for the local host, SFTP or SSH commands for
 * a remote one. Every backend implements `FileBackend`; the file service picks
 * one per host.
 */

/** What an entry is, as `lstat` says: a link is a link, whatever it points to. */
export type FileKind = "file" | "directory" | "symlink" | "other";

/** What a link points to, followed: `missing` when it leads nowhere the host can reach. */
export type LinkKind = "file" | "directory" | "other" | "missing";

export interface FileEntry {
	readonly name: string;
	readonly kind: FileKind;
	/** Bytes, for a file or a link; null for a folder, or when the host does not say. */
	readonly size: number | null;
	/** Last modified, ISO 8601; null when the host does not say. */
	readonly mtime: string | null;
	/**
	 * The POSIX `st_mode`, file type and permission bits, as the host gives it; null when it gives
	 * none: the local host of a Windows hub, a Windows host over SSH commands, a drive at a Windows
	 * root, an SFTP server that sends no permissions. A Windows host over SFTP gives the bits its
	 * server makes up, which do not reflect its ACLs.
	 */
	readonly mode: number | null;
	/**
	 * A Windows entry's attributes (`dwFileAttributes`), whole, as its agent reads them (#1201);
	 * null elsewhere, and on every way to the files but the agent.
	 */
	readonly attributes: number | null;
	/**
	 * Who owns it, by name, as its agent reads it (#1201): the uid's name on Unix, `DOMAIN\name`
	 * on Windows, the id itself (decimal, or the SID) when the system has no name. Null when the
	 * agent cannot read it, and on every way to the files but the agent.
	 */
	readonly owner: string | null;
	/** Its group, as `owner` (on Windows, the descriptor's primary group). */
	readonly group: string | null;
	/** What a link holds, as the host reads it; absent when it does not say. */
	readonly linkTarget?: string;
	/** What a link leads to, followed. Only on a link. */
	readonly linkKind?: LinkKind;
}

export interface FileListing {
	/** The folder listed, as `normaliseHostPath` spells it. */
	readonly path: string;
	/** Folders first, then by name; at most `LISTING_CAP`. */
	readonly entries: FileEntry[];
	/** How many more entries the folder holds past `LISTING_CAP`: 0 for a whole listing. */
	readonly truncated: number;
	/**
	 * Only for the folder a panel opens at, asked for without a path (#836):
	 * the fallback folder the settings name for a terminal whose directory is
	 * unknown (`transferFallbackDir`), or the home.
	 */
	readonly start?: StartFolder;
	/**
	 * With `start: "home"` only, when a fallback folder is set but cannot be
	 * opened: why, for the client to show. It may name the path: never logged.
	 */
	readonly fallbackProblem?: string;
	/** The same as a path and a code, for a client to say in its own language. Never logged. */
	readonly fallbackError?: FallbackError;
}

/** Why a fallback folder cannot be opened; its variables stay as written when they cannot be read. */
export interface FallbackError {
	readonly path: string;
	readonly code: FallbackErrorCode;
	/**
	 * What the code leaves out: what is wrong with the path, in English, or why the variables are
	 * unread, which may hold the host's own words, in its language.
	 */
	readonly detail?: string;
}

export type FallbackErrorCode =
	| "NOT_FOUND"
	| "NOT_A_DIRECTORY"
	| "PERMISSION_DENIED"
	| "UNSUPPORTED_PATH"
	| "VARIABLES_UNREADABLE";

/** Which folder a listing asked for without a path is: the fallback the settings name, or the home. */
export type StartFolder = "fallback" | "home";

export interface FileStat extends FileEntry {
	readonly path: string;
}

/** The space the host's user may still write in a folder's file system, and its size, in bytes. */
export interface FreeSpace {
	readonly path: string;
	/** Null when the host does not say (a share whose space Windows does not report, for one). */
	readonly available: number | null;
	readonly total: number | null;
}

/** The most entries a listing returns; the count of the rest is in `truncated`. */
export const LISTING_CAP = 5_000;

export type FileErrorCode =
	| "HOST_NOT_CONNECTED"
	| "NOT_FOUND"
	| "NOT_A_DIRECTORY"
	| "ALREADY_EXISTS"
	| "PERMISSION_DENIED"
	| "UNSUPPORTED_PATH"
	| "NO_SPACE"
	/** A download names something that is not a regular file (#840). */
	| "NOT_A_FILE"
	/** A download names a link, which is not followed (#840). */
	| "LINK_NOT_FOLLOWED"
	/** The file changed between two looks of one download (#840). */
	| "FILE_CHANGED"
	/** A folder holds more than one download can take (#840). */
	| "TOO_MANY_ITEMS"
	| "FILE_ACCESS_FAILED";

/**
 * Why a request on a host's files did not succeed. Its message is the client's:
 * it may name the path, so it is never logged.
 */
export class FileAccessError extends Error {
	constructor(
		readonly code: FileErrorCode,
		message: string,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = "FileAccessError";
	}
}

/** What each code says of a path, and of the folder a new one would be in. */
export const REASONS = {
	NOT_FOUND: "it does not exist",
	NOT_A_DIRECTORY: "it is not a folder",
	ALREADY_EXISTS: "it exists already",
	PERMISSION_DENIED: "permission denied",
	PARENT_NOT_FOUND: "the folder it would be in does not exist",
	PARENT_NOT_A_DIRECTORY: "what it would be in is not a folder",
	NO_SPACE: "the host's disk is full",
	NOT_A_FILE: "it is not a file",
	LINK_NOT_FOLLOWED: "it is a link, and links are not followed",
	FILE_CHANGED: "it changed while it was being read",
} as const;

export function linkNotFollowed(what: string): FileAccessError {
	return new FileAccessError("LINK_NOT_FOLLOWED", `${what}: ${REASONS.LINK_NOT_FOLLOWED}`);
}

/**
 * An answer that settles a request whichever backend gave it: trying another
 * would only say the same. A `FILE_ACCESS_FAILED` does not: another way to the
 * host may succeed.
 */
export function isDefinitive(error: unknown): error is FileAccessError {
	return error instanceof FileAccessError && error.code !== "FILE_ACCESS_FAILED";
}

/**
 * One way to a host's files. Every path it is handed is absolute and already
 * normalised for the host's style (`normaliseHostPath`); it throws
 * `FileAccessError`, or anything else for a failure it cannot name.
 */
export interface FileBackend {
	/** The account's home folder, normalised. */
	home(): Promise<string>;
	/**
	 * The entries of `dir`, in any order. Hidden ones (a name starting with
	 * `.`) may be left out when `hidden` is false; the service drops any left in.
	 */
	list(dir: string, hidden: boolean): Promise<FileEntry[]>;
	stat(path: string): Promise<FileEntry>;
	freeSpace(dir: string): Promise<{ available: number | null; total: number | null }>;
	/** Create the folder `path`, whose parent exists; refuse one that exists. */
	mkdir(path: string): Promise<void>;
	/**
	 * The values of the environment variables `names` for the account the host
	 * runs terminals as, keyed by the name asked: only those set. Read to
	 * expand a folder of the settings as the agent expands a terminal's `cwd`
	 * (#836). Names are compared as the host compares them: without regard to
	 * case on Windows.
	 */
	env(names: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/** Whether a name is hidden: it starts with a dot, on every host, whatever its attributes. */
export function isHiddenName(name: string): boolean {
	return name.startsWith(".");
}

function isFolderLike(entry: FileEntry): boolean {
	return entry.kind === "directory" || (entry.kind === "symlink" && entry.linkKind === "directory");
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Folders (and links to them) first, then by name as a person reads it, ties by code point. */
export function compareEntries(a: FileEntry, b: FileEntry): number {
	const folders = Number(isFolderLike(b)) - Number(isFolderLike(a));
	if (folders !== 0) return folders;
	const named = collator.compare(a.name, b.name);
	if (named !== 0) return named;
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** A backend's entries as a listing answers them: hidden ones dropped unless asked for, sorted, capped. */
export function finishListing(
	path: string,
	entries: readonly FileEntry[],
	hidden: boolean,
): FileListing {
	const shown = hidden ? [...entries] : entries.filter((entry) => !isHiddenName(entry.name));
	shown.sort(compareEntries);
	return {
		path,
		entries: shown.slice(0, LISTING_CAP),
		truncated: Math.max(0, shown.length - LISTING_CAP),
	};
}

/** Seconds since the epoch, as hosts report a time, in ISO 8601; null for anything else. */
export function isoFromSeconds(seconds: number | null | undefined): string | null {
	if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
	const date = new Date(seconds * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** POSIX `st_mode` type bits. */
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

/** What a POSIX mode says an entry is. */
export function kindOfMode(mode: number): FileKind {
	switch (mode & S_IFMT) {
		case S_IFDIR:
			return "directory";
		case S_IFREG:
			return "file";
		case S_IFLNK:
			return "symlink";
		default:
			return "other";
	}
}

/** What a POSIX mode says a link leads to, once followed. */
export function linkKindOfMode(mode: number): LinkKind {
	const kind = kindOfMode(mode);
	return kind === "symlink" ? "other" : kind;
}

/**
 * An entry from what a POSIX `stat` or SFTP says: its size only for what is not a folder, its mode
 * as given. An SFTP server may send no permissions: the mode is then undefined, the entry's mode
 * null and its kind "other".
 */
export function entryFromMode(
	name: string,
	mode: number | undefined,
	size: number | null,
	mtimeSeconds: number | null,
): FileEntry {
	const kind = mode === undefined ? "other" : kindOfMode(mode);
	return {
		name,
		kind,
		size: kind === "directory" ? null : size,
		mtime: isoFromSeconds(mtimeSeconds),
		mode: mode ?? null,
		attributes: null,
		owner: null,
		group: null,
	};
}

/** What a Windows root, or one of its drives, says of itself on a way to the files but the agent: a folder. */
export function rootEntry(): Omit<FileEntry, "name"> {
	return {
		kind: "directory",
		size: null,
		mtime: null,
		mode: null,
		attributes: null,
		owner: null,
		group: null,
	};
}

/** Run `task` on every item, at most `limit` at a time, in order. */
export async function mapLimited<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index] as T, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}
