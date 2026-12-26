/**
 * The Transfers part of the files panel (#836), its rows (#837, part of #721): the window's
 * uploads, grouped by host › terminal, each upload one row that expands into its tree, its
 * conflicts asked in its group, and what the pane chips, the toasts and the desktop shell say of
 * them. Decided here without a page; `TransfersPart.vue` and the transfers store read it.
 */
import {
	type ProfileWriteLayers,
	type ProfileWritePlan,
	planProfileWrite,
	TRANSFER_EXPIRY_MS,
	type TransferConflictAction,
	type TransferExisting,
	type TransferFolderConflicts,
	type TransferItemState,
	type TransferNotResumedReason,
	type TransferOutcome,
} from "@lasterm/shared";
import { toRaw } from "vue";
import { downloadListMessages } from "../i18n/download-list-messages.js";
import { interruptedUploadMessages as interruptedCopy } from "../i18n/interrupted-upload-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { transferItemError } from "../i18n/transfer-error-messages.js";
import { transferListMessages as listCopy } from "../i18n/transfer-list-messages.js";
import { transferChipMessages, transferMessages } from "../i18n/transfer-messages.js";
import { uploadPreflightMessages } from "../i18n/upload-preflight-messages.js";
import type { DownloadRow } from "./downloads-view.js";
import { formatSize, type PathStyle } from "./files-panel.js";

interface DisplayFormat {
	locale: string;
	formatLocale: string;
}

const english: DisplayFormat = { locale: "en-US", formatLocale: "en-US" };

function counted(key: LocalizedMessage, value: number, display: DisplayFormat): string {
	return message(display.locale, key, { count: formatCount(display.formatLocale, value) });
}

// ─── An upload, as the window holds it ───────────────────────────────────────

/** One file or folder of an upload. */
export interface UploadItemView {
	readonly itemId: number;
	/** Its path under the destination, `/`-separated. */
	readonly relPath: string;
	readonly kind: "file" | "dir";
	/** Bytes; 0 for a folder. */
	readonly size: number;
	readonly state: TransferItemState;
	/** Bytes the host acknowledged. */
	readonly acked: number;
	readonly outcome?: TransferOutcome | undefined;
	readonly finalName?: string | undefined;
	readonly reason?: string | undefined;
	readonly code?: string | undefined;
	/** What has its name at the destination, for one in `conflict`. */
	readonly existing?: TransferExisting | null | undefined;
	/** A folder where a file goes, or the reverse: only Keep both or Skip. */
	readonly typeClash?: boolean | undefined;
	/** The number a download's question has: an answer is for that one, not for a later one (#840). */
	readonly question?: number | undefined;
	/** The last modification of the file sent, for the conflict card and for a resume. */
	readonly mtime?: number | undefined;
}

/** An upload, bound to the host and folder it started for, whatever the panel shows since. */
export interface UploadView {
	readonly id: string;
	readonly hostId: string;
	readonly channelId: string;
	/** The destination, as the hub normalised it. */
	readonly dir: string;
	/** "photos/", "notes.md", or "3 items". */
	readonly label: string;
	readonly items: readonly UploadItemView[];
	/** This window sends its bytes. */
	readonly sender: boolean;
	/** Some of it cannot be read again after a restart: its row says so. */
	readonly notResumable: boolean;
	/** The order uploads started in, in this window. */
	readonly seq: number;
	/** "7 of 120" per folder, as TRANSFER_ACCEPTED said it. */
	readonly folderConflicts: readonly TransferFolderConflicts[];
	/** Bytes a second, over the last few seconds; 0 when nothing moves. */
	readonly rate: number;
	/** Its files by state, as the hub last counted them. */
	readonly totals: UploadCounts;
	/** The upload as a whole, as the hub last said it (#860); running when it did not. */
	readonly state?: "running" | "interrupted" | "done";
	/** Why the last resume did not reach its host. */
	readonly reason?: TransferNotResumedReason | undefined;
	/** Its last resume was refused: another window had write access to its terminal. */
	readonly accessRefused?: boolean;
	/** The device that started it is this window's: only then can it be resumed here (#837). */
	readonly fromThisDevice?: boolean;
	/** Otherwise, that device's name as the hub lists it. */
	readonly deviceLabel?: string | undefined;
	/** ISO 8601, when it last changed: an interrupted one is discarded 7 days after. */
	readonly updatedAt?: string | null;
	/** Its handles, for a resume after a restart: being read, kept, or none. */
	readonly kept?: "reading" | "kept" | "none";
	/** Where a resume, or a discard, of it is. */
	readonly resume?: ResumeState | null;
	/** What its last resume left out, the files gone or unreadable on this device. */
	readonly leftOut?: LeftOut | null;
}

/** The files a resume left out: gone from this device, or unreadable on it. */
export interface LeftOut {
	readonly gone: number;
	readonly unreadable: number;
}

/** A file a resume found changed since it was sent, and what its user answered. */
export interface ChangedFileView {
	readonly itemId: number;
	readonly relPath: string;
	readonly was: { readonly size: number; readonly lastModified: number };
	readonly now: { readonly size: number; readonly lastModified: number };
	readonly answer: "restart" | "skip" | null;
}

