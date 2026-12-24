/**
 * The card a download of several entries starts from (#840): what it lists of the folders it
 * reads, the answers it waits for, and that nothing starts before its button. The hub's tree and
 * the desktop shell are the only doubles.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { type DownloadRequest, useDownloadCardStore } from "../../stores/download-card.js";
import { ShellDownloads } from "../../utils/desktop-downloads.fixture.js";
import type { DownloadFolder } from "../../utils/desktop-downloads.js";
import type { PlanItem, TakenName } from "../../utils/download-plan.js";
import type { FileEntryView } from "../../utils/files-panel.js";
import type { FilesAnswer, FolderTree, TreeEntry } from "../../utils/host-files.js";
import DownloadCard from "./DownloadCard.vue";

const mocks = vi.hoisted(() => ({
	readHostTree:
		vi.fn<
			(hostId: string, path: string, signal: AbortSignal) => Promise<FilesAnswer<FolderTree>>
		>(),
}));
vi.mock("../../utils/host-files.js", () => ({ readHostTree: mocks.readHostTree }));

const DOWNLOADS: DownloadFolder = { id: "D1", path: "C:\\Users\\pi\\Downloads" };
const OTHER: DownloadFolder = { id: "D2", path: "D:\\Backup" };

type Counted = { id: string; taken: readonly TakenName[] };

class Shell extends ShellDownloads {
	override offered = DOWNLOADS;
	readonly counts: {
		folder: string;
		paths: string[];
		answer: (taken: readonly TakenName[]) => void;
	}[] = [];
	/** What each count answers at once; null leaves it to the test. */
	taken: readonly TakenName[] | null = [];
	override chooseFolder = async (): Promise<DownloadFolder | null> => OTHER;
	override count = (folder: string, items: readonly PlanItem[]): Promise<Counted> =>
		new Promise((resolve) => {
			const id = `count-${this.counts.length + 1}`;
			const answer = (taken: readonly TakenName[]) => resolve({ id, taken });
			this.counts.push({ folder, paths: items.map((item) => item.path), answer });
			if (this.taken !== null) answer(this.taken);
		});
}

const entry = (name: string, kind: FileEntryView["kind"], size: number | null = null) =>
	({
		name,
		kind,
		size,
		mtime: null,
		mode: null,
		attributes: null,
		owner: null,
		group: null,
	}) satisfies FileEntryView;
const file = (name: string, size = 10) => entry(name, "file", size);
const folder = (name: string) => entry(name, "directory");

const many = (count: number, make: (index: number) => TreeEntry): TreeEntry[] =>
	Array.from({ length: count }, (_, index) => make(index));

let app: App | null = null;
let root: HTMLElement;
let shell: Shell;
let trees: Record<string, TreeEntry[] | string>;

async function settle(): Promise<void> {
	for (let i = 0; i < 12; i++) {
		await Promise.resolve();
		await nextTick();
	}
}

async function open(
	entries: FileEntryView[],
	over: Partial<DownloadRequest> = {},
): Promise<ReturnType<typeof useDownloadCardStore>> {
	const store = useDownloadCardStore();
	store.open(
		{
			channelId: "C",
			hostId: "H",
			hostLabel: "raspberrypi",
			dir: "/srv/app",
			style: "posix",
			entries,
			cutShort: false,
			windows: true,
			...over,
		},
		shell,
	);
	await settle();
	return store;
}

const card = (): HTMLElement | null => root.querySelector('[role="dialog"]');
const text = (): string => (card()?.textContent ?? "").replace(/\s+/g, " ").trim();
const listed = (): string[] =>
	[...root.querySelectorAll(".download-names li")].map((el) => el.textContent?.trim() ?? "");
const startButton = (): HTMLButtonElement =>
	root.querySelector("[data-download-start]") as HTMLButtonElement;
const button = (label: string): HTMLButtonElement | undefined =>
	[...root.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
const reason = (): string | null =>
	root
		.querySelector(`#${CSS.escape(startButton().getAttribute("aria-describedby") ?? "none")}`)
		?.textContent?.trim() ?? null;
const radio = (label: string): HTMLInputElement =>
	[...root.querySelectorAll("label")]
		.find((el) => el.textContent?.trim() === label)
		?.querySelector("input") as HTMLInputElement;
async function choose(label: string): Promise<void> {
	radio(label).click();
	await settle();
}

beforeEach(() => {
	setActivePinia(createPinia());
	shell = new Shell();
	trees = {};
	mocks.readHostTree.mockReset();
	mocks.readHostTree.mockImplementation(async (_host, path) => {
		const tree = trees[path];
		if (typeof tree === "string") return { ok: false, code: tree, message: `refused: ${tree}` };
		return { ok: true, value: { entries: tree ?? [] } };
	});
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(DownloadCard) });
	app.mount(root);
});

