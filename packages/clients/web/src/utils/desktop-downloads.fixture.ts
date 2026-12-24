/**
 * The desktop shell's downloads for a spec (#840): what the page asked of them is recorded, and
 * the test says what they answer and what changes.
 */
import type {
	DownloadFolder,
	DownloadNotice,
	DownloadOrder,
	DownloadStartRequest,
	DownloadsEngine,
	DownloadsUpdate,
	ListedDownload,
	ListedItem,
} from "./desktop-downloads.js";
import type { PlanItem, TakenName } from "./download-plan.js";

const NO_COUNTS: ListedDownload["counts"] = {
	waiting: 0,
	asking: 0,
	saved: 0,
	skipped: 0,
	cancelled: 0,
	failed: 0,
	unplaced: 0,
};

/** A file of a plan, waiting unless said otherwise. */
export function listedItem(item: number, over: Partial<ListedItem> = {}): ListedItem {
	return {
		item,
		name: `file-${item}.txt`,
		parent: null,
		kind: "file",
		state: "waiting",
		written: 0,
		total: 100,
		reason: null,
		code: null,
		question: null,
		...over,
	};
}

/** A download as the shell lists it, its counts those of its items unless said otherwise. */
export function listedDownload(
	id: string,
	states: readonly (ListedItem["state"] | Partial<ListedItem>)[],
	over: Partial<ListedDownload> = {},
): ListedDownload {
	const items = states.map((state, index) =>
		listedItem(index, typeof state === "string" ? { state } : state),
	);
	const counts = { ...NO_COUNTS };
	let underWay = 0;
	for (const { state } of items) {
		if (state === "under_way") underWay++;
		// The shell counts a file under way among the waiting ones.
		counts[state === "under_way" ? "waiting" : state]++;
	}
	return {
		id,
		label: `${id}/`,
		hostId: "H",
		hostName: "raspberrypi",
		terminal: "C",
		folder: "C:\\Users\\pi\\Downloads",
		started: 1_000,
		last: Date.parse("2026-12-24T10:00:00Z"),
		status: "running",
		waitsFor: null,
		interruption: null,
		counts,
		underWay,
		written: 40,
		total: 100,
		toFetch: counts.waiting > 0,
		holdsPartial: false,
		items,
		...over,
	};
}

export class ShellDownloads implements DownloadsEngine {
	offered: DownloadFolder | null = { id: "D1", path: "C:\\Users\\pi\\Downloads" };
	file: { folder: DownloadFolder; name: string } | null = null;
	/** What `state` answers. */
	whole: { rev: number; downloads: readonly ListedDownload[] } = { rev: 0, downloads: [] };
	notices: readonly DownloadNotice[] = [];
	/** The next orders are refused with this. */
	refusal: string | null = null;
	readonly started: DownloadStartRequest[] = [];
	readonly orders: [string, DownloadOrder][] = [];
	readonly revealed: string[] = [];
	readonly settings: [number, number][] = [];
	private hear: ((update: DownloadsUpdate) => void) | null = null;
	private rev = 0;

	offerFolder = async (): Promise<DownloadFolder | null> => this.offered;
	chooseFolder = async (): Promise<DownloadFolder | null> => null;
	chooseFile = async (_name: string) => this.file;
	count = async (
		_folderId: string,
		_items: readonly PlanItem[],
	): Promise<{ id: string; taken: readonly TakenName[] }> => ({ id: "N1", taken: [] });
	start = async (request: DownloadStartRequest): Promise<void> => {
		this.started.push(request);
	};
	follow = async (hear: (update: DownloadsUpdate) => void) => {
		this.hear = hear;
		return () => {
			this.hear = null;
		};
	};
	state = async () => this.whole;
	order = async (id: string, order: DownloadOrder): Promise<void> => {
		if (this.refusal !== null) throw this.refusal;
		this.orders.push([id, order]);
	};
	reveal = async (id: string): Promise<void> => {
		this.revealed.push(id);
	};
	takeNotices = async () => {
		const notices = this.notices;
		this.notices = [];
		return notices;
	};
	setSettings = async (maxConcurrent: number, keepDays: number): Promise<void> => {
		this.settings.push([maxConcurrent, keepDays]);
	};

	/** The shell says what changed. */
	say(downloads: readonly ListedDownload[], over: Partial<DownloadsUpdate> = {}): void {
		this.rev = over.rev ?? Math.max(this.rev, this.whole.rev) + 1;
		this.hear?.({ removed: [], notices: false, ...over, downloads, rev: this.rev });
	}
}
