/**
 * What a download of several entries holds (#840): the selection and the folders read behind it
 * become one ordered list of items, each with the path it is read from and the one it is written
 * under, with what is left out, the names Windows cannot hold, and the limits. Decided here
 * without a page; the download card shows it.
 */
import { downloadRename, TRANSFER_MAX_FILES, withSuffix } from "@lasterm/shared";
import { type FileEntryView, joinPath, type PathStyle } from "./files-panel.js";
import type { FilesAnswer, FolderTree } from "./host-files.js";
import { isHiddenName, WARN_BYTES, WARN_FILES } from "./upload-walk.js";

/** The most entries of any kind one download reads, the selected ones, links and unreadable ones included. */
export const DOWNLOAD_MAX_ENTRIES = 200_000;

/** The longest path the hub takes, on the host and in an archive. */
export const ARCHIVE_PATH_LENGTH = 4096;

/** The longest full path every Windows program can open. */
const WINDOWS_COMMON_PATH_LENGTH = 259;

/** A selected entry, with what its folder holds when it is one. */
export interface Reading {
	readonly entry: FileEntryView;
	/** For a folder only. */
	readonly tree?: FilesAnswer<FolderTree>;
}

/** One file or folder to write; a folder comes before what it holds. */
export interface PlanItem {
	/** Its absolute path on the host. */
	readonly source: string;
	/** Where it goes under the destination, `/`-separated. */
	readonly path: string;
	readonly kind: "file" | "folder";
	/** Bytes; null when the host did not say, and for a folder. */
	readonly size: number | null;
}

/** An entry left out because it could not be read, and the hub's code for why. */
export interface Unreadable {
	readonly path: string;
	readonly code: string;
}

/** An entry that is not downloaded, by its path on the host, and why. */
export interface LeftOut {
	readonly source: string;
	readonly reason: string;
}

/** A name the downloading machine cannot hold, and the one it gets instead. */
export interface Renaming {
	readonly path: string;
	readonly name: string;
}

export interface PlanCounts {
	readonly files: number;
	readonly folders: number;
	readonly bytes: number;
	/** Files and folders whose own name starts with a dot. */
	readonly hidden: number;
}

export interface DownloadPlan {
	readonly items: readonly PlanItem[];
	readonly links: readonly string[];
	readonly unreadable: readonly Unreadable[];
	/** Neither file nor folder nor link: a socket, a device. */
	readonly others: readonly string[];
	/** Whatever was answered about them. */
	readonly renamed: readonly Renaming[];
	/** For an archive, which lists it: all that is left out, a line for each. */
	readonly leftOut: readonly LeftOut[];
	/** More than one download takes: refused. */
	readonly tooMany: boolean;
}

export interface PlanOptions {
	/** The folder the selection is in, on the host. */
	readonly dir: string;
	readonly style: PathStyle;
	/** The downloading machine runs Windows. */
	readonly windows: boolean;
	/** Into one archive, which may be opened on another system than the downloading one. */
	readonly archive: boolean;
	/** Names it cannot hold: written under another name, or left out with all they hold. */
	readonly names: "rename" | "skip";
}

/** The codes that say a folder of the selection is not there to read, the host still answering. */
const FOLDER_CODES: ReadonlySet<string> = new Set([
	"NOT_FOUND",
	"PERMISSION_DENIED",
	"NOT_A_DIRECTORY",
	"UNSUPPORTED_PATH",
	"FILE_ACCESS_FAILED",
	// The hub refuses this one path, too long for it.
	"VALIDATION_ERROR",
]);

const UNREAD_REASONS: ReadonlyMap<string, string> = new Map([
	["NOT_FOUND", "it does not exist"],
	["PERMISSION_DENIED", "permission denied"],
	["UNSUPPORTED_PATH", "its path cannot be asked for"],
	["VALIDATION_ERROR", "its path is too long"],
]);

/** What a refused reading of a selected folder means for the download as a whole. */
export function readingFailure(code: string): "unreadable" | "link" | "too-many" | "stopped" {
	if (code === "LINK_NOT_FOLLOWED") return "link";
	if (code === "TOO_MANY_ITEMS") return "too-many";
	return FOLDER_CODES.has(code) ? "unreadable" : "stopped";
}

/** Two names one Windows folder takes for the same give one key. */
function windowsKey(name: string): string {
	if (/^[\x20-\x7e]*$/.test(name)) return name.toUpperCase();
	return [...name]
		.map((character) => {
			const upper = character.toUpperCase();
			return upper.length === character.length ? upper : character;
		})
		.join("");
}

