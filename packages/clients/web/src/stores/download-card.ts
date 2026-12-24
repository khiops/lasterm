/**
 * The card that a download of several entries starts from (#840): it reads the selected folders,
 * asks the shell what the destination already holds, takes the answers, and only then starts.
 * Nothing is written before its button. The store holds it, so that a panel that moves to another
 * terminal does not lose it.
 */
import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import {
	type DownloadFolder,
	type DownloadsEngine,
	downloadsEngine,
	shellRefusal,
} from "../utils/desktop-downloads.js";
import {
	buildPlan,
	countItems,
	type DownloadPlan,
	type ExistingAnswer,
	hasLongPath,
	isLarge,
	type Reading,
	readingFailure,
	readingTotal,
	type TakenName,
	writtenItems,
} from "../utils/download-plan.js";
import { type FileEntryView, joinPath, type PathStyle } from "../utils/files-panel.js";
import { archiveName, downloadArchive } from "../utils/host-archive.js";
import { readHostTree } from "../utils/host-files.js";

/** What the panel asks to download. */
export interface DownloadRequest {
	readonly channelId: string;
	readonly hostId: string;
	readonly hostLabel: string;
	/** The folder shown, which holds the entries. */
	readonly dir: string;
	readonly style: PathStyle;
	readonly entries: readonly FileEntryView[];
	/** Every row was taken of a listing that shows only part of its folder. */
	readonly cutShort: boolean;
	/** This machine runs Windows. */
	readonly windows: boolean;
	/** In a browser: one archive, which the browser downloads itself. */
	readonly archive: boolean;
}

/** `lost`: the folders could not all be read, the host or the hub being gone. */
export type CardPhase = "reading" | "lost" | "ready" | "starting";

/** How many of the selected folders are read at once. */
const FOLDERS_AT_ONCE = 4;

interface Count {
	readonly id: string;
	readonly taken: readonly TakenName[];
}

