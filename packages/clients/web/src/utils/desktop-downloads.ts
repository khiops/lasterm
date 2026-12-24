/**
 * The desktop shell's downloads as the page asks them (#840): the shell writes the files, holds
 * the state and every local path; the page names a destination by the id the shell gave it.
 */
import { type DesktopBridge, tauriBridge } from "./desktop-uploads.js";
import type { ExistingAnswer, PlanItem, TakenName } from "./download-plan.js";

const CHANGED_EVENT = "downloads-changed";

/** A folder of this computer the shell offers or the person chose. */
export interface DownloadFolder {
	readonly id: string;
	/** Its full path, to show. */
	readonly path: string;
}

export interface DownloadStartRequest {
	readonly folderId: string;
	/** The count the answer was given on: Replace covers the files it found, and no other. Null
	 *  for a save dialog, which asked its own question. */
	readonly countId: string | null;
	readonly hostId: string;
	readonly hostLabel: string;
	readonly channelId: string;
	readonly label: string;
	readonly items: readonly PlanItem[];
	/** Null when nothing was there: a name taken since is asked about. */
	readonly existing: ExistingAnswer | null;
}

/** Why a download waits for a click. */
export type DownloadInterruption = "closed" | "folder_missing" | "not_placed" | "not_recorded";

/** What of an item the shell says. */
export interface ListedItem {
	/** Its place in the plan. */
	readonly item: number;
	/** The name it has here. */
	readonly name: string;
	/** The folder that holds it, by its place in the plan; null for the destination. */
	readonly parent: number | null;
	readonly kind: "file" | "directory";
	readonly state: "waiting" | "under_way" | "asking" | "saved" | "skipped" | "cancelled" | "failed";
	readonly written: number;
	readonly total: number | null;
	readonly reason: string | null;
	readonly code: string | null;
	/** For one whose name is taken: an answer names the question it was given to. */
	readonly question: {
		readonly number: number;
		readonly size: number | null;
		/** Milliseconds since the epoch. */
		readonly modified: number | null;
		readonly canReplace: boolean;
	} | null;
}

/** A download as the shell lists it. */
export interface ListedDownload {
	readonly id: string;
	readonly label: string;
	readonly hostId: string;
	/** The host's name when it started. */
	readonly hostName: string;
	/** The terminal it was started from. */
	readonly terminal: string;
	/** The destination, to show. */
	readonly folder: string;
	/** Milliseconds since the epoch, as `last`: the last byte received or order given. */
	readonly started: number;
	readonly last: number;
	readonly status:
		| "running"
		| "waiting"
		| "asking"
		| "pausing"
		| "paused"
		| "interrupted"
		| "ended";
	readonly waitsFor: "hub" | "token" | "host" | "file_transfer" | null;
	readonly interruption: DownloadInterruption | null;
	/** Files and folders by state; `unplaced` are failed ones, whole, without their names. */
	readonly counts: Readonly<
		Record<"waiting" | "asking" | "saved" | "skipped" | "cancelled" | "failed" | "unplaced", number>
	>;
	readonly underWay: number;
	readonly written: number;
	readonly total: number;
	/** Something is still to fetch: its host is needed. */
	readonly toFetch: boolean;
	/** Dismissing it removes a file fetched whole. */
	readonly holdsPartial: boolean;
	/** All of them in the whole state, the changed ones in an update. */
	readonly items: readonly ListedItem[];
}

/** An update whose `rev` is not above the whole state's is already in it. */
export interface DownloadsState {
	readonly rev: number;
	readonly downloads: readonly ListedDownload[];
}

export interface DownloadsUpdate extends DownloadsState {
	readonly removed: readonly string[];
	/** Partial files could not be removed: `takeNotices` names them, once. */
	readonly notices: boolean;
}

export interface DownloadNotice {
	readonly label: string;
	readonly folder: string;
	readonly partials: readonly string[];
}

export type DownloadAnswer = "replace" | "keep_both" | "skip";

/** `items` null is every item. */
export type DownloadOrder =
	| { readonly order: "pause" | "pause_now" | "resume" | "dismiss" | "discard" }
	| { readonly order: "retry" | "cancel"; readonly items: readonly number[] | null }
	| {
			readonly order: "answer";
			readonly questions: readonly { readonly item: number; readonly question: number }[];
			readonly answer: DownloadAnswer;
	  };

