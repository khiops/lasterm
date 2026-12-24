import { FileAccessError, type FileEntry, type FileErrorCode, REASONS } from "./host-files.js";
import { joinHostPath, normaliseHostPath, type PathStyle } from "./host-paths.js";

/**
 * Everything a folder of a host holds (#840), for a download of it: each entry
 * once, by its path under the folder, a folder before what it holds. The host
 * is read the way the content route reads it, never through its agent, so that
 * what is listed as a file is something that route can be asked for.
 *
 * What cannot be read is said, never dropped: a panel's listing may leave out
 * an entry it could not look at, a download may not. Nothing here logs: a path
 * or a name is the user's.
 */

/** The longest path a request may name, in characters. */
export const MAX_PATH_LENGTH = 4096;

/** What an entry is; `unreadable` when the host did not say, or no request could name it. */
export type TreeKind = "file" | "directory" | "link" | "other" | "unreadable";

/** Why an entry is `unreadable`: what the content route answers for it. */
export type TreeCode = FileErrorCode | "VALIDATION_ERROR";

/** One entry of one folder, as a backend read it. */
export interface TreeItem {
	readonly name: string;
	readonly kind: TreeKind;
	/** As a listing gives them. */
	readonly size: number | null;
	readonly mtime: string | null;
	/** Only with `unreadable`. */
	readonly code?: TreeCode;
}

/** One entry of the whole tree, as the wire carries it. */
export interface TreeEntry {
	/** Its path under the folder asked for, with `/` between names, each as the host spells it. */
	readonly rel_path: string;
	readonly kind: TreeKind;
	readonly size: number | null;
	readonly mtime: string | null;
	readonly code?: TreeCode;
}

/** What bounds the reading of one folder. */
export interface FolderBounds {
	/** Aborted once nobody waits for the tree. */
	readonly signal: AbortSignal;
	/** How many entries the whole tree may hold: a folder of more is not looked at. */
	readonly most: number;
}

export function tooManyItems(): FileAccessError {
	return new FileAccessError("TOO_MANY_ITEMS", "The folder holds more than one download can take");
}

/** One way to a host's folders. */
export interface TreeBackend {
	/**
	 * What the folder `dir` holds, hidden entries included. `gone` when the
	 * backend knows it is no longer there; `LINK_NOT_FOLLOWED` for a link it can
	 * tell, and any other failure by its code: `NOT_FOUND` from a backend that
	 * cannot tell a folder that went from one it may not see.
	 */
	treeFolder(dir: string, bounds: FolderBounds): Promise<readonly TreeItem[] | "gone">;
}

/** A host's folders for one walk. */
export interface TreeReader extends TreeBackend {
	/**
	 * Whether the host still answers, asked after a failure that does not say. Fails
	 * once `signal` is aborted, after which nothing more is asked; a question
	 * already asked is let run to its end.
	 */
	answers(signal: AbortSignal): Promise<boolean>;
	/** Let go of what the walk held open. */
	close(): void;
}

/** What one answer may hold. */
export interface TreeLimits {
	readonly files: number;
	readonly entries: number;
	/** The answer's size, in bytes. */
	readonly bytes: number;
}

export const TREE_LIMITS: TreeLimits = {
	files: 100_000,
	entries: 200_000,
	bytes: 64 * 1024 * 1024,
};

/** How many folders are read at once. */
const FOLDERS_AT_ONCE = 8;

/** What stands for bytes that are no text: no request can name them. */
export const REPLACEMENT_CHARACTER = "\uFFFD";

/** A listing's entry as the tree has it. */
export function treeItemOf(entry: FileEntry): TreeItem {
	const { name, kind, size, mtime } = entry;
	return { name, kind: kind === "symlink" ? "link" : kind, size, mtime };
}

export function unreadable(name: string, code: TreeCode): TreeItem {
	return { name, kind: "unreadable", size: null, mtime: null, code };
}

/** Why the content route would refuse `path`, the `name` of a folder; null when it would not. */
function refusalOf(path: string, name: string, style: PathStyle): TreeCode | null {
	if (path.length > MAX_PATH_LENGTH) return "VALIDATION_ERROR";
	if (name.includes(REPLACEMENT_CHARACTER) || name.includes("/")) return "UNSUPPORTED_PATH";
	const normalised = normaliseHostPath(path, style);
	return normalised.ok && normalised.path === path ? null : "UNSUPPORTED_PATH";
}

/** The answer as it grows, refused once it is past a limit. */
class Answer {
	readonly entries: TreeEntry[] = [];
	private files = 0;
	private count = 0;
	private bytes: number;