/** Where a resume, or a discard, of an interrupted upload is (#837). */
export type ResumeState =
	/** Its files' read access is asked: the browser may ask its own question. */
	| { readonly phase: "asking" }
	/** Each file is read again, and compared with what was sent. */
	| { readonly phase: "checking" }
	/** Files changed since they were sent: each waits for "send again" or "skip". */
	| {
			readonly phase: "changed";
			readonly files: readonly ChangedFileView[];
			readonly gone: number;
			readonly unreadable: number;
	  }
	/** Asked of the hub, which may ask for the host's passphrase first. */
	| { readonly phase: "resuming"; readonly gone: number; readonly unreadable: number }
	/** The files cannot be read again here: a drop of them finishes the upload. */
	| {
			readonly phase: "redrop";
			readonly why: "denied" | "timeout" | "unsupported" | "unknown";
	  }
	| { readonly phase: "discarding" };

/** A row of Transfers: an upload of this window, or a download of this computer (#840). */
export type TransferRow = UploadView | DownloadRow;

export function isDownload(row: TransferRow): row is DownloadRow {
	return "download" in row;
}

/** What a row's groups and counts say of it. */
interface Standing {
	readonly moving: boolean;
	readonly paused: boolean;
	readonly interrupted: boolean;
	readonly failed: boolean;
	readonly deciding: boolean;
}

function standing(row: TransferRow): Standing {
	const { states } = row.totals;
	const status = isDownload(row) ? row.download.status : null;
	return {
		moving:
			status === null
				? isActive(row.totals)
				: status === "running" || status === "waiting" || status === "pausing",
		paused: status === "paused",
		interrupted: (isDownload(row) ? status : row.state) === "interrupted",
		failed: count(states, "failed") > 0,
		deciding: count(states, "conflict") > 0,
	};
}

/** Files by state, and bytes, of an upload or of a folder in it. */
export interface UploadCounts {
	readonly files: number;
	readonly bytes: number;
	readonly acked: number;
	readonly states: Readonly<Partial<Record<TransferItemState, number>>>;
}

function count(
	states: Partial<Record<TransferItemState, number>>,
	state: TransferItemState,
): number {
	return states[state] ?? 0;
}

/** Files only, as the hub counts them ("118 of 120 placed, 2 failed"). */
export function countItems(items: readonly UploadItemView[]): UploadCounts {
	const states: Partial<Record<TransferItemState, number>> = {};
	let files = 0;
	let bytes = 0;
	let acked = 0;
	for (const item of items) {
		if (item.kind !== "file") continue;
		files++;
		bytes += item.size;
		acked += item.state === "placed" ? item.size : Math.min(item.acked, item.size);
		states[item.state] = (states[item.state] ?? 0) + 1;
	}
	return { files, bytes, acked, states };
}

/** Whether anything of it is still to move: queued, sending, verifying. */
export function isActive(counts: UploadCounts): boolean {
	return (
		count(counts.states, "queued") +
			count(counts.states, "sending") +
			count(counts.states, "verifying") >
		0
	);
}

/** Whether it waits on the user: a conflict to answer, a failure to retry. */
export function needsAttention(counts: UploadCounts): boolean {
	return count(counts.states, "conflict") + count(counts.states, "failed") > 0;
}

/**
 * Whether nothing is left of it to do: nothing moving, failing, waiting for an answer, or
 * interrupted. Only such an upload is dismissed, or cleared as finished: an interrupted one is
 * resumed or discarded (#837).
 */
export function isOver(upload: Pick<UploadView, "totals" | "state">): boolean {
	return (
		upload.state !== "interrupted" &&
		!isActive(upload.totals) &&
		!needsAttention(upload.totals) &&
		count(upload.totals.states, "interrupted") === 0
	);
}

/** A whole percentage of the bytes the host holds. */
export function percentOf(counts: Pick<UploadCounts, "bytes" | "acked">): number {
	if (counts.bytes <= 0) return 0;
	return Math.floor((100 * Math.min(counts.acked, counts.bytes)) / counts.bytes);
}

/**
 * An upload's state in words: "117 of 120 placed, 1 failed, 1 sending, 1 waiting"; after a
 * cancel, "64 of 120 placed, 56 cancelled".
 */
export function stateText(counts: UploadCounts, display = english): string {
	const s = counts.states;
	const parts = [placedText(counts, display)];
	const named = [
		"failed",
		"conflict",
		"sending",
		"verifying",
		"queued",
		"interrupted",
		"skipped",
		"cancelled",
	] as const;
	for (const state of named) {
		const n = count(s, state);
		if (n > 0)
			parts.push(
				message(display.locale, transferMessages[state], {
					count: formatCount(display.formatLocale, n),
				}),
			);
	}
	return parts.join(", ");
}

/** "412 MB of 1.2 GB · 4.1 MB/s" while it moves. */
export function bytesText(counts: UploadCounts, rate: number, display = english): string {
	const bytes = message(display.locale, transferMessages.ratio, {
		placed: formatSize(counts.acked, display.formatLocale),
		total: formatSize(counts.bytes, display.formatLocale),
	});
	return rate > 0 && isActive(counts)
		? `${bytes} · ${formatSize(Math.round(rate), display.formatLocale)}/s`
		: bytes;
}

// ─── What uploads place in a folder ──────────────────────────────────────────

/** `folder` as a path under `dir`, "" for `dir` itself, "photos/" below it; null elsewhere. */
function pathUnder(dir: string, folder: string, style: PathStyle): string | null {
	const windows = style === "windows";
	const separator = windows ? "\\" : "/";
	const open = (asked: string) => {
		const path = windows ? asked.replaceAll("/", separator) : asked;
		const whole = path.endsWith(separator) ? path : `${path}${separator}`;
		return windows ? whole.toLowerCase() : whole;
	};
	const [from, to] = [open(dir), open(folder)];
	return to.startsWith(from) ? to.slice(from.length).replaceAll(separator, "/") : null;
}