afterEach(() => {
	app?.unmount();
	app = null;
	root.remove();
});

describe("waits for an answer about existing files", () => {
	const TAKEN: TakenName[] = [{ index: 0, by: "file" }];
	const ASK_FIRST = "Choose what to do with what already exists first.";

	it.each([
		["Replace", "replace"],
		["Keep both", "keep-both"],
		["Skip", "skip"],
		["Ask for each", "ask"],
	])("nothing preset, and %s enables the button", async (label, answer) => {
		shell.taken = TAKEN;
		await open([file("a.txt"), file("b.txt")]);
		expect(text()).toContain("1 file already exists there");
		expect(root.querySelectorAll("input:checked")).toHaveLength(0);
		expect(startButton().disabled).toBe(true);
		expect(reason()).toBe(ASK_FIRST);
		await choose(label);
		expect(startButton().disabled).toBe(false);
		expect(reason()).toBeNull();
		// The question and its answer stay on the card.
		expect(text()).toContain("1 file already exists there");
		expect(radio(label).checked).toBe(true);
		startButton().click();
		await settle();
		expect(shell.started).toHaveLength(1);
		expect(shell.started[0]).toMatchObject({
			folderId: "D1",
			countId: "count-1",
			existing: answer,
		});
		expect(card()).toBeNull();
	});

	it("another destination counts again, and the late count of the first is ignored", async () => {
		shell.taken = TAKEN;
		await open([file("a.txt"), file("b.txt")]);
		await choose("Replace");
		shell.taken = null;
		button("Change…")?.click();
		await settle();
		expect(text()).toContain("D:\\Backup");
		expect(startButton().disabled).toBe(true);
		expect(reason()).toBe("Checking what already exists there…");
		shell.chooseFolder = async () => DOWNLOADS;
		button("Change…")?.click();
		await settle();
		expect(shell.counts.map((count) => count.folder)).toEqual(["D1", "D2", "D1"]);
		// In reverse order: the one shown, then the one left.
		shell.counts[2]?.answer([{ index: 1, by: "file" }]);
		await settle();
		shell.counts[1]?.answer([]);
		await settle();
		expect(text()).toContain("1 file already exists there");
		expect(root.querySelectorAll("input:checked")).toHaveLength(0);
		expect(startButton().disabled).toBe(true);
		await choose("Skip");
		startButton().click();
		await settle();
		expect(shell.started[0]).toMatchObject({ folderId: "D1", countId: "count-3" });
	});

	it("another answer about names counts again, clears the answer, and ignores the earlier count", async () => {
		shell.taken = null;
		await open([file("a:b"), file("c.txt")]);
		await choose("Skip them");
		expect(shell.counts.map((count) => count.paths)).toEqual([["a_b", "c.txt"], ["c.txt"]]);
		shell.counts[1]?.answer(TAKEN);
		await settle();
		await choose("Replace");
		expect(startButton().disabled).toBe(false);
		shell.counts[0]?.answer([]);
		await settle();
		expect(text()).toContain("1 file already exists there");
		await choose("Rename as shown");
		expect(startButton().disabled).toBe(true);
		shell.counts[2]?.answer(TAKEN);
		await settle();
		expect(radio("Replace").checked).toBe(false);
		expect(reason()).toBe(ASK_FIRST);
	});

	it("starts with the count of the names shown, whatever comes late of the earlier ones", async () => {
		shell.taken = null;
		await open([file("a:b"), file("c.txt")]);
		await choose("Skip them");
		shell.counts[1]?.answer([]);
		await settle();
		shell.counts[0]?.answer([]);
		await settle();
		startButton().click();
		await settle();
		expect(shell.started[0]).toMatchObject({ countId: "count-2", existing: null });
	});

	it("says what is left once names are skipped, warnings included", async () => {
		shell.taken = [{ index: 1, by: "other-kind" }];
		trees["/srv/app/big"] = [
			{ relPath: "n".repeat(240), kind: "file", size: 10_737_418_241 },
			{ relPath: ".env", kind: "file", size: 5 },
		];
		await open([file("a.txt", 1024), folder("big")]);
		expect(text()).toContain("3 files, 1 folder, 10 GB, including 1 hidden");
		expect(text()).toContain("This is a large download: 3 files, 10 GB.");
		expect(text()).toContain("Some paths are longer than 259 characters");
		await choose("Skip");
		expect(text()).toContain("1 file, 1 KB");
		expect(text()).not.toContain("hidden");
		expect(text()).not.toContain("This is a large download");
		expect(text()).not.toContain("Some paths are longer than 259 characters");
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
	});

	it("a name taken by a folder raises the question, and Replace says it will be asked", async () => {
		shell.taken = [{ index: 1, by: "other-kind" }];
		await open([file("a.txt"), file("b.txt")]);
		expect(text()).toContain("1 name is already used there by a folder, a file or a link");
		expect(listed()).toEqual(["b.txt"]);
		expect(startButton().disabled).toBe(true);
		const later = "These cannot be replaced: Transfers will ask you about each one.";
		expect(text()).not.toContain(later);
		await choose("Keep both");
		expect(text()).not.toContain(later);
		await choose("Replace");
		expect(text()).toContain(later);
		await choose("Skip");
		expect(text()).not.toContain(later);
		await choose("Ask for each");
		expect(text()).toContain(later);
	});

	it("a start the shell refuses keeps the card, and says so", async () => {
		shell.start = async () => {
			throw new Error("no room");
		};
		await open([file("a.txt"), file("b.txt")]);
		startButton().click();
		await settle();
		expect(text()).toContain("The download could not start. Try again.");
		expect(text()).not.toContain("no room");
		expect(startButton().disabled).toBe(false);
	});

	it("a start that cannot be recorded says why", async () => {
		shell.start = async () => {
			throw "NOT_RECORDED: The disk is full";
		};
		await open([file("a.txt"), file("b.txt")]);
		startButton().click();
		await settle();
		expect(text()).toContain("The download could not start. Try again. The disk is full");
	});

	it("a count the shell no longer has is made again, and its question asked again", async () => {
		const start = shell.start;
		shell.taken = TAKEN;
		shell.start = async () => {
			throw "UNKNOWN_COUNT: what is there was not counted for this folder";
		};
		await open([file("a.txt"), file("b.txt")]);
		await choose("Replace");
		startButton().click();
		await settle();
		expect(text()).not.toContain("could not start");
		expect(reason()).toBe(ASK_FIRST);
		shell.start = start;
		await choose("Keep both");
		startButton().click();
		await settle();
		expect(shell.started[0]).toMatchObject({ countId: "count-2", existing: "keep-both" });
	});
});