export interface DownloadsEngine {
	/** The last folder used, or the system's Downloads; null when neither is there. */
	offerFolder(): Promise<DownloadFolder | null>;
	/** The system's dialog; null when it was left. */
	chooseFolder(): Promise<DownloadFolder | null>;
	/** The save dialog of one file: the name it takes there; null when it was left. */
	chooseFile(
		name: string,
	): Promise<{ readonly folder: DownloadFolder; readonly name: string } | null>;
	/** Which of the items have their name taken in the folder. */
	count(
		folderId: string,
		items: readonly PlanItem[],
	): Promise<{ readonly id: string; readonly taken: readonly TakenName[] }>;
	start(request: DownloadStartRequest): Promise<void>;
	/** Hear every change; resolved once they come, so that none is missed after the whole state. */
	follow(hear: (update: DownloadsUpdate) => void): Promise<() => void>;
	state(): Promise<DownloadsState>;
	order(id: string, order: DownloadOrder): Promise<void>;
	/** Its file selected in its folder when it was one file; its destination otherwise. */
	reveal(id: string): Promise<void>;
	takeNotices(): Promise<readonly DownloadNotice[]>;
	setSettings(maxConcurrent: number, keepDays: number): Promise<void>;
}

/** A refusal of the shell, `CODE: its words`; no code for anything else that failed. */
export function shellRefusal(error: unknown): {
	readonly code: string | null;
	readonly text: string;
} {
	const said = error instanceof Error ? error.message : String(error);
	const [, code, text] = /^([A-Z_]+): (.*)$/s.exec(said) ?? [];
	return { code: code ?? null, text: text ?? said };
}

/** The shell's words, `under_way`, as this page's, `underWay`; the values stay. */
function fromShell<T>(value: unknown): T {
	if (Array.isArray(value)) return value.map((one) => fromShell(one)) as T;
	if (value === null || typeof value !== "object") return value as T;
	return Object.fromEntries(
		Object.entries(value).map(([key, one]) => [
			key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
			fromShell(one),
		]),
	) as T;
}

interface ShellFolder {
	readonly folder_id: string;
	readonly display: string;
}

function folderFrom(folder: ShellFolder): DownloadFolder {
	return { id: folder.folder_id, path: folder.display };
}

/** The plan as the shell takes it: each item names its folder by its place, and its path there. */
function shellItems(items: readonly PlanItem[]): unknown[] {
	const folders = new Map<string, number>();
	return items.map((item, index) => {
		if (item.kind === "folder") folders.set(item.path, index);
		const slash = item.path.lastIndexOf("/");
		return {
			name: item.path.slice(slash + 1),
			parent: slash === -1 ? null : (folders.get(item.path.slice(0, slash)) ?? null),
			kind: item.kind === "folder" ? "directory" : "file",
			source: item.source,
			size: item.size,
		};
	});
}

/** The shell's commands. */
export function downloadsEngine(
	bridgeOf: () => Promise<DesktopBridge> = tauriBridge,
): DownloadsEngine {
	const invoke = async (command: string, args?: Record<string, unknown>) =>
		(await bridgeOf()).invoke(command, args);
	return {
		async offerFolder() {
			const folder = (await invoke("download_destination")) as ShellFolder | null;
			return folder === null ? null : folderFrom(folder);
		},
		async chooseFolder() {
			const folder = (await invoke("pick_download_folder")) as ShellFolder | null;
			return folder === null ? null : folderFrom(folder);
		},
		async chooseFile(name) {
			const file = (await invoke("pick_download_file", { name })) as
				| (ShellFolder & { readonly name: string })
				| null;
			return file === null ? null : { folder: folderFrom(file), name: file.name };
		},
		async count(folderId, items) {
			const count = (await invoke("count_download", {
				folderId,
				items: shellItems(items),
			})) as { count_id: string; existing: number[]; other_kind: number[] };
			return {
				id: count.count_id,
				taken: [
					...count.existing.map((index): TakenName => ({ index, by: "file" })),
					...count.other_kind.map((index): TakenName => ({ index, by: "other-kind" })),
				],
			};
		},
		async start(request) {
			const { existing } = request;
			await invoke("start_host_download", {
				request: {
					folder_id: request.folderId,
					label: request.label,
					host_id: request.hostId,
					host_name: request.hostLabel,
					terminal: request.channelId,
					items: shellItems(request.items),
					count_id: request.countId,
					existing:
						existing === null || existing === "ask"
							? null
							: existing === "keep-both"
								? "keep_both"
								: existing,
				},
			});
		},
		async follow(hear) {
			return (await bridgeOf()).listen(CHANGED_EVENT, (payload) => hear(fromShell(payload)));
		},
		async state() {
			return fromShell(await invoke("downloads_state"));
		},
		async order(id, order) {
			await invoke("order_download", { id, order });
		},
		async reveal(id) {
			await invoke("reveal_download", { id });
		},
		async takeNotices() {
			return fromShell(await invoke("take_download_notices"));
		},
		async setSettings(maxConcurrent, keepDays) {
			await invoke("set_download_settings", { maxConcurrent, keepDays });
		},
	};
}
