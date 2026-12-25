/**
 * The desktop shell's downloads as Transfers shows them (#840): each a row beside the uploads,
 * with its files as a tree, its buttons, its state in words. Decided here without a page.
 */
import type { TransferItemState } from "@lasterm/shared";
import { downloadListMessages as copy } from "../i18n/download-list-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { transferMessages } from "../i18n/transfer-messages.js";
import type { ListedDownload, ListedItem } from "./desktop-downloads.js";
import type { UploadCounts, UploadItemView } from "./transfers-view.js";

interface DisplayFormat {
	locale: string;
	formatLocale: string;
}

/** A download as Transfers lists it, with what its groups and counts read of an upload too. */
export interface DownloadRow {
	readonly id: string;
	readonly hostId: string;
	/** The terminal it was started from. */
	readonly channelId: string;
	readonly label: string;
	readonly seq: number;
	readonly totals: UploadCounts;
	/** Bytes a second, over the last few seconds; 0 when nothing moves. */
	readonly rate: number;
	/** What the shell says of it. */
	readonly download: Omit<ListedDownload, "items">;
	/** Its items by their place in the plan, changed in place: read again with each new row. */
	readonly items: readonly ListedItem[];
}

const STATES: Readonly<Record<ListedItem["state"], TransferItemState>> = {
	waiting: "queued",
	under_way: "sending",
	asking: "conflict",
	saved: "placed",
	skipped: "skipped",
	cancelled: "cancelled",
	failed: "failed",
};

/**
 * Its files by state. A folder counts once it failed or waits for an answer, which the person is
 * to see; a download of folders alone counts them all.
 */
export function countDownload(download: ListedDownload): UploadCounts {
	const states: Partial<Record<TransferItemState, number>> = {};
	const files = download.items.reduce((n, item) => (item.kind === "file" ? n + 1 : n), 0);
	for (const item of download.items) {
		if (
			item.kind === "directory" &&
			files > 0 &&
			item.state !== "failed" &&
			item.state !== "asking"
		)
			continue;
		const state = STATES[item.state];
		states[state] = (states[state] ?? 0) + 1;
	}
	return {
		files: files > 0 ? files : download.items.length,
		bytes: download.total,
		acked: download.written,
		states,
	};
}

/** An item as the tree and the questions show an upload's, its path being the one it has here. */
function itemView(item: ListedItem, relPath: string): UploadItemView {
	const question = item.question;
	return {
		itemId: item.item,
		relPath,
		kind: item.kind === "directory" ? "dir" : "file",
		size: item.total ?? 0,
		state: STATES[item.state],
		acked: item.written,
		reason: item.reason ?? undefined,
		code: item.code ?? undefined,
		...(question !== null && {
			question: question.number,
			typeClash: !question.canReplace,
			existing:
				question.size === null
					? null
					: {
							kind: "file",
							size: question.size,
							mtime: question.modified === null ? null : new Date(question.modified).toISOString(),
						},
		}),
	};
}

/** The items chosen by `wanted`, under the names their folders have now. */
export function downloadItems(
	row: Pick<DownloadRow, "items">,
	wanted: (item: ListedItem) => boolean = () => true,
): UploadItemView[] {
	const paths = new Map<number, string>();
	const pathOf = (item: ListedItem): string => {
		const known = paths.get(item.item);
		if (known !== undefined) return known;
		const parent = item.parent === null ? undefined : row.items[item.parent];
		const path = parent === undefined ? item.name : `${pathOf(parent)}/${item.name}`;
		paths.set(item.item, path);
		return path;
	};
	return row.items.filter(wanted).map((item) => itemView(item, pathOf(item)));
}

// ─── Its buttons ─────────────────────────────────────────────────────────────

/** The one button that changes with the state: pressed, it gives this order. */
export type MainButton = "pause" | "pause_now" | "resume" | "connect_and_resume";