describe("names Windows cannot hold", () => {
	const HARD: FileEntryView[] = [
		file("app:1.log"),
		file("CON.txt"),
		file("trail."),
		file("A"),
		file("a"),
		file("x:y"),
		file("x_y"),
	];

	it("lists them with names all different, renaming preset", async () => {
		await open(HARD);
		expect(text()).toContain("Windows cannot store 5 names");
		expect(listed()).toEqual([
			"app:1.log → app_1.log",
			"CON.txt → CON_.txt",
			"trail. → trail",
			"a → a (2)",
			"x:y → x_y (2)",
		]);
		expect(radio("Rename as shown").checked).toBe(true);
		startButton().click();
		await settle();
		expect(shell.started[0]?.items.map((item) => [item.source, item.path])).toEqual([
			["/srv/app/app:1.log", "app_1.log"],
			["/srv/app/CON.txt", "CON_.txt"],
			["/srv/app/trail.", "trail"],
			["/srv/app/A", "A"],
			["/srv/app/a", "a (2)"],
			["/srv/app/x:y", "x_y (2)"],
			["/srv/app/x_y", "x_y"],
		]);
	});

	it("Skip leaves out a folder with its content", async () => {
		trees["/srv/app/logs:old"] = [
			{ relPath: "sub", kind: "directory", size: null },
			{ relPath: "sub/deep.log", kind: "file", size: 1 },
		];
		await open([folder("logs:old"), file("keep.txt")]);
		expect(startButton().textContent?.trim()).toBe("Download 2 files");
		await choose("Skip them");
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
		startButton().click();
		await settle();
		expect(shell.started[0]?.items.map((item) => item.path)).toEqual(["keep.txt"]);
	});

	it("asks nothing where the machine is not Windows", async () => {
		await open(HARD, { windows: false });
		expect(text()).not.toContain("Windows cannot store");
		startButton().click();
		await settle();
		expect(shell.started[0]?.items.map((item) => item.path)).toEqual([
			"app:1.log",
			"CON.txt",
			"trail.",
			"A",
			"a",
			"x:y",
			"x_y",
		]);
	});
});

