/**
 * Dropping files to upload them (#837, part of #721): what a drop target decides before anything
 * moves, and what the overlay and the confirmation say. The pane wrapper (PaneLayout.vue), the
 * files panel's list and its folder rows ask `dropDecision`; the overlay and the confirmation
 * card read the words here. `utils/file-drop-guard.ts` stays the backstop everywhere else.
 */
import {
	type TransferDrop,
	type TransferStartItem,
	WINDOWS_MAX_PATH_LENGTH,
	windowsNameProblem,
} from "@lasterm/shared";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { transferErrorMessages as errors } from "../i18n/transfer-error-messages.js";
import { uploadPreflightMessages as copy } from "../i18n/upload-preflight-messages.js";
import { formatSize } from "./files-panel.js";
import type { WalkCounts, WalkedItem, WalkResult, WalkSkip } from "./upload-walk.js";

// ─── Take or refuse ──────────────────────────────────────────────────────────

/** Where files are dropped: a terminal pane, the panel's list (its folder), or a folder row. */
export type DropTarget = "terminal" | "panel" | "folder";

/** This window's part in the terminal: it writes, nobody does, or another window does. */
export type DropRole = "writer" | "free" | "reader";

export interface DropFacts {
	readonly target: DropTarget;
	/** The drag carries files (`Files` among its types). */
	readonly carriesFiles: boolean;
	/** The terminal the drop is for; null for a pane still spawning. */
	readonly channelId: string | null;
	readonly role: DropRole;
	/** `transfer_drop`, for a drop on the terminal itself; null while it is not read yet. */
	readonly transferDrop: TransferDrop | null;
	/** The terminal ended, was killed, or is gone. */
	readonly ended: boolean;
}

/** Why a drop is refused: the cursor says no, and the overlay says why. */
export type DropRefusal = "reader" | "off" | "ended" | "loading";

export type DropDecision =
	/** Not ours: a pane moved, a link. The guard refuses it if nothing takes it. */
	| { readonly kind: "ignore" }
	/** Taken: `preventDefault` on `dragover` and `drop`, `dropEffect = "copy"`. */
	| { readonly kind: "take" }
	/** Refused here, the cursor saying so (`dropEffect = "none"`), the overlay saying why. */
	| { readonly kind: "refuse"; readonly reason: DropRefusal };

/**
 * Whether a target takes a drag. Only files, only for a terminal: a reader is refused ("Request write" is offered), an ended terminal too, and a drop
 * on the terminal itself when `transfer_drop` is off; the panel's list and folder rows are an
 * explicit gesture, which that setting does not govern.
 */
export function dropDecision(facts: DropFacts): DropDecision {
	if (!facts.carriesFiles || facts.channelId === null) return { kind: "ignore" };
	if (facts.ended) return { kind: "refuse", reason: "ended" };
	if (facts.role === "reader") return { kind: "refuse", reason: "reader" };
	if (facts.target === "terminal" && facts.transferDrop === "off") {
		return { kind: "refuse", reason: "off" };
	}
	if (facts.target === "terminal" && facts.transferDrop === null) {
		return { kind: "refuse", reason: "loading" };
	}
	return { kind: "take" };
}

/** The role from the write lock: this window holds it, nobody does, or another window does. */
export function dropRole(holder: string | null | undefined, clientId: string | null): DropRole {
	if (holder === null || holder === undefined) return "free";
	return clientId !== null && holder === clientId ? "writer" : "reader";
}

/** Whether a drag carries files: `Files` among its types. */
export function carriesFiles(types: readonly string[] | DOMStringList | undefined | null): boolean {
	if (types === undefined || types === null) return false;
	return Array.from(types as ArrayLike<string>).includes("Files");
}

/** What a refused drop's overlay says. */
export function refusalText(reason: DropRefusal, hostLabel: string, locale = "en-US"): string {
	return message(locale, copy[reason], { host: hostLabel });
}

// ─── The overlay, before any byte moves ──────────────────────────────────────

