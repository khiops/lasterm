import { defineStore } from "pinia";
import { computed, ref } from "vue";

/** An item of a download, known by its place in the plan. */
interface Item {
	readonly item: number;
}

/** A download as the desktop shell lists it: every item in the whole state, the changed ones after. */
interface Download {
	readonly id: string;
	readonly items: readonly Item[];
}

export interface WholeDownloads<D extends Download> {
	/** Grows with each change the shell tells. */
	readonly rev: number;
	readonly downloads: readonly D[];
}

export interface DownloadsChange<D extends Download> extends WholeDownloads<D> {
	/** Downloads that are no longer listed. */
	readonly removed: readonly string[];
}

/** `items`, in the plan's order, with the changed ones in their places. */
function withChanges(items: readonly Item[], changed: readonly Item[]): Item[] {
	const next = [...items];
	for (const item of changed) next[item.item] = item;
	return next;
}

/**
 * The desktop's downloads, as the shell last told them (#840). A page that starts asks for the whole
 * state while changes already arrive, so either may come first: a change that came before the state is
 * kept until then, and one the state already holds is dropped.
 */
export const useDownloadsStore = defineStore("downloads", () => {
	const downloads = ref<readonly Download[]>([]);
	/** The `rev` shown; null until the whole state came. */
	const rev = ref<number | null>(null);
	let early: DownloadsChange<Download>[] = [];

	function apply(change: DownloadsChange<Download>): void {
		if (rev.value === null || change.rev <= rev.value) return;
		rev.value = change.rev;
		const changed = new Map(change.downloads.map((download) => [download.id, download]));
		const next = downloads.value
			.filter((download) => !change.removed.includes(download.id))
			.map((download) => {
				const now = changed.get(download.id);
				changed.delete(download.id);
				return now === undefined
					? download
					: { ...now, items: withChanges(download.items, now.items) };
			});
		downloads.value = [...next, ...changed.values()];
	}

	/** The answer to the page's first question. */
	function applyWhole(whole: WholeDownloads<Download>): void {
		if (rev.value !== null && whole.rev <= rev.value) return;
		rev.value = whole.rev;
		downloads.value = whole.downloads;
		const waiting = early;
		early = [];
		for (const change of waiting) apply(change);
	}

	/** What the shell told since. */
	function applyChange(change: DownloadsChange<Download>): void {
		if (rev.value === null) early.push(change);
		else apply(change);
	}

	return { downloads: computed(() => downloads.value), applyWhole, applyChange };
});