/** `name` as an archive can hold it: no `\`, control character or half character, no drive at its top. */
function archiveRename(name: string, top: boolean): string {
	const plain = name.replace(/[\\\p{Cc}\p{Cs}]/gu, "_");
	return top && /^[a-z]:$/i.test(plain) ? `${plain[0]}_` : plain;
}

/** `name` as an archive holds it, and Windows too when it is downloaded there; `top`: in no folder. */
export function heldName(name: string, on: { windows: boolean; top: boolean }): string {
	const plain = archiveRename(name, on.top);
	return on.windows ? downloadRename(plain) : plain;
}

/**
 * The name each of a folder's entries gets. Names that can be held as they are keep them, the
 * first of two with one key; every other gets one that no entry of the folder has.
 */
function givenNames(
	names: readonly string[],
	rename: (name: string) => string,
	keyOf: (name: string) => string,
): Map<string, string> {
	const given = new Map<string, string>();
	const taken = new Set<string>();
	for (const name of names) {
		const key = keyOf(name);
		if (rename(name) !== name || taken.has(key)) continue;
		taken.add(key);
		given.set(name, name);
	}
	/** The number tried next for a name: thousands may want the same one. */
	const numbers = new Map<string, number>();
	for (const name of names) {
		if (given.has(name)) continue;
		const wanted = rename(name);
		let free = wanted;
		let n = numbers.get(wanted) ?? 2;
		for (; taken.has(keyOf(free)); n++) free = withSuffix(wanted, ` (${n})`);
		numbers.set(wanted, n);
		taken.add(keyOf(free));
		given.set(name, free);
	}
	return given;
}

interface Found {
	readonly path: string;
	readonly parent: string;
	readonly name: string;
	readonly kind: "file" | "folder";
	readonly size: number | null;
}

/** What was read so far, against what one download takes: each entry is counted once. */
export function readingTotal() {
	let files = 0;
	let entries = 0;
	let refused = false;
	return {
		add({ entry, tree }: Reading): void {
			entries++;
			if (entry.kind === "file") files++;
			if (tree === undefined) return;
			if (!tree.ok) {
				refused ||= readingFailure(tree.code) === "too-many";
				return;
			}
			entries += tree.value.entries.length;
			for (const item of tree.value.entries) if (item.kind === "file") files++;
		},
		isTooMany: () => refused || files > TRANSFER_MAX_FILES || entries > DOWNLOAD_MAX_ENTRIES,
	};
}

export function buildPlan(readings: readonly Reading[], options: PlanOptions): DownloadPlan {
	const found: Found[] = [];
	const links: string[] = [];
	const others: string[] = [];
	const unreadable: Unreadable[] = [];
	const add = (path: string, kind: "file" | "folder", size: number | null) => {
		const slash = path.lastIndexOf("/");
		found.push({
			path,
			parent: path.slice(0, Math.max(0, slash)),
			name: path.slice(slash + 1),
			kind,
			size,
		});
	};
	for (const { entry, tree } of readings) {
		if (entry.kind === "symlink") links.push(entry.name);
		else if (entry.kind === "other") others.push(entry.name);
		else if (entry.kind === "file") add(entry.name, "file", entry.size);
		else if (tree?.ok === true) {
			add(entry.name, "folder", null);
			for (const item of tree.value.entries) {
				const path = `${entry.name}/${item.relPath}`;
				if (item.kind === "file") add(path, "file", item.size);
				else if (item.kind === "directory") add(path, "folder", null);
				else if (item.kind === "link") links.push(path);
				else if (item.kind === "other") others.push(path);
				else unreadable.push({ path, code: item.code ?? "FILE_ACCESS_FAILED" });
			}
		} else if (tree !== undefined) {
			if (readingFailure(tree.code) === "link") links.push(entry.name);
			else unreadable.push({ path: entry.name, code: tree.code });
		}
	}

	const siblings = new Map<string, string[]>();
	if (options.windows || options.archive) {
		for (const { parent, name } of found) {
			const names = siblings.get(parent);
			if (names === undefined) siblings.set(parent, [name]);
			else names.push(name);
		}
	}
	const { windows, archive } = options;
	const given = new Map(
		[...siblings].map(([parent, names]) => [
			parent,
			givenNames(
				names,
				archive ? (name) => heldName(name, { windows, top: parent === "" }) : downloadRename,
				windows ? windowsKey : (name) => name,
			),
		]),
	);
	const sourceOf = (path: string) =>
		joinPath(
			options.dir,
			options.style === "windows" ? path.replaceAll("/", "\\") : path,
			options.style,
		);

	const items: PlanItem[] = [];
	const renamed: Renaming[] = [];
	// In the words the hub adds to the same list for what it could not read.
	const leftOut: LeftOut[] = [];
	const leave = (path: string, reason: string) => {
		if (archive) leftOut.push({ source: sourceOf(path), reason });
	};
	for (const path of links) leave(path, "it is a link, and links are not followed");
	for (const { path, code } of unreadable) {
		leave(path, UNREAD_REASONS.get(code) ?? "it could not be read");
	}
	for (const path of others) leave(path, "it is neither a file nor a folder");
	/** Where each folder goes; null for one left out. */
	const folders = new Map<string, string | null>([["", ""]]);
	for (const { path, parent, name, kind, size } of found) {
		const to = given.get(parent)?.get(name) ?? name;
		if (to !== name) renamed.push({ path, name: to });
		const under = folders.get(parent) ?? null;
		const skipped = under !== null && to !== name && options.names === "skip";
		const source = sourceOf(path);
		let written = under === null || skipped ? null : under === "" ? to : `${under}/${to}`;
		if (under === null) leave(path, "its folder was left out");
		else if (skipped) leave(path, "its name cannot be kept");
		else if (archive && Math.max(source.length, written?.length ?? 0) > ARCHIVE_PATH_LENGTH) {
			// The hub would refuse the whole plan for it.
			written = null;
			unreadable.push({ path, code: "UNSUPPORTED_PATH" });
			leave(path, "its path is too long");
		}
		if (kind === "folder") folders.set(path, written);
		if (written === null) continue;
		items.push({ source, path: written, kind, size });
	}
	const total = readingTotal();
	for (const reading of readings) total.add(reading);
	return { items, links, unreadable, others, renamed, leftOut, tooMany: total.isTooMany() };
}

