/**
 * The card a download of several entries starts from (#840): what it lists of the folders it
 * reads, the answers it waits for, and that nothing starts before its button. The hub's tree and
 * the desktop shell are the only doubles.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAuthStore } from "../../stores/auth.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { type DownloadRequest, useDownloadCardStore } from "../../stores/download-card.js";
import { useToastStore } from "../../stores/toast.js";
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
			archive: false,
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

/** The buttons at the card's foot, in order: their words, whether main, whether they can be pressed. */
const foot = () =>
	[...root.querySelectorAll<HTMLButtonElement>(".files-question__buttons button")].map((el) => [
		el.textContent?.trim(),
		/app-button--(main|quiet|danger)/.exec(el.className)?.[1] ?? "ordinary",
		el.disabled ? "disabled" : "enabled",
	]);

describe("the card's buttons (#1378)", () => {
	/** The person types elsewhere. */
	function typing(): HTMLInputElement {
		const elsewhere = document.createElement("input");
		root.append(elsewhere);
		elsewhere.focus();
		return elsewhere;
	}

	it("Cancel alone while it reads, then Cancel and the download, the keyboard left alone", async () => {
		let give = (_: FilesAnswer<FolderTree>) => {};
		mocks.readHostTree.mockReturnValue(new Promise((resolve) => (give = resolve)));
		await open([folder("www")]);
		expect(foot()).toEqual([["Cancel", "ordinary", "enabled"]]);
		expect(button("Change…")).toBeUndefined();
		expect(document.activeElement).toBe(card());
		const elsewhere = typing();
		give({ ok: true, value: { entries: [] } });
		await settle();
		expect(foot()).toEqual([
			["Cancel", "ordinary", "enabled"],
			["Download 1 folder", "main", "enabled"],
		]);
		expect(document.activeElement).toBe(elsewhere);
	});

	it("both disabled while it starts, and Change… with them, which is beside the destination", async () => {
		let started = () => {};
		shell.start = () => new Promise<void>((resolve) => (started = resolve));
		await open([file("a.txt"), file("b.txt")]);
		const change = button("Change…") as HTMLButtonElement;
		expect(change.closest(".files-question__to")?.textContent).toContain(DOWNLOADS.path);
		expect(change.disabled).toBe(false);
		startButton().click();
		await settle();
		expect(foot()).toEqual([
			["Cancel", "ordinary", "disabled"],
			["Download 2 files", "main", "disabled"],
		]);
		expect(change.disabled).toBe(true);
		started();
		await settle();
		expect(card()).toBeNull();
	});

	it.each([
		["HOST_NOT_CONNECTED", ["Cancel", "Read again"]],
		["TOO_MANY_ITEMS", ["Close"]],
	])("a reading that ends with %s leaves the keyboard where it is", async (code, answers) => {
		let give = (_: FilesAnswer<FolderTree>) => {};
		mocks.readHostTree.mockReturnValue(new Promise((resolve) => (give = resolve)));
		await open([folder("www")]);
		const elsewhere = typing();
		give({ ok: false, code, message: "refused" });
		await settle();
		expect(foot().map(([label]) => label)).toEqual(answers);
		expect(document.activeElement).toBe(elsewhere);
	});

	it("says that a start failed just above the buttons", async () => {
		shell.start = async () => {
			throw new Error("the disk is full");
		};
		await open([file("a.txt"), file("b.txt")]);
		startButton().click();
		await settle();
		const said = root.querySelector('.files-question__foot [role="alert"]');
		expect(said?.textContent).toContain("The download could not start");
		expect(root.querySelectorAll('[role="alert"]')).toHaveLength(1);
	});

	it("Cancel, then Read again, once the host is lost", async () => {
		trees["/srv/app/www"] = "HOST_NOT_CONNECTED";
		await open([folder("www")]);
		expect(foot()).toEqual([
			["Cancel", "ordinary", "enabled"],
			["Read again", "main", "enabled"],
		]);
		expect(button("Change…")).toBeUndefined();
	});

	it("Close alone for more than one download takes", async () => {
		trees["/srv/app/www"] = "TOO_MANY_ITEMS";
		await open([folder("www")]);
		expect(foot()).toEqual([["Close", "ordinary", "enabled"]]);
		expect(button("Change…")).toBeUndefined();
	});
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

describe("archive in a browser", () => {
	/** What the hub was asked, and what it answers. */
	let asked: { url: string; bearer: string | null; plan: Record<string, unknown> }[];
	let sent: string[];
	let answer: () => Response | Promise<Response>;
	let clicked: string[];
	const refused = (status: number, error: unknown) => () => Response.json({ error }, { status });
	const inBrowser = (entries: FileEntryView[], over: Partial<DownloadRequest> = {}) =>
		open(entries, { archive: true, windows: false, ...over });
	async function begin(): Promise<void> {
		startButton().click();
		// A second press while the ticket is awaited asks nothing.
		startButton().click();
		await vi.waitFor(() => expect(useDownloadCardStore().phase).not.toBe("starting"));
		await settle();
	}

	beforeEach(() => {
		useAuthStore().token = "bearer";
		asked = [];
		sent = [];
		clicked = [];
		answer = () => Response.json({ ticket: "t/1", expires_in: 60 });
		vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
			sent.push(`${init.method} ${new Headers(init.headers).get("Content-Type")}`);
			asked.push({
				url: new URL(String(url), "https://hub.test").pathname,
				bearer: new Headers(init.headers).get("Authorization"),
				plan: JSON.parse(new TextDecoder().decode(init.body as Uint8Array)),
			});
			return answer();
		});
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			const { origin, pathname, search } = new URL(this.href);
			const elsewhere = origin === location.origin ? "" : origin;
			clicked.push(`${elsewhere}${pathname}${search} as ${this.download}`);
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("one ticket for the plan and the name shown, then the browser's download", async () => {
		trees["/srv/app/www"] = [
			{ relPath: "css", kind: "directory" },
			{ relPath: "css/a.css", kind: "file", size: 5 },
			{ relPath: "latest", kind: "link" },
			{ relPath: "run.sock", kind: "other" },
			{ relPath: "secret", kind: "unreadable", code: "PERMISSION_DENIED" },
			{ relPath: "odd", kind: "unreadable", code: "UNSUPPORTED_PATH" },
		] as TreeEntry[];
		await inBrowser([folder("www")]);
		expect(text()).toContain("One file: www.zip");
		expect(text()).toContain(
			"Your browser receives one archive. It downloads the archive itself and shows its progress. If it stops, Lasterm cannot resume it.",
		);
		expect(button("Change…")).toBeUndefined();
		expect(root.querySelector("fieldset")).toBeNull();
		expect(startButton().textContent?.trim()).toBe("Download archive of 1 file");
		expect(startButton().disabled).toBe(false);
		expect(asked).toEqual([]);
		// Neither can be pressed while the ticket is awaited.
		let give = () => {};
		answer = () =>
			new Promise<Response>((resolve) => {
				give = () => resolve(Response.json({ ticket: "t/1", expires_in: 60 }));
			});
		const begun = begin();
		await settle();
		expect(
			[...root.querySelectorAll<HTMLButtonElement>(".files-question__buttons button")].map(
				(el) => el.disabled,
			),
		).toEqual([true, true]);
		give();
		await begun;
		expect(asked).toEqual([
			{
				url: "/api/hosts/H/files/archive-ticket",
				bearer: "Bearer bearer",
				plan: {
					name: "www.zip",
					entries: [
						{ source: "/srv/app/www", dest: "www", kind: "directory" },
						{ source: "/srv/app/www/css", dest: "www/css", kind: "directory" },
						{ source: "/srv/app/www/css/a.css", dest: "www/css/a.css", kind: "file" },
					],
					skipped: [
						{ source: "/srv/app/www/latest", reason: "it is a link, and links are not followed" },
						{ source: "/srv/app/www/secret", reason: "permission denied" },
						{ source: "/srv/app/www/odd", reason: "its path cannot be asked for" },
						{ source: "/srv/app/www/run.sock", reason: "it is neither a file nor a folder" },
					],
				},
			},
		]);
		expect(sent).toEqual(["POST application/json"]);
		expect(clicked).toEqual(["/api/hosts/H/files/archive?ticket=t%2F1 as www.zip"]);
		// The page cannot know how the browser's download goes: it says nothing of it.
		expect(useToastStore().messages).toEqual([]);
		expect(card()).toBeNull();
		expect(shell.started).toEqual([]);
		expect(shell.counts).toEqual([]);
	});

	it.each([
		[
			"the archives of this token are all taken",
			refused(429, { code: "TOO_MANY_ARCHIVES", message: "no" }),
			"Too many archives are being downloaded already. Wait for one to end, then try again.",
		],
		[
			"the plan is too large",
			refused(413, { code: "PLAN_TOO_LARGE", message: "no" }),
			"This selection is too large for one archive. Select less.",
		],
		[
			"the plan has too many items",
			refused(413, { code: "TOO_MANY_ITEMS", message: "no" }),
			"This selection is too large for one archive. Select less.",
		],
		[
			"the host is not connected",
			refused(409, { code: "HOST_NOT_CONNECTED", message: "no" }),
			"www.zip cannot be read: the host is not connected",
		],
		[
			"the hub refuses the plan",
			refused(400, { code: "INVALID_PLAN", message: "Two entries have the same dest" }),
			"Two entries have the same dest",
		],
		["the token is refused", refused(401, "TOKEN_INVALID"), "www.zip could not be downloaded"],
		["no ticket comes", () => Response.json({}), "www.zip could not be downloaded"],
		["nothing comes", () => Response.json(null), "www.zip could not be downloaded"],
		[
			"an empty ticket comes",
			() => Response.json({ ticket: "" }),
			"www.zip could not be downloaded",
		],
		["the hub is gone", () => Promise.reject(new Error("gone")), "gone"],
	])("a refused ticket is said and the card stays: %s", async (_what, refusal, said) => {
		answer = refusal;
		await inBrowser([folder("www")]);
		await begin();
		expect(root.querySelector('[role="alert"]')?.textContent).toContain(said);
		expect(clicked).toEqual([]);
		expect(startButton().disabled).toBe(false);
		answer = () => Response.json({ ticket: "t2", expires_in: 60 });
		await begin();
		expect(clicked).toEqual(["/api/hosts/H/files/archive?ticket=t2 as www.zip"]);
		expect(card()).toBeNull();
	});

	it("renames what an archive cannot hold, on Linux too, each to a name of its own", async () => {
		trees["/srv/app/C:"] = [
			{ relPath: "D:", kind: "directory" },
			{ relPath: "a\ud800", kind: "file", size: 1 },
		] as TreeEntry[];
		await inBrowser([
			file("a\\b"),
			file("a_b"),
			file("A_B"),
			file("x\ty"),
			file("CON"),
			folder("C:"),
		]);
		expect(text()).toContain("The archive cannot hold 4 names");
		expect(listed()).toEqual(["a\\b → a_b (2)", "x\ty → x_y", "C: → C_", "C:/a\ud800 → a_"]);
		await begin();
		const entries = (asked[0]?.plan.entries ?? []) as Record<"source" | "dest" | "kind", string>[];
		expect(entries.map(({ source, dest, kind }) => [source, dest, kind])).toEqual([
			["/srv/app/a\\b", "a_b (2)", "file"],
			["/srv/app/a_b", "a_b", "file"],
			["/srv/app/A_B", "A_B", "file"],
			["/srv/app/x\ty", "x_y", "file"],
			["/srv/app/CON", "CON", "file"],
			["/srv/app/C:", "C_", "directory"],
			["/srv/app/C:/D:", "C_/D:", "directory"],
			["/srv/app/C:/a\ud800", "C_/a_", "file"],
		]);
	});

	it("names Windows cannot hold, skipped, are in the list of what is missing", async () => {
		trees["/srv/app/aux"] = [{ relPath: "in", kind: "file", size: 1 }] as TreeEntry[];
		await inBrowser([folder("aux"), file("a:b"), file("kept")], { windows: true });
		expect(text()).toContain("Windows cannot store 2 names");
		await choose("Skip them");
		expect(startButton().textContent?.trim()).toBe("Download archive of 1 file");
		await begin();
		expect(asked[0]?.plan).toEqual({
			name: "app.zip",
			entries: [{ source: "/srv/app/kept", dest: "kept", kind: "file" }],
			skipped: [
				{ source: "/srv/app/aux", reason: "its name cannot be kept" },
				{ source: "/srv/app/aux/in", reason: "its folder was left out" },
				{ source: "/srv/app/a:b", reason: "its name cannot be kept" },
			],
		});
	});

	it("renames for Windows by default, two names it takes for one included", async () => {
		await inBrowser([file("A"), file("a"), file("aux")], { windows: true });
		expect(startButton().textContent?.trim()).toBe("Download archive of 3 files");
		await begin();
		expect(
			(asked[0]?.plan.entries as { dest: string }[] | undefined)?.map(({ dest }) => dest),
		).toEqual(["A", "a (2)", "aux_"]);
	});

	it("numbers each long name from what it becomes once cut", async () => {
		const a = (count: number) => "a".repeat(count);
		await inBrowser([file(`I${a(250)}z`), file(`i${a(250)}z`), file(`ı${a(250)}z`)], {
			windows: true,
		});
		// Cut to 255 bytes with its number, the last loses one letter more.
		expect(listed()).toEqual([`i${a(250)}z → i${a(250)} (2)`, `ı${a(250)}z → ı${a(249)} (2)`]);
	});

	it("an empty folder alone can be downloaded, a selection skipped whole cannot", async () => {
		await inBrowser([folder("a\\b")]);
		expect(startButton().textContent?.trim()).toBe("Download archive of 1 folder");
		expect(startButton().disabled).toBe(false);
		await choose("Skip them");
		expect(startButton().disabled).toBe(true);
		expect(reason()).toBe("Everything is skipped: nothing is left to download.");
		await choose("Rename as shown");
		await begin();
		expect(asked[0]?.plan.entries).toEqual([
			{ source: "/srv/app/a\\b", dest: "a_b", kind: "directory" },
		]);
	});

	it.each(["Cancel", "Esc"])("%s waits for the ticket asked", async (how) => {
		let give = (_: Response) => {};
		answer = () => new Promise<Response>((resolve) => (give = resolve));
		await inBrowser([folder("www")]);
		startButton().click();
		await settle();
		if (how === "Cancel") button("Cancel")?.click();
		else {
			card()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		}
		await settle();
		expect(card()).not.toBeNull();
		give(Response.json({ ticket: "t", expires_in: 60 }));
		await vi.waitFor(() => expect(card()).toBeNull());
		expect(clicked).toHaveLength(1);
	});

	it.each([
		[259, true, false],
		[260, true, true],
		[260, false, false],
	])("a path of %i characters in the archive, on Windows: %s", async (length, windows, warned) => {
		trees["/srv/app/d"] = [
			{ relPath: "e".repeat(100), kind: "directory" },
			{ relPath: `${"e".repeat(100)}/${"n".repeat(length - 103)}`, kind: "file", size: 1 },
		] as TreeEntry[];
		await inBrowser([folder("d")], { windows });
		expect(text().includes("Some paths are longer than 259 characters")).toBe(warned);
	});

	it("leaves out alone what the hub would refuse the whole plan for", async () => {
		// The longest path there is, in a folder that keeps its name.
		trees["/s/a_b"] = [{ relPath: "n".repeat(4089), kind: "file", size: 1 }] as TreeEntry[];
		// 4,096 characters on the host; one more in the archive, where the folder is renamed.
		trees["/s/a\\b"] = [
			{ relPath: "n".repeat(4089), kind: "file", size: 1 },
			{ relPath: "short", kind: "file", size: 1 },
		] as TreeEntry[];
		const long = "n".repeat(4094);
		trees[`/s/${long}d`] = "VALIDATION_ERROR";
		await inBrowser([folder("a_b"), folder("a\\b"), file(long), folder(`${long}d`)], { dir: "/s" });
		expect(text()).toContain("3 items could not be read");
		await begin();
		const { entries, skipped } = (asked[0]?.plan ?? {}) as Record<
			string,
			{ source: string; reason: string }[]
		>;
		expect(entries?.map(({ source }) => source)).toEqual([
			"/s/a_b",
			`/s/a_b/${"n".repeat(4089)}`,
			"/s/a\\b",
			"/s/a\\b/short",
		]);
		expect(skipped?.map(({ source, reason }) => [source.length, reason])).toEqual([
			[4098, "its path is too long"],
			[4096, "its path is too long"],
			[4097, "its path is too long"],
		]);
	});

	it("a plan over 64 MiB, counted as it would be sent, is not sent", async () => {
		// 3,000 paths of 8,000 characters in all, 3 bytes each.
		trees["/srv/app/www"] = many(3000, (index) => ({
			relPath: `${"字".repeat(3990)}${index}`,
			kind: "file",
			size: 1,
		}));
		await inBrowser([folder("www")]);
		await begin();
		expect(asked).toEqual([]);
		expect(root.querySelector('[role="alert"]')?.textContent).toContain(
			"This selection is too large for one archive. Select less.",
		);
		expect(startButton().disabled).toBe(false);
	});

	const two = [file("a"), file("b")];
	it.each<[string, FileEntryView[], Partial<DownloadRequest>, string]>([
		["several entries of a folder", two, {}, "app.zip"],
		["several entries of /", two, { dir: "/" }, "raspberrypi.zip"],
		["a host whose label is no file name", two, { dir: "/", hostLabel: "a/b\\c" }, "a_b_c.zip"],
		["a drive of Windows", two, { dir: "C:\\", style: "windows" }, "raspberrypi.zip"],
		["a folder of Windows", two, { dir: "C:\\logs", style: "windows" }, "logs.zip"],
		["a folder Windows cannot name", [folder("aux")], { windows: true }, "aux_.zip"],
		["a long name", [folder("é".repeat(127))], {}, `${"é".repeat(125)}.zip`],
	])("names the archive: %s", async (_what, entries, over, name) => {
		await inBrowser(entries, over);
		expect(text()).toContain(`One file: ${name}`);
		await begin();
		expect(asked[0]?.plan.name).toBe(name);
	});
});

describe("says what will be missing", () => {
	it.each([
		["fr", [".env"], "2 fichiers, 1 dossier, 11 o, dont 1 masqué"],
		["fr", [".env", ".git"], "3 fichiers, 1 dossier, 12 o, dont 2 masqués"],
		["es", [".env"], "2 archivos, 1 carpeta, 11 B, incluido 1 oculto"],
		["pt-BR", [".env", ".git"], "3 arquivos, 1 pasta, 12 B, incluindo 2 ocultos"],
	])("agrees with the hidden names, in %s: %s", async (locale, names, words) => {
		await useDisplayLanguageStore().choose(locale);
		trees["/srv/app/www"] = names.map((relPath) => ({ relPath, kind: "file", size: 1 }));
		await open([folder("www"), file("a.txt")]);
		const said = [...root.querySelectorAll("p")].map((el) =>
			el.textContent?.trim().replace(/\s+/g, " "),
		);
		expect(said).toContain(words);
	});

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