export const useDownloadCardStore = defineStore("downloadCard", () => {
	const request = shallowRef<DownloadRequest | null>(null);
	const phase = ref<CardPhase>("reading");
	const readings = shallowRef<readonly Reading[]>([]);
	/** Why the folders could not all be read; its text follows the display language. */
	const failure = shallowRef<{ readonly message: string } | null>(null);
	const folder = shallowRef<DownloadFolder | null>(null);
	const count = shallowRef<Count | null>(null);
	/** The destination could not be offered or counted, or the start was refused. */
	const problem = ref<"folder" | "start" | null>(null);
	/** Why the start was refused, in the shell's words. */
	const problemReason = ref<string | null>(null);
	/** Why the hub refused the archive; its text follows the display language. */
	const refusal = shallowRef<{ readonly message: string } | null>(null);
	const names = ref<"rename" | "skip">("rename");
	const existing = ref<ExistingAnswer | null>(null);

	let engine: DownloadsEngine | null = null;
	/** Each card, and each reading of its folders, drops the answers meant for an earlier one. */
	let reading = new AbortController();
	let counting = 0;

	const plan = computed<DownloadPlan | null>(() => {
		const asked = request.value;
		if (asked === null || phase.value === "reading" || phase.value === "lost") return null;
		return buildPlan(readings.value, {
			dir: asked.dir,
			style: asked.style,
			windows: asked.windows,
			archive: asked.archive,
			names: names.value,
		});
	});
	/** The archive's name; null where files are written one by one. */
	const archive = computed(() =>
		request.value?.archive === true ? archiveName(request.value) : null,
	);
	const taken = computed(() => count.value?.taken ?? []);
	const items = computed(() => writtenItems(plan.value?.items ?? [], taken.value, existing.value));
	/** What the download will hold, as far as the answers given say. */
	const written = computed(() => countItems(items.value));
	const large = computed(() => plan.value?.tooMany === false && isLarge(written.value));
	const longPaths = computed(
		() =>
			request.value?.windows === true &&
			(archive.value !== null || folder.value !== null) &&
			// Wherever an archive is extracted, its own paths come on top.
			hasLongPath(items.value, folder.value?.path ?? ""),
	);

	/** What the button still waits for, or why it has nothing to do; null when it can be pressed. */
	const blocked = computed<"counting" | "answer" | "skipped" | "nothing" | null>(() => {
		if (plan.value === null || plan.value.items.length === 0) {
			return (plan.value?.renamed.length ?? 0) > 0 ? "skipped" : "nothing";
		}
		if (archive.value !== null) return null;
		if (count.value === null) return "counting";
		if (taken.value.length > 0 && existing.value === null) return "answer";
		return written.value.files + written.value.folders === 0 ? "skipped" : null;
	});

	function open(asked: DownloadRequest, by?: DownloadsEngine): void {
		close();
		engine = asked.archive ? null : (by ?? downloadsEngine());
		request.value = asked;
		void read();
		void offer();
	}

	/** Leave the card: nothing was written, and what is being read is dropped. */
	function close(): void {
		reading.abort();
		counting++;
		request.value = null;
		readings.value = [];
		failure.value = null;
		folder.value = null;
		count.value = null;
		problem.value = null;
		problemReason.value = null;
		refusal.value = null;
		names.value = "rename";
		existing.value = null;
		phase.value = "reading";
	}

	/** Read every selected folder whole; again after a host was lost. */
	async function read(): Promise<void> {
		const asked = request.value;
		if (asked === null) return;
		reading.abort();
		const mine = new AbortController();
		reading = mine;
		phase.value = "reading";
		failure.value = null;
		const got: Reading[] = asked.entries.map((entry) => ({ entry }));
		const total = readingTotal();
		for (const reading of got) if (reading.entry.kind !== "directory") total.add(reading);
		const waiting = asked.entries.flatMap((entry, at) => (entry.kind === "directory" ? [at] : []));
		const lost: { readonly message: string }[] = [];
		let done = false;
		/** This reading is no longer the one the card waits for. */
		const left = () => reading !== mine || request.value !== asked;
		const next = async (): Promise<void> => {
			for (let at = waiting.shift(); at !== undefined && !done; at = waiting.shift()) {
				const entry = asked.entries[at] as FileEntryView;
				const path = joinPath(asked.dir, entry.name, asked.style);
				const tree = await readHostTree(asked.hostId, path, mine.signal);
				if (left() || done) return;
				const read = { entry, tree };
				got[at] = read;
				total.add(read);
				if (!tree.ok && readingFailure(tree.code) === "stopped") lost.push(tree);
				// Nothing more to learn, no download can be offered: what is still being read is left.
				if (lost.length > 0 || total.isTooMany()) {
					done = true;
					mine.abort();
				}
			}
		};
		await Promise.all(Array.from({ length: FOLDERS_AT_ONCE }, next));
		if (left()) return;
		if (lost[0] !== undefined) {
			failure.value = lost[0];
			phase.value = "lost";
			return;
		}
		readings.value = got;
		phase.value = "ready";
		void recount();
	}

	async function offer(): Promise<void> {
		const asked = request.value;
		if (engine === null) return;
		try {
			const offered = await engine.offerFolder();
			if (request.value !== asked || folder.value !== null) return;
			folder.value = offered;
			if (offered === null) problem.value = "folder";
			else void recount();
		} catch {
			if (request.value === asked && folder.value === null) problem.value = "folder";
		}
	}

	/** "Read again": what was chosen, and the folder to offer when none could be. */
	function readAgain(): void {
		void read();
		if (folder.value === null) void offer();
	}

	/** "Change…": the system's dialog; leaving it changes nothing. */
	async function changeFolder(): Promise<void> {
		const asked = request.value;
		try {
			const chosen = await engine?.chooseFolder();
			if (request.value !== asked || !chosen) return;
			folder.value = chosen;
			void recount();
		} catch {
			if (request.value === asked) problem.value = "folder";
		}
	}

	/** What the destination already holds: asked again for another destination or other names. */
	async function recount(): Promise<void> {
		const mine = ++counting;
		count.value = null;
		existing.value = null;
		const into = folder.value;
		// Without a folder, why there is none stays said.
		if (into !== null) problem.value = null;
		const items = plan.value?.items;
		if (engine === null || into === null || items === undefined || plan.value?.tooMany) return;
		try {
			const found = await engine.count(into.id, items);
			if (mine === counting) count.value = found;
		} catch {
			if (mine === counting) problem.value = "folder";
		}
	}

	function answerNames(answer: "rename" | "skip"): void {
		if (names.value === answer) return;
		names.value = answer;
		void recount();
	}

	/** Start the archive. True once its ticket came and its link was followed: the card is then gone. */
	async function startArchive(asked: DownloadRequest, name: string): Promise<boolean> {
		if (plan.value === null || phase.value !== "ready" || blocked.value !== null) return false;
		phase.value = "starting";
		problem.value = null;
		refusal.value = null;
		const started = await downloadArchive(asked.hostId, name, plan.value);
		if (started.kind === "failed") {
			if (request.value === asked) {
				phase.value = "ready";
				problem.value = "start";
				refusal.value = started;
			}
			return false;
		}
		if (request.value === asked) close();
		return true;
	}

	/** Start it. True once the shell has taken it: the card is then gone. */
	async function start(label: string): Promise<boolean> {
		if (request.value !== null && archive.value !== null) {
			return startArchive(request.value, archive.value);
		}
		const asked = request.value;
		const into = folder.value;
		const counted = count.value;
		const items = plan.value?.items;
		if (
			engine === null ||
			asked === null ||
			into === null ||
			counted === null ||
			items === undefined ||
			phase.value !== "ready" ||
			blocked.value !== null
		) {
			return false;
		}
		phase.value = "starting";
		problem.value = null;
		problemReason.value = null;
		try {
			await engine.start({
				folderId: into.id,
				countId: counted.id,
				hostId: asked.hostId,
				hostLabel: asked.hostLabel,
				channelId: asked.channelId,
				label,
				items,
				existing: existing.value,
			});
		} catch (error) {
			if (request.value !== asked) return false;
			phase.value = "ready";
			const { code, text } = shellRefusal(error);
			// The shell keeps the last counts only: this one is made again, and its question with it.
			if (code === "UNKNOWN_COUNT") void recount();
			else {
				problem.value = "start";
				problemReason.value = code === "NOT_RECORDED" ? text : null;
			}
			return false;
		}
		if (request.value === asked) close();
		return true;
	}

	return {
		request,
		phase,
		failure,
		folder,
		plan,
		taken,
		counted: computed(() => count.value !== null),
		written,
		large,
		longPaths,
		blocked,
		problem,
		problemReason,
		refusal,
		archive,
		names,
		existing,
		open,
		close,
		readAgain,
		changeFolder,
		answerNames,
		start,
	};
});