/** What the card says of the items to write. */
export function countItems(items: readonly PlanItem[]): PlanCounts {
	const counts = { files: 0, folders: 0, bytes: 0, hidden: 0 };
	for (const { path, kind, size } of items) {
		if (isHiddenName(path.slice(path.lastIndexOf("/") + 1))) counts.hidden++;
		if (kind === "folder") counts.folders++;
		else {
			counts.files++;
			counts.bytes += size ?? 0;
		}
	}
	return counts;
}

/** Large enough for a warning. */
export function isLarge(counts: PlanCounts): boolean {
	return counts.files > WARN_FILES || counts.bytes > WARN_BYTES;
}

// ─── The destination ─────────────────────────────────────────────────────────

/** A name the destination already has: by a file where a file goes, or by the other kind. */
export interface TakenName {
	/** The item's place in the plan. */
	readonly index: number;
	readonly by: "file" | "other-kind";
}

export type ExistingAnswer = "replace" | "keep-both" | "skip" | "ask";

/**
 * What a download writes once the answer about existing names is given: without what Skip leaves
 * out, and under the name Keep both gives most often, the shell finding the free one.
 */
export function writtenItems(
	items: readonly PlanItem[],
	taken: readonly TakenName[],
	answer: ExistingAnswer | null,
): readonly PlanItem[] {
	if (taken.length === 0 || (answer !== "skip" && answer !== "keep-both")) return items;
	const asked = new Set(taken.map((name) => name.index));
	/** Where each folder the answer changes goes; null for one left out. */
	const folders = new Map<string, string | null>();
	return items.flatMap((item, index) => {
		const slash = item.path.lastIndexOf("/");
		const parent = item.path.slice(0, Math.max(0, slash));
		const under = folders.get(parent);
		if (under === undefined && !asked.has(index)) return [item];
		let path: string | null = null;
		if (under !== null && !(asked.has(index) && answer === "skip")) {
			const name = item.path.slice(slash + 1);
			const free = asked.has(index) ? withSuffix(name, " (2)") : name;
			const into = under ?? parent;
			path = into === "" ? free : `${into}/${free}`;
		}
		if (item.kind === "folder") folders.set(item.path, path);
		return path === null ? [] : [{ ...item, path }];
	});
}

/** Whether something is written under a full path that some Windows programs cannot open. */
export function hasLongPath(items: readonly PlanItem[], destination: string): boolean {
	// A drive's root ends with its separator; an archive has no destination.
	const before = destination === "" ? 0 : destination.replace(/[\\/]$/, "").length + 1;
	return items.some((item) => before + item.path.length > WINDOWS_COMMON_PATH_LENGTH);
}