	constructor(
		path: string,
		private readonly limits: TreeLimits,
	) {
		this.bytes = Buffer.byteLength(JSON.stringify({ path, entries: [] }));
	}

	/** Count `entry`, which is in the answer or will be. */
	expect(entry: TreeEntry): void {
		this.count++;
		if (entry.kind === "file") this.files++;
		this.bytes += Buffer.byteLength(JSON.stringify(entry));
		if (
			this.count > this.limits.entries ||
			this.files > this.limits.files ||
			// With a comma between two entries.
			this.bytes + this.count - 1 > this.limits.bytes
		) {
			throw tooManyItems();
		}
	}

	/** Take back an entry counted before it was known what it is. */
	forget(entry: TreeEntry): void {
		this.count--;
		this.bytes -= Buffer.byteLength(JSON.stringify(entry));
	}
}

interface Folder {
	readonly path: string;
	/** Its entry; null for the folder asked for, which has none. */
	readonly entry: TreeEntry | null;
}

/**
 * Read the folder `root` and all it holds. Fails with the reader's own error
 * when that folder cannot be listed, with `HOST_NOT_CONNECTED` when the host is
 * lost on the way, with `TOO_MANY_ITEMS` past `limits`, and once `client` is
 * aborted, after which no other folder is read.
 */
export async function walkTree(
	reader: TreeReader,
	root: string,
	style: PathStyle,
	client: AbortSignal,
	limits: TreeLimits = TREE_LIMITS,
): Promise<{ path: string; entries: readonly TreeEntry[] }> {
	/** Aborted by the first failure, so that no other folder is read for nobody. */
	const ended = new AbortController();
	const signal = AbortSignal.any([client, ended.signal]);
	const answer = new Answer(root, limits);
	const bounds: FolderBounds = { signal, most: limits.entries };
	const waiting: Folder[] = [{ path: root, entry: null }];

	/** A folder that could not be read; throws what ends the whole walk. */
	const failed = async (folder: Folder, error: unknown): Promise<void> => {
		signal.throwIfAborted();
		const { entry } = folder;
		if (
			!(error instanceof FileAccessError) ||
			error.code === "HOST_NOT_CONNECTED" ||
			error.code === "TOO_MANY_ITEMS"
		) {
			throw error;
		}
		if (error.code === "FILE_ACCESS_FAILED" && !(await reader.answers(signal))) {
			throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost", {
				cause: error,
			});
		}
		if (entry === null) throw error;
		answer.forget(entry);
		const unread: TreeEntry = { ...entry, kind: "unreadable", code: error.code };
		answer.expect(unread);
		answer.entries.push(unread);
	};

	const visit = async (folder: Folder): Promise<void> => {
		let items: readonly TreeItem[] | "gone";
		try {
			items = await reader.treeFolder(folder.path, bounds);
		} catch (error) {
			await failed(folder, error);
			return;
		}
		signal.throwIfAborted();
		if (items === "gone") {
			if (folder.entry === null) {
				throw new FileAccessError(
					"NOT_FOUND",
					`The folder could not be listed: ${REASONS.NOT_FOUND}`,
				);
			}
			answer.forget(folder.entry);
			return;
		}
		// Only now, so that a folder is in the answer before what it holds.
		if (folder.entry !== null) answer.entries.push(folder.entry);
		const prefix = folder.entry === null ? "" : `${folder.entry.rel_path}/`;
		for (const item of items) {
			const path = joinHostPath(folder.path, item.name, style);
			const code = refusalOf(path, item.name, style) ?? item.code;
			const entry: TreeEntry = {
				rel_path: `${prefix}${item.name}`,
				kind: code === undefined ? item.kind : "unreadable",
				size: item.size,
				mtime: item.mtime,
				...(code !== undefined ? { code } : {}),
			};
			answer.expect(entry);
			if (entry.kind === "directory") waiting.push({ path, entry });
			else answer.entries.push(entry);
		}
	};

	let running = 0;
	/** Goes on with the loop below, once a folder ended. */
	let wake = (): void => {};
	/** The first failure: two folders may end before the loop below runs again. */
	let failure: { error: unknown } | null = null;
	for (let next = 0; ; ) {
		client.throwIfAborted();
		if (failure !== null) throw (failure as { error: unknown }).error;
		while (running < FOLDERS_AT_ONCE && next < waiting.length) {
			void visit(waiting[next++] as Folder)
				.catch((error: unknown) => {
					failure ??= { error };
					ended.abort();
				})
				.finally(() => {
					running--;
					wake();
				});
			running++;
		}
		if (running === 0) return { path: root, entries: answer.entries };
		await new Promise<void>((resolve) => {
			wake = resolve;
		});
	}
}