describe("says what will be missing", () => {
	it("lists links, unreadable entries and the rest, and counts hidden names", async () => {
		trees["/srv/app/www"] = [
			{ relPath: ".env", kind: "file", size: 1024 },
			{ relPath: "current", kind: "link", size: null },
			{ relPath: "secret", kind: "unreadable", size: null, code: "PERMISSION_DENIED" },
			{ relPath: "run.sock", kind: "other", size: null },
		];
		trees["/srv/app/private"] = "PERMISSION_DENIED";
		await open([folder("www"), folder("private"), entry("latest", "symlink")]);
		expect(text()).toContain("1 file, 1 folder, 1 KB, including 1 hidden");
		expect(text()).toContain("2 links will be left out. Links are not followed.");
		expect(text()).toContain("2 items could not be read and will be left out");
		expect(text()).toContain("1 item that is neither a file nor a folder will be left out");
		expect(listed()).toEqual([
			"www/current",
			"latest",
			"www/secret — Permission denied",
			"private — Permission denied",
			"www/run.sock",
		]);
		expect(startButton().disabled).toBe(false);
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
	});

	it("leaves out a folder whose path the host cannot take, and offers the rest", async () => {
		trees["/srv/app/deep"] = "VALIDATION_ERROR";
		await open([folder("deep"), file("a.txt")]);
		expect(listed()).toEqual(["deep"]);
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
	});

	it("says that a listing cut short leaves the rest out, and how to take everything", async () => {
		await open([file("a.txt"), file("b.txt")], { cutShort: true });
		expect(text()).toContain(
			"The panel shows only part of this folder: the rest is not included. To take everything, select the folder itself.",
		);
	});

	it("shows every name of a long list on request", async () => {
		trees["/srv/app/www"] = many(23, (index) => ({
			relPath: `l${index}`,
			kind: "link",
			size: null,
		}));
		await open([folder("www"), file("a.txt")]);
		expect(listed()).toHaveLength(21);
		button("3 more")?.click();
		await settle();
		expect(listed()).toHaveLength(23);
	});

	it.each([
		// "C:\Users\pi\Downloads" is 21 characters; a separator, then the name.
		[237, false],
		[238, true],
	])("a name of %i characters in Downloads: long path %s", async (length, long) => {
		await open([file("n".repeat(length)), file("b")]);
		const warning = "Some paths are longer than 259 characters";
		expect(text().includes(warning)).toBe(long);
	});

	it("counts the name Keep both gives in the length of a path, of a folder too", async () => {
		const warning = "Some paths are longer than 259 characters";
		shell.taken = [{ index: 0, by: "other-kind" }];
		trees["/srv/app/d"] = [{ relPath: "n".repeat(233), kind: "file", size: 1 }];
		// 21 characters, a separator, "d", a separator and the name: 257, and 261 in "d (2)".
		await open([folder("d")]);
		expect(text()).not.toContain(warning);
		await choose("Keep both");
		expect(text()).toContain(warning);
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
	});

	it.each([
		// "D:\\" ends with its own separator: 3 characters, then "d", a separator and the name.
		[254, false],
		[255, true],
	])("a name of %i characters on a drive's root: long path %s", async (length, long) => {
		trees["/srv/app/d"] = [{ relPath: "n".repeat(length), kind: "file", size: 1 }];
		shell.offerFolder = async () => ({ id: "D2", path: "D:\\" });
		await open([folder("d")]);
		expect(text().includes("Some paths are longer than 259 characters")).toBe(long);
	});

	it.each([
		["10,000 files", 10_000, 0, false],
		["10,001 files", 10_001, 0, true],
		["10 GB", 1, 10_737_418_240, false],
		["more than 10 GB", 1, 10_737_418_241, true],
	])("a large download: %s", async (_name, count, bytes, large) => {
		trees["/srv/app/big"] = many(count, (index) => ({
			relPath: `f${index}`,
			kind: "file",
			size: bytes,
		}));
		await open([folder("big")]);
		expect(text().includes("This is a large download")).toBe(large);
	});

	it.each<[string, Record<string, TreeEntry[] | string>]>([
		[
			"two folders of 60,000 files",
			{
				one: many(60_000, (index) => ({ relPath: `f${index}`, kind: "file", size: 0 })),
				two: many(60_000, (index) => ({ relPath: `f${index}`, kind: "file", size: 0 })),
			},
		],
		["one the host refuses for its size", { one: "TOO_MANY_ITEMS", two: [] }],
		[
			"two of 100,001 links",
			{
				one: many(100_001, (index) => ({ relPath: `l${index}`, kind: "link", size: null })),
				two: many(100_001, (index) => ({ relPath: `l${index}`, kind: "link", size: null })),
			},
		],
	])("refuses more than one download takes: %s", async (_name, held) => {
		trees = { "/srv/app/one": held.one ?? [], "/srv/app/two": held.two ?? [] };
		await open([folder("one"), folder("two")]);
		expect(text()).toContain("This is more than one download can take (100,000 files, or 200,000");
		expect(startButton()).toBeNull();
		expect(button("Close")).toBeDefined();
	});

	it("takes exactly 100,000 files, and exactly 200,000 entries", async () => {
		trees["/srv/app/big"] = many(100_000, (index) => ({
			relPath: `f${index}`,
			kind: "file",
			size: 0,
		}));
		await open([folder("big")]);
		expect(startButton().textContent?.trim()).toBe("Download 100,000 files");
		expect(startButton().disabled).toBe(false);
		await open([folder("big"), file("a.txt")]);
		expect(startButton()).toBeNull();
		// The selected folder counts among the entries, and so does the file.
		trees["/srv/app/big"] = many(199_998, (index) => ({
			relPath: `l${index}`,
			kind: "link",
			size: null,
		}));
		await open([folder("big"), file("a.txt")]);
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
		expect(startButton().disabled).toBe(false);
		await open([folder("big"), file("a.txt"), file("b.txt")]);
		expect(startButton()).toBeNull();
	});

	it("puts each folder's content under it, whichever is read first", async () => {
		const reads = new Map<string, (entries: TreeEntry[]) => void>();
		mocks.readHostTree.mockImplementation(
			(_host, path) =>
				new Promise((resolve) =>
					reads.set(path, (entries) => resolve({ ok: true, value: { entries } })),
				),
		);
		await open([folder("one"), folder("two")]);
		reads.get("/srv/app/two")?.([{ relPath: "b", kind: "file", size: 1 }]);
		await settle();
		reads.get("/srv/app/one")?.([{ relPath: "a", kind: "file", size: 1 }]);
		await settle();
		startButton().click();
		await settle();
		expect(shell.started[0]?.items.map(({ source, path }) => [source, path])).toEqual([
			["/srv/app/one", "one"],
			["/srv/app/one/a", "one/a"],
			["/srv/app/two", "two"],
			["/srv/app/two/b", "two/b"],
		]);
	});

	it("an empty folder alone can be downloaded", async () => {
		await open([folder("empty")]);
		expect(startButton().textContent?.trim()).toBe("Download 1 folder");
		startButton().click();
		await settle();
		expect(shell.started[0]?.items).toEqual([
			{ source: "/srv/app/empty", path: "empty", kind: "folder", size: null },
		]);
		expect(card()).toBeNull();
	});

	it("one unreadable folder alone cannot", async () => {
		trees["/srv/app/private"] = "PERMISSION_DENIED";
		await open([folder("private")]);
		expect(startButton().disabled).toBe(true);
		expect(reason()).toBe("Nothing in this selection can be downloaded.");
	});

	it("nor can a selection skipped whole", async () => {
		shell.taken = [{ index: 0, by: "file" }];
		await open([file("a.txt")]);
		await choose("Skip");
		expect(startButton().disabled).toBe(true);
		expect(reason()).toBe("Everything is skipped: nothing is left to download.");
	});

	it("the host lost during one of two readings offers only to read again", async () => {
		trees["/srv/app/one"] = [{ relPath: "a", kind: "file", size: 1 }];
		trees["/srv/app/two"] = "HOST_NOT_CONNECTED";
		await open([folder("one"), folder("two")]);
		expect(text()).toContain("The folders could not all be read.");
		expect(startButton()).toBeNull();
		trees["/srv/app/two"] = [];
		button("Read again")?.focus();
		button("Read again")?.click();
		await settle();
		// The button is gone: the keyboard stays in the card, on no other button.
		expect(card()?.contains(document.activeElement)).toBe(true);
		expect(document.activeElement?.tagName).toBe("DIV");
		expect(startButton().textContent?.trim()).toBe("Download 1 file");
	});

	it("asks again for the folder to offer with Read again, and says when there is none", async () => {
		const problem = "This folder cannot be used. Choose another one.";
		trees["/srv/app/one"] = "HOST_NOT_CONNECTED";
		shell.offerFolder = async () => null;
		await open([folder("one")]);
		trees["/srv/app/one"] = [{ relPath: "a", kind: "file", size: 1 }];
		button("Read again")?.click();
		await settle();
		expect(text()).toContain(problem);
		// Read again after another loss, once the folder can be offered.
		useDownloadCardStore().close();
		trees["/srv/app/one"] = "HOST_NOT_CONNECTED";
		await open([folder("one")]);
		trees["/srv/app/one"] = [{ relPath: "a", kind: "file", size: 1 }];
		shell.offerFolder = async () => ({ id: "D1", path: "C:\\Users\\pi\\Downloads" });
		button("Read again")?.click();
		await settle();
		expect(startButton().disabled).toBe(false);
		expect(text()).not.toContain(problem);
	});

	it("says that the host is lost without waiting for the other reading", async () => {
		const left: AbortSignal[] = [];
		mocks.readHostTree.mockImplementation((_host, path, signal) => {
			if (path === "/srv/app/two")
				return Promise.resolve({ ok: false, code: "HOST_NOT_CONNECTED", message: "gone" });
			left.push(signal);
			return new Promise((end) =>
				signal.addEventListener("abort", () => end({ ok: false, code: "X", message: "left" })),
			);
		});
		await open([folder("one"), folder("two")]);
		expect(left[0]?.aborted).toBe(true);
		expect(button("Read again")).toBeDefined();
	});

	it("takes the keyboard when it opens, and says that it reads", async () => {
		mocks.readHostTree.mockImplementation(() => new Promise(() => {}));
		await open([folder("slow")]);
		expect(document.activeElement).toBe(card());
		const title = document.getElementById(card()?.getAttribute("aria-labelledby") ?? "none");
		expect(title?.textContent).toContain("Download slow from raspberrypi");
		expect(root.querySelector('[role="status"]')?.textContent).toBe("Reading the folders…");
	});

	it("takes nothing of what was asked for a card left since", async () => {
		const reads: ((entries: TreeEntry[]) => void)[] = [];
		mocks.readHostTree.mockImplementation(
			() =>
				new Promise((resolve) =>
					reads.push((entries) => resolve({ ok: true, value: { entries } })),
				),
		);
		const offers: ((folder: DownloadFolder) => void)[] = [];
		shell.offerFolder = () => new Promise((resolve) => offers.push(resolve));
		const store = await open([folder("first")]);
		store.close();
		await open([folder("second")]);
		reads[0]?.([{ relPath: "old.txt", kind: "file", size: 1 }]);
		offers[0]?.(OTHER);
		await settle();
		expect(text()).toContain("Reading the folders…");
		reads[1]?.([]);
		offers[1]?.(DOWNLOADS);
		await settle();
		expect(text()).toContain(DOWNLOADS.path);
		expect(shell.counts.map(({ folder, paths }) => [folder, paths])).toEqual([["D1", ["second"]]]);
	});

	it.each(["Cancel", "Esc"])("%s starts nothing, while the folders are read too", async (how) => {
		const signals: AbortSignal[] = [];
		mocks.readHostTree.mockImplementation((_host, _path, signal) => {
			signals.push(signal);
			return new Promise(() => {});
		});
		const leave = async () => {
			if (how === "Cancel") button("Cancel")?.click();
			else {
				(document.activeElement as HTMLElement).dispatchEvent(
					new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
				);
			}
			await settle();
		};
		await open([folder("slow")]);
		expect(text()).toContain("Reading the folders…");
		await leave();
		expect(card()).toBeNull();
		expect(signals.map((signal) => signal.aborted)).toEqual([true]);
		await open([file("a.txt"), file("b.txt")]);
		await leave();
		expect(card()).toBeNull();
		expect(shell.started).toEqual([]);
	});
});
