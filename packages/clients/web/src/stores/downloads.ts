/**
 * This computer's downloads (#840), as the desktop shell runs them: what it says of each, and the
 * orders the rows' buttons give. The shell writes the files and holds the state; none is held here
 * that a new page would miss.
 */
import { DEFAULT_TRANSFER_CONFIG } from "@lasterm/shared";
import { defineStore } from "pinia";
import { computed, shallowRef, watch } from "vue";
import { downloadErrorMessages } from "../i18n/download-error-messages.js";
import { downloadListMessages as copy } from "../i18n/download-list-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { transferErrorMessages, transferItemError } from "../i18n/transfer-error-messages.js";
import {
	type DownloadAnswer,
	type DownloadOrder,
	type DownloadsEngine,
	type DownloadsUpdate,
	downloadsEngine,
	type ListedDownload,
	type ListedItem,
	shellRefusal,
} from "../utils/desktop-downloads.js";
import { countDownload, type DownloadRow, isDownloadOver } from "../utils/downloads-view.js";
import { hostConnectionFailure } from "../utils/host-connection.js";
import type { UploadItemView } from "../utils/transfers-view.js";
import { useConfigStore } from "./config.js";
import { useDisplayLanguageStore } from "./display-language.js";
import { useHostsStore } from "./hosts.js";
import { useToastStore } from "./toast.js";
import { useTransfersStore } from "./transfers.js";

/** Over how long a rate is measured. */
const RATE_SPAN_MS = 5_000;

function detailOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const useDownloadsStore = defineStore("downloads", () => {
	const language = useDisplayLanguageStore();
	const hosts = useHostsStore();
	const config = useConfigStore();
	const transfers = useTransfersStore();
	const toasts = useToastStore();

	let engine: DownloadsEngine | null = null;
	/** The last change shown: an older one never comes over it. */
	let rev = -1;
	const samples = new Map<string, { at: number; written: number }[]>();
	/** The toasts whose button opens a download's folder, which only a listed one has. */
	const reveals = new Map<string, number>();

	const rows = shallowRef<readonly DownloadRow[]>([]);
	const interrupted = computed(() =>
		rows.value.filter((row) => row.download.status === "interrupted"),
	);
	/** The days an unfinished one is kept; 0 for ever. */
	const keepDays = computed(
		() =>
			config.uiConfig.transfer?.keepUnfinishedDownloadsDays ??
			DEFAULT_TRANSFER_CONFIG.keepUnfinishedDownloadsDays,
	);

	function counted(key: { one: LocalizedMessage; other: LocalizedMessage }, count: number) {
		return (params: Readonly<Record<string, string>> = {}) =>
			message(language.locale, isSingular(language.locale, count) ? key.one : key.other, {
				...params,
				count: formatCount(language.formatLocale, count),
			});
	}

	// ─── What the shell says ─────────────────────────────────────────────

	function rateOf(download: ListedDownload): number {
		if (download.status !== "running" && download.status !== "pausing") {
			samples.delete(download.id);
			return 0;
		}
		const now = Date.now();
		const list = samples.get(download.id) ?? [];
		samples.set(download.id, list);
		list.push({ at: now, written: download.written });
		while (list.length > 1 && now - (list[0]?.at ?? now) > RATE_SPAN_MS) list.shift();
		const first = list[0];
		const span = first === undefined ? 0 : (now - first.at) / 1000;
		return first === undefined || span < 0.5
			? 0
			: Math.max(0, (download.written - first.written) / span);
	}

	function rowOf(listed: ListedDownload, before: DownloadRow | undefined): DownloadRow {
		const items = (before?.items ?? []) as ListedItem[];
		for (const item of listed.items) items[item.item] = item;
		const { items: _, ...download } = listed;
		return {
			id: listed.id,
			hostId: listed.hostId,
			channelId: listed.terminal,
			label: listed.label,
			seq: before?.seq ?? transfers.nextSeq(),
			totals: countDownload({ ...listed, items }),
			rate: rateOf(listed),
			download,
			items,
		};
	}

	function take(update: DownloadsUpdate): void {
		if (update.rev <= rev) return;
		rev = update.rev;
		const next = new Map(rows.value.map((row) => [row.id, row]));
		for (const listed of update.downloads) {
			const before = next.get(listed.id);
			const row = rowOf(listed, before);
			next.set(listed.id, row);
			if (listed.status === "ended" && before?.download.status !== "ended") sayEnded(row);
		}
		for (const id of update.removed) {
			next.delete(id);
			samples.delete(id);
			toasts.dismiss(reveals.get(id) ?? -1);
			reveals.delete(id);
		}
		rows.value = [...next.values()];
		if (update.notices) void sayNotices();
	}

	/** How it ended, once: with its folder a click away, or its failures. */
	function sayEnded(row: DownloadRow): void {
		const { failed, saved } = row.download.counts;
		const only = row.items.length === 1 ? row.items[0] : undefined;
		if (failed > 0) {
			const say = counted({ one: copy.endedFailedOne, other: copy.endedFailedOther }, failed);
			toasts.show(
				"error",
				() =>
					only?.reason
						? message(language.locale, transferErrorMessages.remoteError, {
								summary: message(language.locale, downloadErrorMessages.failed, {
									name: only.name,
								}),
								detail: transferItemError(language.locale, only.code ?? undefined, only.reason),
							})
						: say({ download: row.label }),
				10_000,
				{
					label: () => message(language.locale, transferErrorMessages.show),
					run: () => transfers.showTransfers(row.channelId, row.id),
				},
			);
		} else if (saved > 0) {
			const toast = toasts.show(
				"info",
				() =>
					message(language.locale, downloadErrorMessages.saved, { name: only?.name ?? row.label }),
				8_000,
				{
					label: () => message(language.locale, downloadErrorMessages.reveal),
					run: () => void reveal(row.id),
				},
			);
			reveals.set(row.id, toast);
		}
	}

	/** Partial files left behind, which the shell names once. */
	async function sayNotices(): Promise<void> {
		for (const notice of (await engine?.takeNotices().catch(() => [])) ?? []) {
			toasts.show(
				"warning",
				() =>
					message(language.locale, copy.partialsLeft, {
						download: notice.label,
						folder: notice.folder,
						names: notice.partials.join(", "),
					}),
				null,
			);
		}
	}

	/** Follow the shell's downloads; what stops it. */
	function follow(by: DownloadsEngine = downloadsEngine()): () => void {
		engine = by;
		let stopped = false;
		let unlisten: (() => void) | null = null;
		/** What changed before the whole state was read: an update holds only what changed. */
		let early: DownloadsUpdate[] | null = [];
		let reading = false;
		const read = async (): Promise<void> => {
			reading = true;
			try {
				const whole = await by.state();
				if (stopped) return;
				rev = whole.rev;
				rows.value = [...whole.downloads]
					.sort((a, b) => a.started - b.started)
					.map((listed) => rowOf(listed, undefined));
				const waiting = early ?? [];
				early = null;
				for (const update of waiting) take(update);
			} finally {
				reading = false;
			}
			await sayNotices();
		};
		const begin = async (): Promise<void> => {
			unlisten = await by.follow((update) => {
				if (stopped) return;
				if (early === null) return take(update);
				early.push(update);
				// The state could not be read: asked again, as something can be said of it now.
				if (!reading) void read().catch(() => undefined);
			});
			if (stopped) return unlisten();
			if (!reading && early !== null) await read();
		};
		void begin().catch((error) => {
			if (stopped) return;
			toasts.show(
				"error",
				() => message(language.locale, copy.notFollowed, { detail: detailOf(error) }),
				10_000,
			);
		});
		const stopWatch = watch(
			() =>
				config.uiConfigLoaded
					? ([
							config.uiConfig.transfer?.maxConcurrent ?? DEFAULT_TRANSFER_CONFIG.maxConcurrent,
							keepDays.value,
						] as const)
					: null,
			(now, before) => {
				if (now === null || (before?.[0] === now[0] && before[1] === now[1])) return;
				void by.setSettings(now[0], now[1]).catch(() => undefined);
			},
			{ immediate: true },
		);
		return () => {
			stopped = true;
			stopWatch();
			unlisten?.();
			engine = null;
		};
	}

	// ─── Orders ──────────────────────────────────────────────────────────

	/** True once the shell recorded it; a refusal is said, unless the state had already moved on. */
	async function order(id: string, what: DownloadOrder): Promise<boolean> {
		try {
			await engine?.order(id, what);
			return true;
		} catch (error) {
			const { code, text } = shellRefusal(error);
			if (code !== "INVALID_ORDER" && code !== "UNKNOWN_DOWNLOAD")
				toasts.show("error", text, 10_000);
			return false;
		}
	}

	/** Whether its host answers now, or no longer has to: the hub's own machine always does. */
	function hostConnected(hostId: string): boolean {
		const host = hosts.hosts.find((one) => one.id === hostId);
		return host === undefined || host.type === "local" || hosts.isHostConnected(hostId);
	}

	const connecting = new Map<string, Promise<void>>();

	/** Once for all who ask while it goes on: "Resume all" may ask for one host several times. */
	function connect(hostId: string): Promise<void> {
		const known = connecting.get(hostId);
		if (known !== undefined) return known;
		const asked = connectOnce(hostId).finally(() => connecting.delete(hostId));
		connecting.set(hostId, asked);
		return asked;
	}

	async function connectOnce(hostId: string): Promise<void> {
		let refused: string | null = null;
		try {
			const answer = await hosts.connectHost(hostId);
			if (!answer.ok) refused = hostConnectionFailure(answer, language.locale);
		} catch (error) {
			refused = detailOf(error);
		}
		if (refused !== null) toasts.show("error", refused, 10_000);
	}

	/** Resume, then connect the host when something is still to fetch from it. */
	async function resume(id: string): Promise<void> {
		const row = rows.value.find((one) => one.id === id);
		if (row === undefined || !(await order(id, { order: "resume" }))) return;
		if (row.download.toFetch && !hostConnected(row.hostId)) await connect(row.hostId);
	}

	/**
	 * Answer the questions as they were shown, by their numbers: a newer one stays asked, and
	 * Replace leaves asked what cannot be replaced.
	 */
	function answer(id: string, asked: readonly UploadItemView[], what: DownloadAnswer): void {
		const questions = asked.flatMap(({ itemId, question, typeClash }) =>
			question !== undefined && (what !== "replace" || typeClash !== true)
				? [{ item: itemId, question }]
				: [],
		);
		if (questions.length > 0) void order(id, { order: "answer", questions, answer: what });
	}

	/** What failed of it, and not what was cancelled. */
	function retryFailed(id: string): void {
		const items = rows.value
			.find((row) => row.id === id)
			?.items.filter((item) => item.state === "failed")
			.map((item) => item.item);
		if (items !== undefined) void order(id, { order: "retry", items });
	}

	async function reveal(id: string): Promise<void> {
		try {
			await engine?.reveal(id);
		} catch (error) {
			toasts.show("error", shellRefusal(error).text, 10_000);
		}
	}

	function dismissFinished(): void {
		for (const row of rows.value) if (isDownloadOver(row)) void order(row.id, { order: "dismiss" });
	}

	/** The host's label, or the one it had when it is no longer in Lasterm. */
	function hostLabelOf(row: DownloadRow): string {
		return hosts.hosts.find((host) => host.id === row.hostId)?.label ?? row.download.hostName;
	}

	// ─── Panes and tabs closing ──────────────────────────────────────────

	let inTabs: ReadonlySet<string> | null = null;

	/** The terminals some tab shows: one toast says that the downloads of those that left go on. */
	function noteChannelsInTabs(ids: ReadonlySet<string>): void {
		const before = inTabs;
		inTabs = new Set(ids);
		const going = rows.value.filter(
			({ channelId, download }) =>
				before?.has(channelId) &&
				!ids.has(channelId) &&
				!["paused", "interrupted", "ended"].includes(download.status),
		);
		const first = going[0];
		if (first === undefined) return;
		toasts.show(
			"info",
			counted({ one: copy.continuesOne, other: copy.continuesOther }, going.length),
			6_000,
			{
				label: () => message(language.locale, transferErrorMessages.show),
				run: () => transfers.showTransfers(first.channelId, first.id),
			},
		);
	}

	return {
		rows,
		interrupted,
		keepDays,
		follow,
		order,
		hostConnected,
		connect,
		resume,
		answer,
		retryFailed,
		reveal,
		dismissFinished,
		hostLabelOf,
		noteChannelsInTabs,
	};
});
