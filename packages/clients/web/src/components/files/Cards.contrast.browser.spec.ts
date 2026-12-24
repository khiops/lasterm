/**
 * The cards of the files panel and the one a drop shows over a terminal, in every theme (#1378), as
 * a browser draws them: each text at 4.5:1 on what it is on, whatever the pointer does to its
 * control, a disabled one at 3:1. And in a narrow panel or a small pane: the title and the buttons
 * stay in view, whatever there is to say.
 */
import { DISPLAY_LANGUAGES, type LastermTheme } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { h } from "vue";

const mocks = vi.hoisted(() => ({
	listHostFiles: vi.fn(),
	hubFetch: vi.fn(),
	readHostTree: vi.fn(),
}));

vi.mock("../../utils/host-files.js", () => ({
	listHostFiles: mocks.listHostFiles,
	createHostFolder: vi.fn(),
	readHostTree: mocks.readHostTree,
	HUB_UNREACHABLE: "HUB_UNREACHABLE",
}));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import "../../styles/base.css";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { type DownloadRequest, useDownloadCardStore } from "../../stores/download-card.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useThemeStore } from "../../stores/theme.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { ShellDownloads } from "../../utils/desktop-downloads.fixture.js";
import type { TakenName } from "../../utils/download-plan.js";
import {
	EVERY_THEME,
	inEachState,
	textContrast,
	textsIn,
	withoutTransitions,
} from "../calm-look.fixture.js";
import {
	answerCascade,
	frames,
	mountIn,
	mountPanel,
	NAS,
	ON_NAS,
	openPanelStores,
	settle,
	unmountPanel,
} from "./files-panel.fixture.js";
import UploadConfirm from "./UploadConfirm.vue";
import UploadDropOverlay from "./UploadDropOverlay.vue";

const THEMES = Object.entries(EVERY_THEME);
const DARK = EVERY_THEME["lasterm-dark"] as LastermTheme;
const LONG_DIR = `/srv/${"a_name_nothing_breaks".repeat(40)}`;

let still: HTMLStyleElement;

beforeEach(() => {
	openPanelStores();
	mocks.listHostFiles.mockResolvedValue({ ok: false, code: "HOST_NOT_CONNECTED", message: "x" });
	mocks.hubFetch.mockImplementation(answerCascade);
	still = withoutTransitions();
});

afterEach(() => {
	still.remove();
	unmountPanel();
});

type Pending = NonNullable<ReturnType<typeof useTransfersStore>["pending"]>;

/** An upload waiting for its answer, as the store holds one. */
function ask(over: Partial<Pending> = {}, target: Partial<Pending["target"]> = {}): void {
	const counts = { files: 214, folders: 1, bytes: 1_288_490_188, hidden: 0 };
	(useTransfersStore() as { pending: unknown }).pending = {
		id: 1,
		target: {
			channelId: ON_NAS,
			hostId: NAS,
			dir: "/srv",
			origin: "folder",
			place: "panel",
			paneId: null,
			onConflict: "ask",
			confirm: true,
			...target,
		},
		roots: [],
		phase: "ready",
		counts,
		walk: { items: [], counts, skipped: [], tooMany: false },
		limits: { refuse: false, warn: true },
		problems: [],
		error: null,
		joins: null,
		...over,
	};
}

const refusedNames = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ relPath: `docs/${i}?.jpg`, reason: "a ? in it" }));

const UPLOADS: Record<string, () => void> = {
	"an upload counted": () => ask({ phase: "counting", walk: null }),
	"an upload ready": () => ask(),
	"an upload with names to skip": () => ask({ problems: refusedNames(30) }),
	"an upload too large": () => ask({ limits: { refuse: true, warn: false } }),
	"an upload that starts": () => ask({ phase: "starting" }),
	"an upload whose start failed": () =>
		ask({
			error: { type: "TRANSFER_ERROR", requestId: "r", code: "X", message: "no room" } as never,
		}),
	"an upload that goes on with another": () => {
		const uploads = useTransfersStore().uploads as unknown as { id: string }[];
		if (!uploads.some((upload) => upload.id === "T-left"))
			uploads.push({
				id: "T-left",
				label: "docs",
				state: "interrupted",
				channelId: "elsewhere",
				hostId: NAS,
				dir: "/srv",
				totals: { files: 1, bytes: 1, acked: 0, states: { interrupted: 1 } },
				samples: [],
				items: [{ itemId: 0, kind: "file", state: "waiting", relPath: "docs/a.txt" }],
			} as never);
		ask({ joins: "T-left" });
		expect(useTransfersStore().pendingJoins, "what it goes on with").toBe("docs");
	},
};