/** `relPath` where it is at the destination: each folder above it by the name it was placed under. */
function placedUnder(relPath: string, renamed: ReadonlyMap<string, string>): string {
	let path = "";
	let from = 0;
	for (let at = relPath.indexOf("/"); at !== -1; at = relPath.indexOf("/", from)) {
		path += `${renamed.get(relPath.slice(0, at)) ?? relPath.slice(from, at)}/`;
		from = at + 1;
	}
	return path + relPath.slice(from);
}

/**
 * What uploads have placed in `folder` of a host, and whether one of them still moves: a count
 * that rises says the folder's listing is out of date. What an upload placed deeper counts once it
 * no longer moves: it changes only the date of a folder listed.
 */
export function placedIn(
	uploads: readonly Pick<UploadView, "hostId" | "dir" | "items" | "totals">[],
	hostId: string,
	folder: string,
	style: PathStyle,
): { placed: number; moving: boolean } {
	let placed = 0;
	let moving = false;
	for (const upload of uploads) {
		if (upload.hostId !== hostId) continue;
		const under = pathUnder(upload.dir, folder, style);
		if (under === null) continue;
		// The hub says new totals with every change of state: up to 100,000 items need no watching.
		void upload.totals;
		let here = 0;
		let deeper = 0;
		let moves = false;
		const items = toRaw(upload.items);
		// Folders placed under another name ("Keep both"), by the path they were sent with.
		const renamed = new Map<string, string>();
		for (const { relPath, kind, finalName } of items) {
			if (kind === "dir" && finalName !== undefined) renamed.set(relPath, finalName);
		}
		for (const { relPath, state } of items) {
			if (state === "queued" || state === "sending" || state === "verifying") moves = true;
			if (state !== "placed") continue;
			let path = renamed.size === 0 ? relPath : placedUnder(relPath, renamed);
			if (under !== "" && style === "windows") path = path.toLowerCase();
			if (!path.startsWith(under)) continue;
			if (path.includes("/", under.length)) deeper++;
			else here++;
		}
		placed += moves ? here : here + deeper;
		moving ||= moves;
	}
	return { placed, moving };
}

// ─── The tree of an upload ───────────────────────────────────────────────────

export interface TreeNode {
	readonly item: UploadItemView;
	readonly name: string;
	readonly children: readonly TreeNode[];
	/** A folder's files, all the way down. */
	readonly counts: UploadCounts;
}

/**
 * Items as a tree, from its roots; conflicts and failures first at each level. A folder of a
 * download can itself fail or wait for an answer: it counts beside the files it holds. So does
 * one without files that was cancelled, or that failed in an upload, which nothing else would show.
 */
export function buildTree(
	items: readonly UploadItemView[],
	direction: "upload" | "download" = "upload",
): TreeNode[] {
	const byPath = new Map<string, { item: UploadItemView; children: string[] }>();
	const roots: string[] = [];
	for (const item of items) byPath.set(item.relPath, { item, children: [] });
	for (const item of items) {
		const slash = item.relPath.lastIndexOf("/");
		const parent = slash === -1 ? null : byPath.get(item.relPath.slice(0, slash));
		if (parent === null || parent === undefined) roots.push(item.relPath);
		else parent.children.push(item.relPath);
	}
	const build = (path: string): TreeNode => {
		const entry = byPath.get(path) as { item: UploadItemView; children: string[] };
		const children = orderNodes(entry.children.map(build));
		const { kind, state } = entry.item;
		const own = kind === "file" ? countItems([entry.item]) : null;
		const counts = children.map((child) => child.counts);
		const noFiles = counts.every((held) => held.files === 0);
		const asks =
			(direction === "download" &&
				(state === "failed" || state === "conflict" || (state === "cancelled" && noFiles))) ||
			// The host can refuse to create an upload's empty folder (#1470).
			(direction === "upload" && state === "failed" && noFiles);
		if (own === null && asks) counts.push({ files: 0, bytes: 0, acked: 0, states: { [state]: 1 } });
		return {
			item: entry.item,
			name: path.slice(path.lastIndexOf("/") + 1),
			children,
			counts: own ?? mergeCounts(counts),
		};
	};
	return orderNodes(roots.map(build));
}

function mergeCounts(list: readonly UploadCounts[]): UploadCounts {
	const states: Partial<Record<TransferItemState, number>> = {};
	let files = 0;
	let bytes = 0;
	let acked = 0;
	for (const c of list) {
		files += c.files;
		bytes += c.bytes;
		acked += c.acked;
		for (const [state, n] of Object.entries(c.states) as [TransferItemState, number][]) {
			states[state] = (states[state] ?? 0) + n;
		}
	}
	return { files, bytes, acked, states };
}

function attentionRank(node: TreeNode): number {
	if (count(node.counts.states, "conflict") > 0) return 0;
	if (count(node.counts.states, "failed") > 0) return 1;
	return 2;
}

/** Conflicts first, then failures, then the rest, each in its own order. */
function orderNodes(nodes: TreeNode[]): TreeNode[] {
	return nodes
		.map((node, index) => ({ node, index }))
		.sort((a, b) => attentionRank(a.node) - attentionRank(b.node) || a.index - b.index)
		.map(({ node }) => node);
}