/** `connected`: whether its host is, or can no longer be. */
export function mainButton(
	download: Pick<ListedDownload, "status" | "counts" | "underWay" | "toFetch">,
	connected: boolean,
): MainButton | null {
	switch (download.status) {
		case "ended":
			return null;
		case "paused":
		case "interrupted":
			return download.toFetch && !connected ? "connect_and_resume" : "resume";
		case "pausing":
			return "pause_now";
		default:
			// The shell counts a file under way among the waiting ones.
			return download.counts.waiting <= download.underWay && download.underWay > 0
				? "pause_now"
				: "pause";
	}
}

/** Whether nothing is left of it to do or to keep: what "Clear finished" clears. */
export function isDownloadOver(row: Pick<DownloadRow, "download">): boolean {
	const { status, counts, holdsPartial } = row.download;
	return status === "ended" && counts.failed === 0 && !holdsPartial;
}

// ─── Its state in words ──────────────────────────────────────────────────────

function savedText(totals: UploadCounts, display: DisplayFormat): string {
	const saved = totals.states.placed ?? 0;
	return message(
		display.locale,
		isSingular(display.locale, saved) ? copy.savedOne : copy.savedOther,
		{
			saved: formatCount(display.formatLocale, saved),
			total: formatCount(display.formatLocale, totals.files),
		},
	);
}

/** "40 of 120 saved", for an interrupted one. */
export function downloadSavedText(
	row: Pick<DownloadRow, "totals">,
	display: DisplayFormat,
): string {
	return savedText(row.totals, display);
}

/**
 * "40 of 120 saved, 1 failed, 2 under way, 77 waiting"; "Pausing: finishing 2 files"; "Paused · 40
 * of 120 saved"; "Waiting for raspberrypi · 40 of 120 saved".
 */
export function downloadStateText(
	row: Pick<DownloadRow, "download" | "totals">,
	hostLabel: string,
	display: DisplayFormat,
): string {
	const { download, totals } = row;
	const counted = (key: LocalizedMessage, n: number) =>
		message(display.locale, key, { count: formatCount(display.formatLocale, n) });
	if (download.status === "pausing")
		return counted(
			isSingular(display.locale, download.underWay) ? copy.pausingOne : copy.pausingOther,
			download.underWay,
		);
	const named = [
		["failed", transferMessages.failed],
		["conflict", transferMessages.conflict],
		["sending", copy.underWay],
		["queued", transferMessages.queued],
		["skipped", transferMessages.skipped],
		["cancelled", transferMessages.cancelled],
	] as const;
	const still = download.status === "paused" || download.status === "waiting";
	const counts = [
		savedText(totals, display),
		...named.flatMap(([state, key]) => {
			const n = totals.states[state] ?? 0;
			return n === 0 || (still && (state === "sending" || state === "queued"))
				? []
				: [counted(key, n)];
		}),
	].join(", ");
	const lead =
		download.status === "paused"
			? message(display.locale, copy.paused)
			: download.status === "waiting"
				? message(display.locale, copy.waitsFor[download.waitsFor ?? "host"], { host: hostLabel })
				: null;
	return lead === null ? counts : `${lead} · ${counts}`;
}

/** Why it waits for a click: "Lasterm closed while it was running". */
export function interruptionText(
	download: Pick<ListedDownload, "interruption" | "counts">,
	display: DisplayFormat,
): string | null {
	const why = download.interruption;
	if (why === null) return null;
	if (why !== "not_placed") return message(display.locale, copy.interruption[why]);
	const count = download.counts.unplaced;
	return message(
		display.locale,
		isSingular(display.locale, count) ? copy.notPlacedOne : copy.notPlacedOther,
		{ count: formatCount(display.formatLocale, count) },
	);
}

/** Until when an unfinished one is kept, `days` after its last byte or order; null for ever. */
export function downloadKeptUntil(
	download: Pick<ListedDownload, "last" | "status">,
	days: number,
): Date | null {
	return days > 0 && (download.status === "paused" || download.status === "interrupted")
		? new Date(download.last + days * 86_400_000)
		: null;
}

/** "Downloads", of `C:\Users\me\Downloads`: the row names the folder, its tooltip the whole path. */
export function folderName(path: string): string {
	return (
		path
			.split(/[\\/]/)
			.filter((part) => part !== "")
			.at(-1) ?? path
	);
}