/** What some of them are there to say. */
const SAID: Record<string, string> = {
	"an upload whose start failed": "no room",
	"an upload that goes on with another": "This finishes the interrupted upload of docs",
	"a download that failed to start": "The download could not start",
};

const entry = (name: string, kind: "file" | "directory" | "symlink") => ({
	name,
	kind,
	size: 10,
	mtime: null,
	mode: null,
	attributes: null,
	owner: null,
	group: null,
});

class Shell extends ShellDownloads {
	override offered = { id: "D1", path: "C:\\Users\\pi\\Downloads" };
	override count = async (): Promise<{ id: string; taken: readonly TakenName[] }> => ({
		id: "count-1",
		taken: [
			{ index: 0, by: "file" },
			{ index: 1, by: "other-kind" },
		],
	});
	override start = () => new Promise<void>(() => {});
}

function askDownload(over: Partial<DownloadRequest> = {}): void {
	useDownloadCardStore().open(
		{
			channelId: ON_NAS,
			hostId: NAS,
			hostLabel: "nas",
			dir: "/srv",
			style: "posix",
			entries: [entry("a.txt", "file"), entry("b:c", "file"), entry("link", "symlink")],
			cutShort: true,
			windows: true,
			archive: false,
			...over,
		},
		new Shell(),
	);
}

const DOWNLOADS: Record<string, () => void | Promise<void>> = {
	"a download read": () => {
		mocks.readHostTree.mockReturnValue(new Promise(() => {}));
		askDownload({ entries: [entry("www", "directory")] });
	},
	"a download, the host lost": () => {
		mocks.readHostTree.mockResolvedValue({
			ok: false,
			code: "HOST_NOT_CONNECTED",
			message: "The host is not connected",
		});
		askDownload({ entries: [entry("www", "directory")] });
	},
	"a download too large": () => {
		mocks.readHostTree.mockResolvedValue({ ok: false, code: "TOO_MANY_ITEMS", message: "x" });
		askDownload({ entries: [entry("www", "directory")] });
	},
	"a download that waits for an answer": () => askDownload(),
	"a download, more names left out than shown": () =>
		askDownload({
			entries: [
				entry("a.txt", "file"),
				...Array.from({ length: 25 }, (_, i) => entry(`link-${i}`, "symlink")),
			],
		}),
	"a download answered": async () => {
		askDownload();
		await settle();
		useDownloadCardStore().existing = "replace";
	},
	"a download that failed to start": async () => {
		askDownload();
		await settle();
		useDownloadCardStore().problem = "start";
	},
	"a download that starts": async () => {
		askDownload();
		await settle();
		useDownloadCardStore().existing = "replace";
		void useDownloadCardStore().start("a.txt");
	},
	"an archive": () => askDownload({ archive: true }),
};

const FORMS = [
	["docked", { form: "docked" }],
	["floating", { form: "overlay" }],
	["filling the area", { form: "sheet", width: 700, maximized: true }],
] as const;

const control = (el: Element) => el.closest("button, label, input");
const least = (el: Element) =>
	control(el)?.matches(":disabled") === true ||
	(el.closest("label")?.querySelector(":disabled") ?? null) !== null
		? 3
		: 4.5;

function expectReads(el: Element, when: string): void {
	expect(
		textContrast(el),
		`${el.className} "${el.textContent?.trim().slice(0, 40)}", ${when}`,
	).toBeGreaterThanOrEqual(least(el));
	for (let at: Element | null = el; at !== null; at = at.parentElement)
		expect(getComputedStyle(at).opacity, `${at.className}, ${when}`).toBe("1");
}