/** A folder's line: "60 of 62, 1 failed". */
export function folderText(counts: UploadCounts, display = english): string {
	const failed = count(counts.states, "failed");
	const conflicts = count(counts.states, "conflict");
	return [
		message(display.locale, transferMessages.ratio, {
			placed: formatCount(display.formatLocale, count(counts.states, "placed")),
			total: formatCount(display.formatLocale, counts.files),
		}),
		...(failed > 0
			? [
					message(display.locale, transferMessages.failed, {
						count: formatCount(display.formatLocale, failed),
					}),
				]
			: []),
		...(conflicts > 0
			? [
					message(display.locale, transferMessages.conflict, {
						count: formatCount(display.formatLocale, conflicts),
					}),
				]
			: []),
	].join(", ");
}

/** A folder whose every file is placed, and with nothing in it to retry: one line, collapsed. */
export function isFullyPlaced(counts: UploadCounts): boolean {
	return (
		counts.files > 0 &&
		count(counts.states, "placed") === counts.files &&
		!needsAttention(counts) &&
		count(counts.states, "cancelled") === 0 &&
		retriable(counts) === 0
	);
}

/**
 * How many of these the Retry of a folder, or of a whole upload, takes again: files, the folders
 * that failed in a download, and those without files that failed in an upload (its totals count
 * files only). What the person cancelled is left alone, and has a Retry of its own.
 */
export function retriable(counts: UploadCounts): number {
	return count(counts.states, "failed") + count(counts.states, "interrupted");
}

/** How many files under a node a Cancel would stop. */
export function cancellable(counts: UploadCounts): number {
	return (
		count(counts.states, "queued") +
		count(counts.states, "sending") +
		count(counts.states, "verifying") +
		count(counts.states, "conflict") +
		count(counts.states, "interrupted")
	);
}

/**
 * Whether an upload this window sends has files left and none on its way: without write access to
 * its terminal, they wait for it, and go on by themselves once the window has it. Files in a folder
 * whose name is taken wait for an answer first: they do not count.
 */
export function isHeld(upload: UploadView): boolean {
	const { states } = upload.totals;
	if (
		!upload.sender ||
		upload.state === "interrupted" ||
		count(states, "sending") + count(states, "verifying") > 0 ||
		count(states, "queued") + count(states, "interrupted") === 0
	)
		return false;
	const taken = upload.items
		.filter((item) => item.kind === "dir" && item.state === "conflict")
		.map((folder) => `${folder.relPath}/`);
	return (
		taken.length === 0 ||
		upload.items.some(
			(item) =>
				item.kind === "file" &&
				(item.state === "queued" || item.state === "interrupted") &&
				!taken.some((folder) => item.relPath.startsWith(folder)),
		)
	);
}

/** A file's state in words: "waiting", "sending 40 %", "placed as a (1).txt", "failed: no space". */
export function itemText(
	item: UploadItemView,
	display = english,
	direction: "upload" | "download" = "upload",
): string {
	const locale = display.locale;
	if (direction === "download") {
		if (item.state === "placed") return message(locale, downloadListMessages.itemSaved);
		if (item.state === "sending")
			return message(locale, downloadListMessages.itemUnderWay, {
				percent: formatCount(
					display.formatLocale,
					percentOf({ bytes: item.size, acked: item.acked }),
				),
			});
	}
	switch (item.state) {
		case "queued":
		case "verifying":
		case "cancelled":
			return message(locale, listCopy[item.state]);
		case "sending":
			return item.size > 0
				? message(locale, listCopy.sendingPercent, {
						percent: formatCount(
							display.formatLocale,
							percentOf({ bytes: item.size, acked: item.acked }),
						),
					})
				: message(locale, listCopy.sending);
		case "placed":
			if (item.outcome === "replaced") return message(locale, listCopy.replaced);
			if (item.outcome === "kept_both" && item.finalName !== undefined)
				return message(locale, listCopy.keptAs, { name: item.finalName });
			return message(locale, item.outcome === "merged" ? listCopy.merged : listCopy.placed);
		case "failed":
		case "skipped":
		case "interrupted": {
			const state = message(locale, listCopy[item.state]);
			return item.reason !== undefined
				? message(locale, listCopy.itemReason, {
						state,
						reason: transferItemError(locale, item.code, item.reason),
					})
				: state;
		}
		case "conflict":
			return message(locale, item.typeClash === true ? listCopy.typeClash : listCopy.alreadyThere);
	}
}

// ─── The groups ──────────────────────────────────────────────────────────────

export interface TerminalGroup<Row extends TransferRow = TransferRow> {
	readonly channelId: string;
	/** Its uploads, and its downloads. */
	readonly uploads: readonly Row[];
}

export interface HostGroup<Row extends TransferRow = TransferRow> {
	readonly hostId: string;
	readonly terminals: readonly TerminalGroup<Row>[];
	/** It holds the focused terminal's transfers. */
	readonly focused: boolean;
}

function rowRank(upload: TransferRow): number {
	const counts = upload.totals;
	if (count(counts.states, "conflict") > 0) return 0;
	if (count(counts.states, "failed") > 0) return 1;
	return 2;
}

/**
 * The rows, one group per host and one sub-group per terminal inside it; the group
 * of the focused terminal first, that terminal first in it. Within a terminal, conflicts and
 * failures first, then in the order they started. Focus moves reorder; they remove nothing.
 */