export interface OverlayFacts {
	/** Items the drag carries, when the browser says (a drag in progress often does not). */
	readonly count: number | null;
	readonly hostLabel: string;
	/** The destination, or null until it is known. */
	readonly dir: string | null;
	/** Where it comes from: the terminal's directory, the folder the panel shows, a folder row. */
	readonly origin: "terminal" | "start" | "panel" | "folder";
}

/**
 * "Drop 3 items to upload to raspberrypi › /home/pi — this terminal's directory": the host first,
 * then the folder, then what that folder is.
 */
export function overlayText(facts: OverlayFacts, display = english): string {
	const target = facts.dir === null ? facts.hostLabel : `${facts.hostLabel} › ${facts.dir}`;
	const label =
		facts.count === null || facts.count === 0
			? message(display.locale, copy.drop, { target })
			: message(
					display.locale,
					isSingular(display.locale, facts.count) ? copy.dropItemOne : copy.dropItemOther,
					{
						target,
						items: plural(facts.count, copy.itemOne, copy.itemOther, display),
					},
				);
	if (facts.dir === null) return label;
	const suffix = {
		terminal: copy.suffixTerminal,
		start: copy.suffixStart,
		folder: copy.suffixFolder,
		panel: copy.suffixPanel,
	};
	return label + message(display.locale, suffix[facts.origin]);
}

// ─── The confirmation's words ────────────────────────────────────────────────

interface DisplayFormat {
	locale: string;
	formatLocale: string;
}

const english: DisplayFormat = { locale: "en-US", formatLocale: "en-US" };

function plural(
	count: number,
	one: LocalizedMessage,
	many: LocalizedMessage,
	display: DisplayFormat,
): string {
	return message(display.locale, isSingular(display.locale, count) ? one : many, {
		count: formatCount(display.formatLocale, count),
	});
}

/**
 * What will be sent: "photos/: 120 files (4 hidden), 4 folders (1 empty), 412 MB; 1 link
 * skipped". One root names itself; several are counted ("3 items: …").
 */
export function walkSummary(
	rootNames: readonly { name: string; kind: "file" | "directory" }[],
	counts: Readonly<WalkCounts>,
	skipped: readonly WalkSkip[],
	display = english,
): string {
	const head =
		rootNames.length === 1 && rootNames[0] !== undefined
			? `${rootNames[0].name}${rootNames[0].kind === "directory" ? "/" : ""}`
			: plural(rootNames.length, copy.itemOne, copy.itemOther, display);
	const files = `${plural(counts.files, copy.fileOne, copy.fileOther, display)}${counts.hidden > 0 ? ` (${plural(counts.hidden, copy.hiddenOne, copy.hiddenOther, display)})` : ""}`;
	const folders =
		counts.folders > 0
			? `, ${plural(counts.folders, copy.folderOne, copy.folderOther, display)}${counts.emptyFolders > 0 ? ` (${plural(counts.emptyFolders, copy.emptyOne, copy.emptyOther, display)})` : ""}`
			: "";
	const links = skipped.filter((skip) => skip.reason === "link").length;
	const deep = skipped.filter((skip) => skip.reason === "too-deep").length;
	const unreadable = skipped.filter((skip) => skip.reason === "unreadable").length;
	const left = [
		...(links > 0 ? [plural(links, copy.linkSkippedOne, copy.linkSkippedOther, display)] : []),
		...(deep > 0 ? [plural(deep, copy.depthOne, copy.depthOther, display)] : []),
		...(unreadable > 0
			? [plural(unreadable, copy.unreadableOne, copy.unreadableOther, display)]
			: []),
	];
	return message(display.locale, copy.summary, {
		name: head,
		contents: `${files}${folders}, ${formatSize(counts.bytes, display.formatLocale)}${left.length > 0 ? `; ${left.join(", ")}` : ""}`,
	});
}

/** "Counting… 12,300 files, 4.1 GB" while the walk goes. */
export function countingText(counts: Readonly<WalkCounts>, display = english): string {
	return message(display.locale, copy.counting, {
		files: plural(counts.files, copy.fileOne, copy.fileOther, display),
		size: formatSize(counts.bytes, display.formatLocale),
	});
}