/** Every text of `card`, then every one of its controls in each state and with the keyboard. */
async function expectReadable(card: HTMLElement, what: string): Promise<void> {
	const texts = textsIn(card);
	expect(texts.length, what).toBeGreaterThan(1);
	for (const el of texts) expectReads(el, `${what}, at rest`);
	const looks = new Map<string, HTMLElement>();
	for (const el of card.querySelectorAll<HTMLElement>("button:enabled, label")) {
		if (el.querySelector(":disabled") !== null) continue;
		const chosen = el.querySelector("input:checked") !== null;
		const key = `${el.className}|${el.parentElement?.className}|${chosen}`;
		if (!looks.has(key)) looks.set(key, el);
	}
	for (const el of looks.values()) {
		const written = textsIn(el);
		await inEachState(el, (state) => {
			for (const text of written) expectReads(text, `${what}, ${state}`);
		});
		await userEvent.keyboard("{Shift}");
		(el.querySelector("input") ?? el).focus();
		for (const text of written) expectReads(text, `${what}, focused`);
	}
}

const shownCard = () => {
	const card = document.querySelector<HTMLElement>(".files-question");
	if (card === null) throw new Error("no card");
	return card;
};

describe("the cards' texts read (#1378)", () => {
	it.each(THEMES.flatMap(([name, theme]) => FORMS.map((form) => [name, ...form, theme] as const)))(
		"in %s, %s",
		async (_name, _form, options, theme) => {
			await mountPanel(theme, { ...options, height: 900 });
			for (const [what, show] of [...Object.entries(UPLOADS), ...Object.entries(DOWNLOADS)]) {
				useTransfersStore().cancelPending();
				useDownloadCardStore().close();
				await show();
				await settle();
				const said = SAID[what];
				if (said !== undefined) expect(shownCard().textContent, what).toContain(said);
				await expectReadable(shownCard(), what);
			}
			// The folder to upload to, typed.
			useDownloadCardStore().close();
			ask({ error: { type: "TRANSFER_ERROR", requestId: "r", code: "X", message: "no" } as never });
			await settle();
			const choose = shownCard().querySelector<HTMLElement>(".files-question__to button");
			choose?.click();
			await settle();
			const field = shownCard().querySelector<HTMLInputElement>('input[type="text"]');
			if (field === null) throw new Error("no field");
			expectReads(field, "typed");
			await inEachState(field, (state) => expectReads(field, `typed, ${state}`));
			field.focus();
			expectReads(field, "typed, focused");
			await expectReadable(shownCard(), "a folder typed");
			shownCard().querySelector<HTMLElement>('input[value="global"]')?.click();
			await settle();
			await expectReadable(shownCard(), "not asked again, everywhere");
		},
		// Some 2 s alone, far more on a machine that builds beside it.
		60_000,
	);

	it.each(THEMES)(
		"in %s, over a terminal, the drop's card and the upload's",
		async (_n, theme) => {
			useThemeStore().applyTheme(theme);
			const root = document.createElement("div");
			root.style.cssText = `position: relative; width: 600px; height: 400px; background: ${theme.colors.background.slice(0, 7)}`;
			mountIn(root, () => [
				h(UploadDropOverlay, {
					paneId: "p1",
					channelId: ON_NAS,
					host: useHostsStore().hosts[0],
					hostLabel: "nas",
					color: null,
				}),
				h(UploadConfirm, { place: "pane", paneId: "p1" }),
			]);
			const transfers = useTransfersStore();
			const hover = {
				paneId: "p1",
				channelId: ON_NAS,
				place: "pane",
				folder: null,
				count: 3,
				dir: "/srv",
				origin: "terminal",
			} as const;
			const card = () => root.querySelector(".upload-drop__card") as HTMLElement;
			const floating = document.createElement("i");
			floating.style.background = "var(--nt-float)";
			document.body.append(floating);
			const ground = getComputedStyle(floating).backgroundColor;
			floating.remove();
			for (const decision of [
				{ kind: "take" },
				{ kind: "refuse", reason: "reader" },
			] as unknown as NonNullable<typeof transfers.dropHover>["decision"][]) {
				transfers.setDropHover({ ...hover, decision });
				await settle();
				expect(textsIn(card()).length, decision.kind).toBeGreaterThan(0);
				for (const el of textsIn(card())) expectReads(el, decision.kind);
				expect(getComputedStyle(card()).backgroundColor, "its ground").toBe(ground);
				expect(card().querySelector("button")).toBeNull();
			}
			const panel = useFilesPanelStore();
			for (const live of [
				{ cwd: "/srv", source: "process", otherHost: "db-01" },
				{ cwd: "/srv", source: "process", atPrompt: false, foreground: "vim" },
			] as unknown as NonNullable<ReturnType<typeof panel.liveCwdFor>>[]) {
				panel.setLiveCwd(ON_NAS, live);
				transfers.setDropHover({ ...hover, decision: { kind: "take" } as never });
				await settle();
				expect(textsIn(card()).length, "its warning").toBeGreaterThan(1);
				for (const el of textsIn(card())) expectReads(el, "a warning");
			}
			transfers.setDropHover(null);
			transfers.noteRefusal("p1", ON_NAS, "reader");
			await settle();
			await expectReadable(card(), "refused");
			transfers.noteRefusal("p1", ON_NAS, "off");
			await settle();
			await expectReadable(card(), "refused, off");
			transfers.clearRefusal();
			for (const [what, show] of Object.entries(UPLOADS)) {
				show();
				const { pending } = transfers;
				if (pending === null) throw new Error("no upload");
				pending.target = { ...pending.target, place: "pane", paneId: "p1" };
				await settle();
				const said = SAID[what];
				if (said !== undefined) expect(shownCard().textContent, what).toContain(said);
				await expectReadable(shownCard(), what);
			}
		},
		60_000,
	);
});