export function groupUploads<Row extends TransferRow>(
	uploads: readonly Row[],
	focusedChannelId: string | null,
): HostGroup<Row>[] {
	const ordered = [...uploads].sort((a, b) => a.seq - b.seq);
	const hosts = new Map<string, Map<string, Row[]>>();
	for (const upload of ordered) {
		const terminals = hosts.get(upload.hostId) ?? new Map<string, Row[]>();
		hosts.set(upload.hostId, terminals);
		const list = terminals.get(upload.channelId) ?? [];
		terminals.set(upload.channelId, list);
		list.push(upload);
	}
	const groups: HostGroup<Row>[] = [...hosts].map(([hostId, terminals]) => {
		const list = [...terminals].map(([channelId, list]) => ({
			channelId,
			uploads: list
				.map((upload, index) => ({ upload, index }))
				.sort((a, b) => rowRank(a.upload) - rowRank(b.upload) || a.index - b.index)
				.map(({ upload }) => upload),
		}));
		const focused = list.findIndex((t) => t.channelId === focusedChannelId);
		if (focused > 0) list.unshift(...list.splice(focused, 1));
		return { hostId, terminals: list, focused: focused !== -1 };
	});
	const first = groups.findIndex((group) => group.focused);
	if (first > 0) groups.unshift(...groups.splice(first, 1));
	return groups;
}

/**
 * The order to show while the pointer or the keyboard is in the list: what was shown keeps its
 * place, and only what is new comes after it, so that rows never move under them. Null shows
 * `next` as it is.
 */
export function stableOrder(next: readonly string[], shown: readonly string[] | null): string[] {
	if (shown === null) return [...next];
	const present = new Set(next);
	const kept = shown.filter((key) => present.has(key));
	const known = new Set(kept);
	return [...kept, ...next.filter((key) => !known.has(key))];
}

/** Put `items` in the order of `keys`, by `keyOf`; those not named keep their order at the end. */
export function inOrder<T>(
	items: readonly T[],
	keys: readonly string[],
	keyOf: (item: T) => string,
): T[] {
	const rank = new Map(keys.map((key, index) => [key, index]));
	return items
		.map((item, index) => ({ item, index }))
		.sort(
			(a, b) =>
				(rank.get(keyOf(a.item)) ?? keys.length + a.index) -
				(rank.get(keyOf(b.item)) ?? keys.length + b.index),
		)
		.map(({ item }) => item);
}

/**
 * Whether a group shows expanded: as the user set it by hand, else when it holds the focused
 * terminal. A group expanded by hand stays so; one the focus expanded collapses when it moves on.
 */
export function isExpanded(
	group: Pick<HostGroup, "hostId" | "focused">,
	byHand: ReadonlyMap<string, boolean>,
): boolean {
	return byHand.get(group.hostId) ?? group.focused;
}

/**
 * The hand settings to keep when the focus moves on: a group expanded by hand stays expanded;
 * one collapsed by hand is the focus's to expand again next time.
 */
export function afterFocusMove(byHand: ReadonlyMap<string, boolean>): Map<string, boolean> {
	return new Map([...byHand].filter(([, expanded]) => expanded));
}

/** The filter: every transfer (the default), or the focused terminal's only. */
export type TransfersFilter = "all" | "terminal";

export function filterGroups(
	groups: readonly HostGroup[],
	filter: TransfersFilter,
	focusedChannelId: string | null,
): HostGroup[] {
	if (filter === "all") return [...groups];
	return groups
		.map((group) => ({
			...group,
			terminals: group.terminals.filter((terminal) => terminal.channelId === focusedChannelId),
		}))
		.filter((group) => group.terminals.length > 0);
}

/**
 * A collapsed group's summary, in words: "AD · 1 failed", "raspberrypi · 2 running, 64 %",
 * "local · 3 done"; `warn` when it holds a failure or a conflict to decide.
 */
export function groupSummary(
	hostLabel: string,
	uploads: readonly TransferRow[],
	display = english,
): { text: string; warn: boolean } {
	const sum = sumOf(uploads);
	const parts = [
		...(sum.failed > 0 ? [counted(transferMessages.failed, sum.failed, display)] : []),
		...(sum.deciding > 0 ? [counted(transferMessages.conflict, sum.deciding, display)] : []),
		...(sum.running > 0
			? [
					message(display.locale, listCopy.runningProgress, {
						count: formatCount(display.formatLocale, sum.running),
						percent: formatCount(display.formatLocale, percentOf(sum)),
					}),
				]
			: []),
		...(sum.paused > 0 ? [counted(downloadListMessages.pausedCount, sum.paused, display)] : []),
		...(sum.done > 0 ? [counted(listCopy.done, sum.done, display)] : []),
	];
	return {
		text: [hostLabel, ...(parts.length > 0 ? [parts.join(", ")] : [])].join(" · "),
		warn: sum.failed + sum.deciding > 0,
	};
}

/** Rows by what they are at, and the bytes of the running ones. */
function sumOf(rows: readonly TransferRow[]) {
	const sum = {
		running: 0,
		paused: 0,
		interrupted: 0,
		failed: 0,
		deciding: 0,
		done: 0,
		bytes: 0,
		acked: 0,
	};
	for (const row of rows) {
		const { moving, paused, interrupted, failed, deciding } = standing(row);
		if (interrupted) {
			sum.interrupted++;
			continue;
		}
		if (failed) sum.failed++;
		if (deciding) sum.deciding++;
		if (paused) sum.paused++;
		if (moving) {
			sum.running++;
			sum.bytes += row.totals.bytes;
			sum.acked += row.totals.acked;
		} else if (!paused && !failed && !deciding) sum.done++;
	}
	return sum;
}

/** What the Transfers header counts: "2 running, 1 failed, 1 interrupted", or "none". */
export function transfersCount(
	uploads: readonly TransferRow[],
	display = english,
): { text: string; warn: boolean } {
	const sum = sumOf(uploads);
	const named = [
		[sum.running, listCopy.running],
		[sum.paused, downloadListMessages.pausedCount],
		[sum.failed, transferMessages.failed],
		[sum.deciding, transferMessages.conflict],
		[sum.interrupted, transferMessages.interrupted],
	] as const;
	const parts = named.flatMap(([n, key]) => (n > 0 ? [counted(key, n, display)] : []));
	return {
		text: parts.length > 0 ? parts.join(", ") : message(display.locale, listCopy.none),
		warn: sum.failed + sum.deciding > 0,
	};
}