/** Why a large drop is warned about, or refused. */
export function limitText(
	limits: { refuse: boolean; warn: boolean },
	counts: WalkCounts,
	display = english,
): string | null {
	if (limits.refuse) {
		return message(display.locale, copy.refused);
	}
	if (limits.warn) {
		return message(display.locale, copy.large, {
			files: plural(counts.files, copy.fileOne, copy.fileOther, display),
			size: formatSize(counts.bytes, display.formatLocale),
		});
	}
	return null;
}

// ─── Names a Windows host cannot hold ────────────────────────────────────────

export interface NameProblem {
	readonly relPath: string;
	readonly reason: string;
}

/**
 * Every path of the tree a Windows host would refuse, before any byte moves, as the hub checks
 * it (PROTOCOL.md § 4.19): a name it cannot hold, two names that differ only by case, a full
 * path over 259 characters at the destination. A folder refused takes everything in it along.
 */
export function windowsNameProblems(
	dir: string,
	items: readonly WalkedItem[],
	display = english,
): NameProblem[] {
	const problems: NameProblem[] = [];
	const seen = new Map<string, string>();
	const base = dir.endsWith("\\") ? dir : `${dir}\\`;
	for (const item of items) {
		const segments = item.relPath.split("/");
		const name = segments.at(-1) ?? "";
		const reason = windowsNameProblem(name);
		if (reason !== null) {
			problems.push({
				relPath: item.relPath,
				get reason() {
					return display.locale === "en-US"
						? reason
						: message(display.locale, errors.remoteError, {
								summary: message(display.locale, errors.windowsName),
								detail: reason,
							});
				},
			});
			continue;
		}
		const lower = item.relPath.toLowerCase();
		const other = seen.get(lower);
		if (other !== undefined && other !== item.relPath) {
			problems.push({
				relPath: item.relPath,
				get reason() {
					return message(display.locale, errors.windowsCaseClash, { other });
				},
			});
			continue;
		}
		seen.set(lower, item.relPath);
		const full = `${base}${item.relPath.replaceAll("/", "\\")}`;
		if (full.length > WINDOWS_MAX_PATH_LENGTH) {
			problems.push({
				relPath: item.relPath,
				get reason() {
					return message(display.locale, errors.windowsPathTooLong, {
						length: full.length,
						limit: WINDOWS_MAX_PATH_LENGTH,
					});
				},
			});
		}
	}
	return problems;
}

/** The tree without the paths given, nor anything under them: "Skip those". */
export function withoutPaths(items: readonly WalkedItem[], paths: readonly string[]): WalkedItem[] {
	const gone = new Set(paths);
	return items.filter((item) => {
		if (gone.has(item.relPath)) return false;
		const segments = item.relPath.split("/");
		for (let i = 1; i < segments.length; i++) {
			if (gone.has(segments.slice(0, i).join("/"))) return false;
		}
		return true;
	});
}

/** The items as TRANSFER_START names them, in the walk's order (folders before what they hold). */
export function startItems(items: readonly WalkedItem[]): TransferStartItem[] {
	return items.map((item) =>
		item.kind === "dir"
			? { relPath: item.relPath, kind: "dir" }
			: {
					relPath: item.relPath,
					kind: "file",
					size: item.size ?? 0,
					...(item.mtime !== undefined ? { mtime: item.mtime } : {}),
				},
	);
}

/** A whole walk's counts again, once names were skipped. */
export function countItems(items: readonly WalkedItem[]): WalkCounts {
	const counts: WalkCounts = { files: 0, folders: 0, emptyFolders: 0, hidden: 0, bytes: 0 };
	const parents = new Set<string>();
	for (const item of items) {
		const slash = item.relPath.lastIndexOf("/");
		if (slash !== -1) parents.add(item.relPath.slice(0, slash));
	}
	for (const item of items) {
		const name = item.relPath.slice(item.relPath.lastIndexOf("/") + 1);
		if (name.startsWith(".")) counts.hidden++;
		if (item.kind === "file") {
			counts.files++;
			counts.bytes += item.size ?? 0;
		} else {
			counts.folders++;
			if (!parents.has(item.relPath)) counts.emptyFolders++;
		}
	}
	return counts;
}

export type { WalkResult };