describe("the cards keep their title and buttons in view (#1378)", () => {
	/** A terminal of 320 by 240 px, with the upload's card over it. */
	function mountPane(): HTMLElement {
		useThemeStore().applyTheme(DARK);
		const root = document.createElement("div");
		root.style.cssText = "position: relative; width: 320px; height: 240px";
		mountIn(root, () => h(UploadConfirm, { place: "pane", paneId: "p1" }));
		return root;
	}

	/** Whole and inside `box`, its content scrolled to the end; each button can be pressed. */
	async function expectKept(box: Element, what: string): Promise<void> {
		await frames();
		const card = shownCard();
		const content = card.querySelector(".files-question__content") as HTMLElement;
		const outer = box.getBoundingClientRect();
		const within = (el: Element, name: string) => {
			const at = el.getBoundingClientRect();
			expect(at.left, `${what}, ${name}, left`).toBeGreaterThanOrEqual(outer.left - 0.5);
			expect(at.right, `${what}, ${name}, right`).toBeLessThanOrEqual(outer.right + 0.5);
			expect(at.top, `${what}, ${name}, top`).toBeGreaterThanOrEqual(outer.top - 0.5);
			expect(at.bottom, `${what}, ${name}, bottom`).toBeLessThanOrEqual(outer.bottom + 0.5);
		};
		content.scrollTop = 0;
		expect(
			getComputedStyle(card.querySelector(".files-question__title") as Element).visibility,
		).toBe("visible");
		// What changes where it goes is beside the path, however long, before any scroll.
		const change = card.querySelector(".files-question__to button");
		if (change !== null)
			expect(
				change.getBoundingClientRect().bottom,
				`${what}, its folder's button`,
			).toBeLessThanOrEqual(content.getBoundingClientRect().bottom + 0.5);
		const overflows = content.scrollHeight > content.clientHeight;
		content.scrollTop = content.scrollHeight;
		if (overflows) expect(content.scrollTop, `${what}, scrolled`).toBeGreaterThan(0);
		const last = (content.lastElementChild as Element).getBoundingClientRect();
		expect(last.bottom, `${what}, its end`).toBeLessThanOrEqual(
			content.getBoundingClientRect().bottom + 0.5,
		);
		expect(card.scrollHeight, `${what}, nothing of the card itself to scroll to`).toBe(
			card.clientHeight,
		);
		expect(content.clientHeight, `${what}, what it says`).toBeGreaterThan(24);
		expect(content.scrollWidth, `${what}, no text cut`).toBeLessThanOrEqual(content.clientWidth);
		within(card, "the card");
		within(card.querySelector(".files-question__title") as Element, "its title");
		const buttons = card.querySelectorAll(".files-question__buttons button");
		expect(buttons.length, `${what}, its answers`).toBeGreaterThan(0);
		for (const button of buttons) {
			within(button, button.textContent?.trim() ?? "");
			const at = button.getBoundingClientRect();
			const middle = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
			expect(button.contains(middle), `${what}, ${button.textContent?.trim()}, not covered`).toBe(
				true,
			);
			expect(button.scrollWidth, `${what}, its words`).toBeLessThanOrEqual(button.clientWidth);
		}
	}

	it.each(DISPLAY_LANGUAGES)("in a panel of 300 px, in $locale", async ({ locale }) => {
		const root = await mountPanel(DARK, { width: 300 });
		await useDisplayLanguageStore().choose(locale);
		const panel = root.querySelector(".files-browser") as Element;
		ask({ problems: refusedNames(200) }, { dir: LONG_DIR });
		await settle();
		expect(document.activeElement?.className, "the keyboard").toContain("app-button--main");
		expect(shownCard().querySelectorAll("li code"), "names shown").toHaveLength(20);
		expect(shownCard().querySelector("li:last-child")?.textContent).toContain("180");
		await expectKept(panel, "200 names to skip");
		ask({}, { dir: LONG_DIR });
		await expectKept(panel, "a long destination");
		useTransfersStore().cancelPending();
		askDownload({ dir: LONG_DIR });
		await settle();
		await expectKept(panel, "a download");
		useDownloadCardStore().close();
		askDownload({ dir: LONG_DIR, archive: true });
		await settle();
		await expectKept(panel, "an archive");
		useDownloadCardStore().close();
		mocks.readHostTree.mockResolvedValue({
			ok: true,
			value: {
				entries: Array.from({ length: 24_000 }, (_, i) => ({
					relPath: `${i}`,
					kind: i % 2 ? "file" : "directory",
					size: 10,
				})),
			},
		});
		askDownload({ entries: [entry("www", "directory")], archive: true });
		await settle();
		await expectKept(panel, "an archive of 12,000 files and as many folders");
	});

	it.each(["panel", "pane"] as const)("scrolls with the wheel, in a %s", async (place) => {
		if (place === "panel") await mountPanel(DARK, { width: 300 });
		else mountPane();
		ask({}, { dir: LONG_DIR, place, paneId: "p1" });
		await settle();
		const content = shownCard().querySelector(".files-question__content") as HTMLElement;
		await userEvent.wheel(content, { delta: { y: 200 } });
		await vi.waitFor(() => expect(content.scrollTop).toBeGreaterThan(0));
	});

	it("opened, a download scrolls with the keys, to its end and back", async () => {
		await mountPanel(DARK, { width: 300 });
		askDownload({ dir: LONG_DIR });
		await settle();
		const card = shownCard();
		const content = card.querySelector(".files-question__content") as HTMLElement;
		expect(document.activeElement).toBe(card);
		await userEvent.keyboard("{PageDown}");
		expect(content.scrollTop, "a page down").toBeGreaterThan(40);
		await userEvent.keyboard("{End}");
		expect(content.scrollTop, "its end").toBeGreaterThanOrEqual(
			content.scrollHeight - content.clientHeight - 1,
		);
		await userEvent.keyboard("{Home}");
		expect(content.scrollTop, "its start").toBe(0);
		await userEvent.keyboard("{ArrowDown}");
		expect(content.scrollTop, "a line down").toBeGreaterThan(0);
		await userEvent.keyboard(" ");
		const down = content.scrollTop;
		expect(down, "Space").toBeGreaterThan(40);
		await userEvent.keyboard("{Shift>} {/Shift}");
		expect(content.scrollTop, "Shift and Space").toBeLessThan(down);
		// A control in it keeps its own keys.
		const [first, second] = card.querySelectorAll<HTMLInputElement>('input[type="radio"]');
		first?.click();
		first?.focus();
		await userEvent.keyboard("{ArrowDown}");
		expect([first?.checked, second?.checked], "the next answer").toEqual([false, true]);
		// From a control in it, the browser scrolls it.
		(card.querySelector(".files-question__to button") as HTMLElement).focus();
		content.scrollTop = 0;
		await userEvent.keyboard("{PageDown}");
		await vi.waitFor(() => expect(content.scrollTop).toBeGreaterThan(0));
	});

	it.each([
		["a download", () => askDownload({ dir: LONG_DIR })],
		["an upload", () => ask({}, { dir: LONG_DIR })],
	])("with some 210 px for the list, %s keeps both, its refusal too", async (what, show) => {
		const root = await mountPanel(DARK, { width: 300 });
		const panel = root.querySelector(".files-browser") as HTMLElement;
		panel.style.flex = "0 0 210px";
		panel.style.height = "210px";
		show();
		await settle();
		const seen = (el: Element, name: string) => {
			const card = shownCard().getBoundingClientRect();
			const at = el.getBoundingClientRect();
			expect(at.top, `${what}, ${name}, top`).toBeGreaterThanOrEqual(card.top - 0.5);
			expect(at.bottom, `${what}, ${name}, bottom`).toBeLessThanOrEqual(card.bottom + 0.5);
			expect(at.height, `${what}, ${name}`).toBeGreaterThan(14);
		};
		const expectSeen = () => {
			expect(panel.getBoundingClientRect().height).toBe(210);
			seen(shownCard().querySelector(".files-question__title") as Element, "title");
			const buttons = shownCard().querySelectorAll(".files-question__buttons button");
			expect(buttons).toHaveLength(2);
			for (const button of buttons) seen(button, "button");
		};
		expectSeen();
		const content = shownCard().querySelector(".files-question__content") as HTMLElement;
		content.scrollTop = content.scrollHeight;
		if (what === "a download") {
			useDownloadCardStore().existing = "replace";
			useDownloadCardStore().problem = "start";
		} else
			ask(
				{
					error: {
						type: "TRANSFER_ERROR",
						requestId: "r",
						code: "X",
						message: "no room for it ".repeat(20),
					} as never,
				},
				{ dir: LONG_DIR },
			);
		await settle();
		expectSeen();
		const foot = shownCard().querySelector(".files-question__foot") as HTMLElement;
		seen(foot, "refusal");
		const said = foot.querySelector('[role="alert"]') as HTMLElement;
		expect(said.textContent).toContain(
			what === "a download" ? "The download could not start" : "no room for it",
		);
		const at = foot.getBoundingClientRect();
		const top = document.elementFromPoint(at.left + 8, at.top + 6);
		expect(said.contains(top), "its start, not covered").toBe(true);
		foot.scrollTop = foot.scrollHeight;
		expect(said.getBoundingClientRect().bottom, "its end").toBeLessThanOrEqual(at.bottom + 1);
	});

	it("in a panel whose transfers take all they can", async () => {
		const root = await mountPanel(DARK, { width: 300 });
		useFilesPanelStore().setTransfersShare(0.7);
		const panel = root.querySelector(".files-browser") as Element;
		ask({}, { dir: LONG_DIR });
		await settle();
		const card = shownCard();
		const at = card.getBoundingClientRect();
		const outer = panel.getBoundingClientRect();
		expect(at.bottom, "above the transfers").toBeLessThanOrEqual(outer.bottom + 0.5);
		expect(card.scrollHeight, "more than there is room for").toBeGreaterThan(card.clientHeight);
		const buttons = card.querySelectorAll<HTMLElement>(".files-question__buttons button");
		expect(buttons).toHaveLength(2);
		for (const button of buttons) {
			card.scrollTop = 0;
			// As Tab does, reaching it brings it in view.
			button.focus();
			await frames();
			const box = button.getBoundingClientRect();
			const middle = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
			expect(button.contains(middle), button.textContent ?? "").toBe(true);
		}
	});

	it.each(DISPLAY_LANGUAGES)("in a pane of 320 by 240 px, in $locale", async ({ locale }) => {
		await useDisplayLanguageStore().choose(locale);
		const root = mountPane();
		ask({ problems: refusedNames(200) }, { dir: LONG_DIR, place: "pane", paneId: "p1" });
		await expectKept(root, "200 names to skip");
		ask({}, { dir: LONG_DIR, place: "pane", paneId: "p1" });
		await expectKept(root, "a long destination");
	});
});