/**
 * A pane's chip: that pane's terminal's transfers only, "↑ 2 · 64 %" and "↓ 1 · 40 %" while they
 * move, "↓ paused · 40 %", "⚠ 1 failed" or "⚠ 1 to decide" when one waits on the user; null when
 * there is none to show. A direction that waits on the user says only that, and leaves the other
 * one shown. Its label says it whole, and that a click shows it in Transfers.
 */
export function chipFor(
	rows: readonly TransferRow[],
	channelId: string,
	display = english,
): { text: string; warn: boolean; label: string } | null {
	const here = rows.filter((row) => row.channelId === channelId);
	const downloads = here.filter((row) => isDownload(row) && !standing(row).interrupted);
	/** The files of all its downloads, as their rows count them: "Retry 2 failed". */
	const files = (state: TransferItemState) =>
		downloads.reduce((sum, row) => sum + count(row.totals.states, state), 0);
	const up = sumOf(here.filter((row) => !isDownload(row)));
	const down = { ...sumOf(downloads), failed: files("failed"), deciding: files("conflict") };
	const sides = [
		{ sum: up, labels: transferChipMessages, texts: transferChipMessages },
		{ sum: down, labels: downloadListMessages.chipLabel, texts: downloadListMessages.chip },
	];
	const say = (
		key: { readonly one: LocalizedMessage; readonly other: LocalizedMessage },
		n: number,
		percent = 0,
	) =>
		message(display.locale, isSingular(display.locale, n) ? key.one : key.other, {
			count: formatCount(display.formatLocale, n),
			percent,
		});
	const texts: string[] = [];
	const labels: string[] = [];
	const warns = ({ failed, deciding }: { failed: number; deciding: number }) =>
		failed > 0 ? "failed" : deciding > 0 ? "deciding" : null;
	for (const state of ["failed", "deciding"] as const) {
		const n = sides.reduce((all, { sum }) => all + (warns(sum) === state ? sum[state] : 0), 0);
		const text = state === "failed" ? transferMessages.failed : transferMessages.conflictChip;
		if (n > 0) texts.push(`⚠ ${counted(text, n, display)}`);
		for (const side of sides)
			if (side.sum[state] > 0) labels.push(say(side.labels[state], side.sum[state]));
	}
	for (const side of sides) {
		if (side.sum.running === 0) continue;
		const percent = percentOf(side.sum);
		if (warns(side.sum) === null)
			texts.push(
				message(display.locale, side.texts.progress, {
					count: formatCount(display.formatLocale, side.sum.running),
					percent,
				}),
			);
		labels.push(say(side.labels.running, side.sum.running, percent));
	}
	if (down.paused > 0) {
		const paused = downloads.filter((row) => standing(row).paused);
		const percent = percentOf({
			bytes: paused.reduce((sum, row) => sum + row.totals.bytes, 0),
			acked: paused.reduce((sum, row) => sum + row.totals.acked, 0),
		});
		if (down.running === 0 && warns(down) === null)
			texts.push(message(display.locale, downloadListMessages.chip.paused, { percent }));
		labels.push(say(downloadListMessages.chipLabel.paused, down.paused, percent));
	}
	return texts.length === 0
		? null
		: {
				text: texts.join("  "),
				warn: warns(up) !== null || warns(down) !== null,
				label: labels.join(" · "),
			};
}

// ─── What the desktop shell is told ──────────────────────────────────────────

/**
 * This window's uploads, as the desktop shell takes them (`set_uploads_in_progress`, #863): what
 * its quit question counts, what a quit when finished waits for, and what its tray says ("2
 * uploads · 64 % · 1 failed"). Only the uploads this window sends.
 */
export interface UploadsReport {
	/** Uploads not ended: files queued, sending or verifying, or waiting for an answer. */
	readonly inProgress: number;
	/** Of those, the ones stopped on a conflict question, nothing else of them moving. */
	readonly waiting: number;
	/** Uploads that ended with a failed file, still listed. */
	readonly failed: number;
	/** How far the bytes of those in progress are, 0–100 floored; null with none in progress. */
	readonly percent: number | null;
}

export function uploadsReportOf(uploads: readonly UploadView[]): UploadsReport {
	let inProgress = 0;
	let waiting = 0;
	let failed = 0;
	let bytes = 0;
	let acked = 0;
	for (const upload of uploads) {
		if (!upload.sender) continue;
		const counts = upload.totals;
		const moving = isActive(counts);
		const asking = count(counts.states, "conflict") > 0;
		if (moving || asking) {
			inProgress++;
			if (!moving) waiting++;
			bytes += counts.bytes;
			acked += counts.acked;
		} else if (count(counts.states, "failed") > 0) {
			failed++;
		}
	}
	return {
		inProgress,
		waiting,
		failed,
		percent: inProgress === 0 ? null : percentOf({ bytes, acked }),
	};
}

/** The line Transfers shows while the desktop waits for these uploads to end before it quits. */
export function quitPendingText(
	pending: "quit" | "restart" | null,
	locale = "en-US",
): string | null {
	if (pending === null) return null;
	return message(locale, transferMessages[pending]);
}

// ─── Interrupted uploads (#837) ──────────────────────────────────────────────

/** Why the last resume did not reach the upload's host: "Not resumed: AD needs its passphrase". */
export function notResumedText(
	reason: TransferNotResumedReason,
	hostLabel: string,
	locale = "en-US",
): string {
	return message(locale, interruptedCopy[reason], { host: hostLabel });
}

/** A day as the panel says it: "12 Nov". */
export function dayText(date: Date, formatLocale = "en-GB"): string {
	return date.toLocaleDateString(formatLocale, { day: "numeric", month: "short" });
}

/**
 * Until when interrupted uploads are kept: the first of them to go, 7 days after it last changed
 * (`TRANSFER_EXPIRY_MS`); null when none says when.
 */
export function keptUntil(updatedAts: readonly (string | null | undefined)[]): Date | null {
	let first: number | null = null;
	for (const at of updatedAts) {
		const ms = at === null || at === undefined ? Number.NaN : Date.parse(at);
		if (!Number.isNaN(ms) && (first === null || ms < first)) first = ms;
	}
	return first === null ? null : new Date(first + TRANSFER_EXPIRY_MS);
}

/**
 * The block folded by Not now, in one line: "4 interrupted uploads · kept until 12 Nov"; with
 * downloads, "2 interrupted transfers".
 */
export function foldedText(
	uploads: number,
	downloads: number,
	until: Date | null,
	display?: DisplayFormat,
): string {
	const { locale, formatLocale } = display ?? english;
	const total = uploads + downloads;
	const one = isSingular(locale, total);
	const forms =
		downloads === 0
			? one
				? transferMessages.oneUpload
				: transferMessages.otherUploads
			: uploads > 0
				? downloadListMessages.otherTransfers
				: one
					? downloadListMessages.oneDownload
					: downloadListMessages.otherDownloads;
	const summary = message(locale, forms, { count: formatCount(formatLocale, total) });
	return until === null
		? summary
		: message(locale, one ? transferMessages.oneKeptUntil : transferMessages.othersKeptUntil, {
				summary,
				date: dayText(until, display?.formatLocale),
			});
}

/** What was placed of an upload: "118 of 120 placed". */
export function placedText(counts: UploadCounts, display = english): string {
	const placed = count(counts.states, "placed");
	const { placedOne, placedOther } = transferMessages;
	return message(display.locale, isSingular(display.locale, placed) ? placedOne : placedOther, {
		placed: formatCount(display.formatLocale, placed),
		total: formatCount(display.formatLocale, counts.files),
	});
}

/**
 * The device another device's upload can be resumed from, by the name the hub's credentials give
 * it: the desktop app holds the hub's own one ("Primary"), a pairing names its address.
 */
export function deviceText(label: string | undefined, locale = "en-US"): string {
	if (label === undefined || label.trim() === "")
		return message(locale, interruptedCopy.unnamedDevice);
	if (label === "Primary") return message(locale, interruptedCopy.desktop);
	const paired = /^Paired from (.+)$/.exec(label);
	return paired?.[1] === undefined
		? label
		: message(locale, interruptedCopy.pairedFrom, { address: paired[1] });
}

/** A resume under way, in words; null when it says nothing of its own. */
export function resumeText(
	resume: ResumeState | null | undefined,
	locale = "en-US",
): string | null {
	switch (resume?.phase) {
		case "asking":
		case "checking":
		case "resuming":
		case "discarding":
		case "redrop":
			return message(locale, interruptedCopy[resume.phase]);
		default:
			return null;
	}
}

/** What a resume left out, said on its row: "1 file no longer there, left out". */
export function leftOutText(gone: number, unreadable: number, display = english): string | null {
	const parts = [
		...(gone > 0
			? [
					counted(
						isSingular(display.locale, gone) ? listCopy.missingOne : listCopy.missingMany,
						gone,
						display,
					),
				]
			: []),
		...(unreadable > 0
			? [
					counted(
						isSingular(display.locale, unreadable) ? listCopy.unreadOne : listCopy.unreadMany,
						unreadable,
						display,
					),
				]
			: []),
	];
	return parts.length === 0
		? null
		: message(display.locale, listCopy.leftOut, { summary: parts.join(", ") });
}

/**
 * A changed file's line: "notes.md · 4 KB, 3 Nov → 6 KB, 5 Nov". Two dates of one day take their
 * time as well, to the second within one minute, so that the versions can be told apart.
 */
export function changedText(file: ChangedFileView, formatLocale = "en-GB"): string {
	const was = new Date(file.was.lastModified);
	const now = new Date(file.now.lastModified);
	const sameDay = was.toDateString() === now.toDateString();
	const sameMinute = Math.floor(was.getTime() / 60_000) === Math.floor(now.getTime() / 60_000);
	const when = (at: Date) =>
		sameDay
			? at.toLocaleString(formatLocale, {
					day: "numeric",
					month: "short",
					hour: "2-digit",
					minute: "2-digit",
					...(sameMinute ? { second: "2-digit" } : {}),
				})
			: dayText(at, formatLocale);
	const side = (size: number, at: Date) => `${formatSize(size, formatLocale)}, ${when(at)}`;
	return `${file.relPath} · ${side(file.was.size, was)} → ${side(file.now.size, now)}`;
}

// ─── Conflicts ───────────────────────────────────────────────────────────────

/** The last name of a path, either style. */
function baseName(path: string): string {
	const parts = path.split(/[\\/]/).filter((part) => part !== "");
	return parts.at(-1) ?? path;
}

/** A folder of an upload that exists at the destination, and how many of its files conflict. */
export interface FolderConflict {
	readonly item: UploadItemView;
	readonly conflicting: number;
	readonly total: number;
	/** The files under it waiting for an answer now. */
	readonly waiting: readonly UploadItemView[];
}

/** The topmost of `folders` that holds the item at `relPath`, or null. */
function topFolderOf(relPath: string, folders: { has(relPath: string): boolean }): string | null {
	for (let end = relPath.indexOf("/"); end !== -1; end = relPath.indexOf("/", end + 1)) {
		const folder = relPath.slice(0, end);
		if (folders.has(folder)) return folder;
	}
	return null;
}

/**
 * The folders of an upload that exist where it goes, with files waiting under them: the top ones
 * only, each said once ("7 of 120"). Read again at every progress of an upload of thousands of
 * files, so each item is read once, whatever the number of folders (#1459).
 */
export function folderConflicts(
	upload: Pick<UploadView, "items" | "folderConflicts">,
): FolderConflict[] {
	const files = upload.items.filter((item) => item.state === "conflict" && item.kind === "file");
	if (files.length === 0) return [];
	const byId = new Map(upload.items.map((item) => [item.itemId, item]));
	const existing = new Map<string, FolderConflict & { waiting: UploadItemView[] }>();
	for (const { itemId, conflicting, total } of upload.folderConflicts) {
		const item = byId.get(itemId);
		if (item !== undefined) existing.set(item.relPath, { item, conflicting, total, waiting: [] });
	}
	for (const file of files) {
		const folder = topFolderOf(file.relPath, existing);
		if (folder !== null) existing.get(folder)?.waiting.push(file);
	}
	return [...existing.values()]
		.filter((folder) => folder.waiting.length > 0)
		.sort((a, b) => a.item.relPath.split("/").length - b.item.relPath.split("/").length);
}

/**
 * A folder conflict's summary: "photos/ already exists in assets: 7 of 120 files would conflict.
 * The 113 others merge in." A folder is never replaced as a whole.
 */
export function folderConflictText(
	conflict: FolderConflict,
	dir: string,
	display = english,
): string {
	const others = Math.max(0, conflict.total - conflict.conflicting);
	const one = (n: number) => isSingular(display.locale, n);
	const name = baseName(conflict.item.relPath);
	const total = counted(
		one(conflict.total) ? uploadPreflightMessages.fileOne : uploadPreflightMessages.fileOther,
		conflict.total,
		display,
	);
	const lead = message(
		display.locale,
		one(conflict.conflicting) ? listCopy.folderConflictOne : listCopy.folderConflictMany,
		{
			folder: name,
			dir: baseName(dir),
			conflicts: formatCount(display.formatLocale, conflict.conflicting),
			total,
		},
	);
	if (others === 0) return lead;
	return `${lead} ${counted(one(others) ? listCopy.mergeOther : listCopy.mergeOthers, others, display)}`;
}

/** The files of an upload waiting for an answer that no folder conflict covers. */
export function fileConflicts(
	upload: Pick<UploadView, "items" | "folderConflicts">,
): UploadItemView[] {
	const folders = new Set(folderConflicts(upload).map((fc) => fc.item.relPath));
	return upload.items.filter(
		(item) => item.state === "conflict" && topFolderOf(item.relPath, folders) === null,
	);
}

/** "Existing: 4 KB, 3 Nov · New: 6 KB, today" for one file. */
export function conflictDetail(item: UploadItemView, now: Date, display = english): string {
	const existing = item.existing;
	const when = (ms: number | null): string => {
		if (ms === null || Number.isNaN(ms)) return "";
		const at = new Date(ms);
		return at.toDateString() === now.toDateString()
			? at.toLocaleTimeString(display.formatLocale, { hour: "2-digit", minute: "2-digit" })
			: at.toLocaleDateString(display.formatLocale, { month: "short", day: "numeric" });
	};
	const there =
		existing === null || existing === undefined
			? message(display.locale, listCopy.unknownExisting)
			: existing.kind === "directory"
				? message(display.locale, listCopy.existingFolder)
				: [
						formatSize(existing.size, display.formatLocale),
						when(existing.mtime === null ? null : Date.parse(existing.mtime)),
					]
						.filter((part) => part !== "")
						.join(", ");
	const incoming = [formatSize(item.size, display.formatLocale), when(item.mtime ?? null)]
		.filter((part) => part !== "")
		.join(", ");
	return message(display.locale, listCopy.conflictDetail, { existing: there, incoming });
}

/** Where "Always do this" saves the answer: not at all (this time only), the host, or everywhere. */
export type ConflictScope = "once" | "host" | "global";

/**
 * "Always do this" as a write: `transfer_on_conflict` for the upload's host, which the panel may
 * no longer show, or everywhere, through `planProfileWrite` (#835) so that it holds over the
 * upload's terminal. Null for this time only.
 */
export function conflictScopePlan(
	action: TransferConflictAction,
	scope: ConflictScope,
	upload: Pick<UploadView, "hostId" | "channelId">,
	layers: ProfileWriteLayers = {},
): ProfileWritePlan | null {
	if (scope === "once") return null;
	return planProfileWrite(
		"transferOnConflict",
		action,
		scope,
		{ hostId: upload.hostId, channelId: upload.channelId },
		layers,
	);
}

/** The answers a conflict takes: a type clash takes no Replace. */
export function conflictActions(items: readonly UploadItemView[]): TransferConflictAction[] {
	return items.some((item) => item.typeClash === true) &&
		items.every((item) => item.typeClash === true)
		? ["keep_both", "skip"]
		: ["skip", "keep_both", "replace"];
}
