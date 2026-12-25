/**
 * The files panel as a browser lays it out: its question on an opaque ground in every bundled theme
 * (#836, #936), its columns, its rows, what stays in view in every width and language, and where
 * its menus open (#1378). Its other texts are read in FilesList.contrast.browser.spec.ts.
 */
import { BUNDLED_THEMES, DEFAULT_LAYOUT_CONFIG } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { h } from "vue";

const mocks = vi.hoisted(() => ({ listHostFiles: vi.fn(), hubFetch: vi.fn() }));

vi.mock("../../utils/host-files.js", () => ({
	listHostFiles: mocks.listHostFiles,
	createHostFolder: vi.fn(),
	readHostTree: vi.fn(),
	HUB_UNREACHABLE: "HUB_UNREACHABLE",
}));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import "../../styles/base.css";
import type { PaneBox } from "../../composables/usePaneBox.js";
import { useAuthStore } from "../../stores/auth.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { contrastRatio, TEXT_CONTRAST_AA } from "../../stores/theme.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import { listedDownload, ShellDownloads } from "../../utils/desktop-downloads.fixture.js";
import type { FileEntryView } from "../../utils/files-panel.js";
import type { UploadView } from "../../utils/transfers-view.js";
import FilesBrowser from "./FilesBrowser.vue";
import FilesPanel from "./FilesPanel.vue";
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
import TransfersPart from "./TransfersPart.vue";

beforeEach(() => {
	openPanelStores();
	useFilesPanelStore().setOptionsExpanded(true);
	// The listing fails: the host is not connected.
	mocks.listHostFiles.mockResolvedValue({ ok: false, code: "HOST_NOT_CONNECTED", message: "x" });
	mocks.hubFetch.mockImplementation(answerCascade);
});

afterEach(unmountPanel);

/** The files browser alone in a box `width` px wide, listing `entries`. */
async function mountBrowserIn(width: number, entries: FileEntryView[]): Promise<HTMLElement> {
	mocks.listHostFiles.mockResolvedValue({
		ok: true,
		value: { path: "/srv/drop", entries, truncated: 0 },
	});
	useFilesPanelStore().browse(ON_NAS, "/srv/drop");
	const root = document.createElement("div");
	root.style.cssText = `display: flex; flex-direction: column; width: ${width}px; height: 400px`;
	mountIn(root, () =>
		h(FilesBrowser, {
			channelId: ON_NAS,
			hostId: NAS,
			hostLabel: "nas",
			hostOs: "linux",
			writer: true,
			followByDefault: false,
			showHidden: false,
			sftpUnavailable: false,
			agentUpdatable: false,
			shell: "bash",
			tint: null,
		}),
	);
	await frames();
	return root;
}

/** The panel, drawn under `theme` at 80 % opacity, with an option asking its scope. */
async function mountWithCards(theme: (typeof BUNDLED_THEMES)[string]): Promise<HTMLElement> {
	const root = await mountPanel(theme, { opacity: 80 });
	const follow = [...root.querySelectorAll<HTMLElement>(".files-option")]
		.find((row) => row.textContent?.includes("Follow the terminal's directory"))
		?.querySelector<HTMLInputElement>('input[role="switch"]');
	if (follow === undefined || follow === null) throw new Error("no Follow switch");
	follow.click();
	await settle();
	return root;
}

/** A colour as the browser computes it: red, green and blue from 0 to 255, and its alpha. */
function channels(css: string): { rgb: [number, number, number]; alpha: number } {
	const rgb = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(css);
	if (rgb !== null) {
		return { rgb: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], alpha: Number(rgb[4] ?? 1) };
	}
	// colour-mix() comes back in this form.
	const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(css);
	if (srgb !== null) {
		const [r, g, b] = [srgb[1], srgb[2], srgb[3]].map((v) => Number(v) * 255);
		return { rgb: [r ?? 0, g ?? 0, b ?? 0], alpha: Number(srgb[4] ?? 1) };
	}
	throw new Error(`cannot read the colour ${css}`);
}

/** The text of `el` and the ground it is drawn on: the nearest that is drawn at all, which must
 * let nothing through. */
function pair(
	el: Element,
	what: string,
): { text: [number, number, number]; ground: [number, number, number] } {
	const text = channels(getComputedStyle(el).color);
	expect(text.alpha, `${what}'s text is see-through`).toBe(1);
	for (let at: Element | null = el; at !== null; at = at.parentElement) {
		const ground = channels(getComputedStyle(at).backgroundColor);
		if (ground.alpha === 0) continue;
		expect(ground.alpha, `${what}'s ground (${at.className}) is see-through`).toBe(1);
		return { text: text.rgb, ground: ground.rgb };
	}
	throw new Error(`${what} has no ground`);
}

describe("the panel's question (#836)", () => {
	for (const [name, theme] of Object.entries(BUNDLED_THEMES)) {
		it(`read at 4.5:1 or better in ${name}`, async () => {
			const root = await mountWithCards(theme);
			const scope = root.querySelector(".files-scope") as HTMLElement;
			const button = (label: string): HTMLElement => {
				const found = [...scope.querySelectorAll<HTMLElement>("button")].find(
					(b) => b.textContent?.trim() === label,
				);
				if (found === undefined) throw new Error(`no ${label} button`);
				return found;
			};
			const texts: [string, Element][] = [
				["scope question", scope.querySelector(".files-scope__ask") as Element],
				["scope question's drops", scope.querySelector(".files-scope__drops") as Element],
				["scope choice, the host", button("nas")],
			];
			for (const [what, el] of texts) {
				const { text, ground } = pair(el, what);
				const ratio = contrastRatio(text, ground);
				expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
			}
		});
	}
});

describe("the permissions column, by the panel's width (#1195)", () => {
	const entry = (
		name: string,
		kind: FileEntryView["kind"],
		mode: number | null,
		more: Partial<FileEntryView> = {},
	): FileEntryView => ({
		name,
		kind,
		size: kind === "directory" ? null : 10,
		mtime: "2026-10-30T10:00:00Z",
		mode,
		attributes: null,
		owner: null,
		group: null,
		...more,
	});
	const row = (root: HTMLElement, name: string): HTMLElement =>
		[...root.querySelectorAll<HTMLElement>(".files-row")].find(
			(el) => el.querySelector(".files-row__name")?.textContent === name,
		) as HTMLElement;
	const shown = (el: Element | null): boolean =>
		el !== null && getComputedStyle(el).display !== "none";
	/** Enough rows of one owner for the list to scroll, so its scrollbar takes from the rows. */
	const fillers = Array.from({ length: 40 }, (_, index) =>
		entry(`z${String(index).padStart(2, "0")}.txt`, "file", 0o100644, { owner: "o", group: "g" }),
	);
	/** The box's width for the list's rows to get `width`, beside the list's scrollbar. */
	const boxFor = (root: HTMLElement, width: number): string => {
		const list = root.querySelector(".files-list") as HTMLElement;
		return `${width + list.offsetWidth - list.clientWidth}px`;
	};

	it("shows the column from 400 px on, and the permissions on hover below", async () => {
		const root = await mountBrowserIn(600, [
			entry("bin", "directory", 0o40755, { owner: "o", group: "g" }),
			entry("notes.md", "file", 0o100644, { owner: "o", group: "g" }),
			entry("boot.ini", "file", null, { attributes: 0x21, owner: "D\\o", group: "D\\g" }),
			entry("unknown", "file", null),
			...fillers,
		]);
		const list = root.querySelector(".files-list") as HTMLElement;
		expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
		const notes = row(root, "notes.md");

		// Below 400 px: no Mode or owner column; the row says them, and its group, on hover.
		root.style.width = boxFor(root, 399);
		await frames();
		expect(list.clientWidth).toBe(399);
		expect(shown(notes.querySelector(".files-row__mode"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__modified"))).toBe(true);
		expect(notes.getAttribute("title")).toBe("Permissions -rw-r--r--\nOwner o\nGroup g");
		expect(row(root, "boot.ini").getAttribute("title")).toBe(
			"Attributes -ar---\nOwner D\\o\nGroup D\\g",
		);
		expect(row(root, "unknown").hasAttribute("title")).toBe(false);

		// From 400 to 479 px: the Mode column, the owner still on hover.
		for (const width of [400, 479]) {
			root.style.width = boxFor(root, width);
			await frames();
			expect(shown(notes.querySelector(".files-row__mode")), `${width}`).toBe(true);
			expect(notes.querySelector(".files-row__mode")?.textContent).toBe("-rw-r--r--");
			expect(shown(notes.querySelector(".files-row__owner")), `${width}`).toBe(false);
			expect(notes.getAttribute("title"), `${width}`).toBe("Owner o\nGroup g");
		}

		// From 480 px: the owner column too, its cell saying it whole on hover; the group on hover.
		root.style.width = boxFor(root, 480);
		await frames();
		expect(list.clientWidth).toBe(480);
		const owner = notes.querySelector(".files-row__owner") as HTMLElement;
		expect(shown(owner)).toBe(true);
		expect(owner.textContent).toBe("o");
		expect(owner.getAttribute("title")).toBe("Owner o");
		expect(owner.getBoundingClientRect().width).toBe(80);
		expect(
			(notes.querySelector(".files-row__name") as HTMLElement).getBoundingClientRect().width,
		).toBeGreaterThanOrEqual(140);
		expect(notes.getAttribute("title")).toBe("Group g");

		// Back to 479 px: the owner column goes and the row says the owner again.
		root.style.width = boxFor(root, 479);
		await frames();
		expect(shown(owner)).toBe(false);
		expect(notes.getAttribute("title")).toBe("Owner o\nGroup g");
	});

	it("keeps the column, with —, for a host that gives no permissions", async () => {
		const root = await mountBrowserIn(400, [
			entry("Users", "directory", null),
			entry("pagefile.sys", "file", null),
		]);
		for (const cell of root.querySelectorAll(".files-row__mode")) {
			expect(shown(cell)).toBe(true);
			expect(cell.textContent).toBe("—");
			expect(cell.getBoundingClientRect().width).toBeGreaterThanOrEqual(50);
		}
		expect(root.querySelectorAll(".files-row__mode")).toHaveLength(2);
		expect(root.querySelectorAll(".files-row[title]")).toHaveLength(0);
	});

	it("measures the list that comes after an empty folder", async () => {
		const listed = [entry("notes.md", "file", 0o100644, { owner: "o", group: "g" })];
		const root = await mountBrowserIn(480, listed);
		expect(shown(row(root, "notes.md").querySelector(".files-row__owner"))).toBe(true);
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/srv/drop", entries: [], truncated: 0 },
		});
		(root.querySelector('button[aria-label="Refresh"]') as HTMLButtonElement).click();
		await frames();
		expect(root.querySelector(".files-list")).toBeNull();
		root.style.width = "399px";
		await frames();
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/srv/drop", entries: listed, truncated: 0 },
		});
		(root.querySelector('button[aria-label="Refresh"]') as HTMLButtonElement).click();
		await frames();
		const notes = row(root, "notes.md");
		expect(shown(notes.querySelector(".files-row__mode"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(false);
		expect(notes.getAttribute("title")).toBe("Permissions -rw-r--r--\nOwner o\nGroup g");
		// The new list is the one measured: widening it brings both columns back.
		root.style.width = "480px";
		await frames();
		expect(shown(notes.querySelector(".files-row__mode"))).toBe(true);
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(true);
	});
});

describe("the columns' widths and choice, in the real layout (#1209)", () => {
	const entry = (name: string, more: Partial<FileEntryView> = {}): FileEntryView => ({
		name,
		kind: "file",
		size: 10,
		mtime: "2026-10-30T10:00:00Z",
		mode: 0o100644,
		attributes: null,
		owner: "o",
		group: "g",
		...more,
	});
	const fillers = Array.from({ length: 40 }, (_, index) =>
		entry(`z${String(index).padStart(2, "0")}.txt`),
	);
	const row = (root: HTMLElement, name: string): HTMLElement =>
		[...root.querySelectorAll<HTMLElement>(".files-row")].find(
			(el) => el.querySelector(".files-row__name")?.textContent === name,
		) as HTMLElement;
	const rect = (el: Element | null): DOMRect => (el as Element).getBoundingClientRect();
	const shown = (el: Element | null): boolean =>
		el !== null && getComputedStyle(el).display !== "none";
	const pointer = (target: Element, type: string, clientX: number): void => {
		target.dispatchEvent(
			new PointerEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 10, button: 0 }),
		);
	};

	it("lines the header's cells up with the rows' cells, a scrollbar or not", async () => {
		const root = await mountBrowserIn(600, [entry("notes.md"), ...fillers]);
		const list = root.querySelector(".files-list") as HTMLElement;
		expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
		const notes = row(root, "notes.md");
		for (const column of ["size", "modified", "mode", "owner"]) {
			const head = rect(root.querySelector(`.files-colhead--${column}`));
			const cell = rect(notes.querySelector(`.files-row__${column}`));
			expect(head.left, column).toBeCloseTo(cell.left, 0);
			expect(head.width, column).toBeCloseTo(cell.width, 0);
		}
		expect(rect(root.querySelector(".files-colhead--name")).left).toBeCloseTo(
			rect(notes.querySelector(".files-row__name")).left,
			0,
		);
	});

	it("widens a column by dragging its edge left, and narrows it dragging right", async () => {
		const root = await mountBrowserIn(600, [entry("notes.md")]);
		const notes = row(root, "notes.md");
		const edge = root.querySelector('[data-resize="size"]') as HTMLElement;
		expect(rect(notes.querySelector(".files-row__size")).width).toBe(52);
		const name = rect(notes.querySelector(".files-row__name")).width;
		pointer(edge, "pointerdown", 300);
		pointer(edge, "pointermove", 270);
		await frames();
		expect(rect(notes.querySelector(".files-row__size")).width).toBe(82);
		expect(rect(root.querySelector(".files-colhead--size")).width).toBe(82);
		// Name takes what the column gives up.
		expect(rect(notes.querySelector(".files-row__name")).width).toBe(name - 30);
		pointer(edge, "pointermove", 320);
		await frames();
		expect(rect(notes.querySelector(".files-row__size")).width).toBe(40);
		pointer(edge, "pointerup", 320);
		await frames();
		expect(edge.getAttribute("aria-valuenow")).toBe("40");
	});

	it("never lets a dragged column past 40 or 400 px", async () => {
		const root = await mountBrowserIn(900, [entry("notes.md")]);
		const edge = root.querySelector('[data-resize="owner"]') as HTMLElement;
		pointer(edge, "pointerdown", 500);
		pointer(edge, "pointermove", 0);
		await frames();
		expect(rect(row(root, "notes.md").querySelector(".files-row__owner")).width).toBe(400);
		pointer(edge, "pointermove", 2000);
		await frames();
		expect(rect(row(root, "notes.md").querySelector(".files-row__owner")).width).toBe(40);
		pointer(edge, "pointerup", 2000);
	});

	it("shows only the chosen columns, and a narrow list still drops some of them", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: { ...DEFAULT_LAYOUT_CONFIG, filesColumns: "modified,owner" },
		};
		const root = await mountBrowserIn(600, [entry("notes.md")]);
		const notes = row(root, "notes.md");
		expect(shown(notes.querySelector(".files-row__size"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__modified"))).toBe(true);
		expect(shown(notes.querySelector(".files-row__mode"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(true);
		// A column not chosen says itself on hover, as one the width drops does.
		expect(notes.getAttribute("title")).toBe("Size 10 B\nPermissions -rw-r--r--\nGroup g");
		root.style.width = "479px";
		await frames();
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__modified"))).toBe(true);
		expect(notes.getAttribute("title")).toBe("Size 10 B\nPermissions -rw-r--r--\nOwner o\nGroup g");
	});

	it("keeps Name at 96 px by dropping the columns dragged too wide, the owner first", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: { ...DEFAULT_LAYOUT_CONFIG, filesOwnerWidth: 300, filesModeWidth: 100 },
		};
		const root = await mountBrowserIn(500, [entry("notes.md")]);
		const notes = row(root, "notes.md");
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(false);
		expect(shown(notes.querySelector(".files-row__mode"))).toBe(true);
		expect(rect(notes.querySelector(".files-row__name")).width).toBeGreaterThanOrEqual(96);
	});

	it("sorts a long list from its headers without losing the rows' place", async () => {
		const root = await mountBrowserIn(600, [
			entry("a-small", { size: 1 }),
			entry("b-big", { size: 999 }),
			...fillers,
		]);
		const list = root.querySelector(".files-list") as HTMLElement;
		list.scrollTop = 300;
		await frames();
		expect(list.scrollTop).toBe(300);
		(root.querySelector('[data-sort="size"]') as HTMLButtonElement).click();
		await frames();
		(root.querySelector('[data-sort="size"]') as HTMLButtonElement).click();
		await frames();
		// By size, descending: b-big, the fillers, a-small last. The row the keyboard was on, a-small
		// (the first by name), is the last of 42 and scrolled into view.
		const small = row(root, "a-small");
		expect(rect(small).top).toBeGreaterThanOrEqual(rect(list).top);
		expect(rect(small).bottom).toBeLessThanOrEqual(rect(list).bottom);
		expect(list.scrollTop).toBeGreaterThan(300);
	});

	it("says the most a column can have, and End and a double click stop there", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: { ...DEFAULT_LAYOUT_CONFIG, filesSizeWidth: 100, filesModifiedWidth: 40 },
		};
		const root = await mountBrowserIn(300, [entry("notes.md")]);
		const size = root.querySelector('[data-resize="size"]') as HTMLElement;
		const modified = root.querySelector('[data-resize="modified"]') as HTMLElement;
		// 300 - 20 - 14 - 8 - 96 Name = 162 for Size and Modified with a gap each.
		// Size beside Modified at 40: 162 - 48 - 8 = 106.
		expect(size.getAttribute("aria-valuemax")).toBe("106");
		// Modified beside Size at 100: 162 - 108 - 8 = 46, under its default 64.
		expect(modified.getAttribute("aria-valuemax")).toBe("46");
		modified.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		await frames();
		expect(modified.getAttribute("aria-valuenow")).toBe("46");
		expect(shown(row(root, "notes.md").querySelector(".files-row__modified"))).toBe(true);
		// End on Size stops at the room Modified leaves it: 162 - 54 - 8 = 100.
		size.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
		await frames();
		expect(size.getAttribute("aria-valuenow")).toBe("100");
	});

	it("keeps the columns shown as a drag found them until it ends", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: { ...DEFAULT_LAYOUT_CONFIG, filesOwnerWidth: 130 },
		};
		const root = await mountBrowserIn(480, [entry("notes.md")]);
		const notes = row(root, "notes.md");
		// 480 - 42 - (52 + 64 + 70 + 130 + 4 gaps) = 90 for Name: the owner does not fit.
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(false);
		const edge = root.querySelector('[data-resize="size"]') as HTMLElement;
		pointer(edge, "pointerdown", 300);
		pointer(edge, "pointermove", 306);
		await frames();
		// Size now 46 would leave Name 96 and bring the owner back, under the pointer: not until the end.
		expect(edge.getAttribute("aria-valuenow")).toBe("46");
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(false);
		pointer(edge, "pointerup", 306);
		await frames();
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(true);
	});

	it("never drags a column wider than the room that keeps it shown", async () => {
		const root = await mountBrowserIn(480, [entry("notes.md")]);
		const notes = row(root, "notes.md");
		const edge = root.querySelector('[data-resize="owner"]') as HTMLElement;
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(true);
		pointer(edge, "pointerdown", 400);
		pointer(edge, "pointermove", 100);
		await frames();
		// 480 - 20 - 14 - 8 = 438; Name keeps 96; Size, Modified and Mode take 52 + 64 + 70 and a gap each.
		expect(shown(notes.querySelector(".files-row__owner"))).toBe(true);
		expect(rect(notes.querySelector(".files-row__owner")).width).toBe(124);
		expect(rect(notes.querySelector(".files-row__name")).width).toBe(96);
		pointer(edge, "pointerup", 100);
		await frames();
		expect(edge.getAttribute("aria-valuenow")).toBe("124");
	});
});

describe("the rows, 28 px each in their box and in their place (#1378)", () => {
	const COUNT = 5_000;
	const name = (index: number): string => `f${String(index).padStart(4, "0")}`;
	const many = (): FileEntryView[] =>
		Array.from({ length: COUNT }, (_, index) => ({
			name: name(index),
			kind: "file",
			size: 10,
			mtime: null,
			mode: null,
			attributes: null,
			owner: null,
			group: null,
		}));
	const nameOf = (el: Element | null): string | null | undefined =>
		el?.closest(".files-row")?.querySelector(".files-row__name")?.textContent;

	it("shows whole the row the keyboard goes to", async () => {
		const root = await mountBrowserIn(480, many());
		const list = root.querySelector(".files-list") as HTMLElement;
		// Ten rows in view: a page is nine.
		list.style.flex = "0 0 280px";
		await frames();
		root.querySelector<HTMLElement>('.files-row[tabindex="0"]')?.focus();
		const seen: (string | null | undefined)[] = [];
		for (const key of ["{End}", "{Home}", "{PageDown}", "{PageDown}"]) {
			await userEvent.keyboard(key);
			await frames();
			const row = document.activeElement as HTMLElement;
			seen.push(nameOf(row));
			const box = row.getBoundingClientRect();
			const view = list.getBoundingClientRect();
			expect(box.height, key).toBe(28);
			expect(box.top, key).toBeGreaterThanOrEqual(view.top - 0.5);
			expect(box.bottom, key).toBeLessThanOrEqual(view.bottom + 0.5);
		}
		expect(seen).toEqual(["f4999", "f0000", "f0009", "f0018"]);
	});

	it("draws the rows in view after a free scroll, each where a click takes it", async () => {
		const root = await mountBrowserIn(480, many());
		const list = root.querySelector(".files-list") as HTMLElement;
		for (const [scrolled, wanted] of [
			[28_009, "f1005"],
			[93_324, "f3337"],
		] as const) {
			list.scrollTop = scrolled;
			await frames();
			const view = list.getBoundingClientRect();
			const x = view.left + 60;
			for (let y = view.top + 1; y < view.top + list.clientHeight - 1; y += 7) {
				const index = Math.floor((y - view.top + scrolled) / 28);
				expect(nameOf(document.elementFromPoint(x, y)), `at ${y - view.top}`).toBe(name(index));
			}
			// 2 px above its bottom edge.
			const aimed = [...root.querySelectorAll(".files-row")].find((el) => nameOf(el) === wanted);
			const edge = (aimed as Element).getBoundingClientRect().bottom - 2;
			(document.elementFromPoint(x, edge) as HTMLElement).click();
			await settle();
			expect([...root.querySelectorAll('.files-row[aria-selected="true"]')].map(nameOf)).toEqual([
				wanted,
			]);
		}
	});

	it("draws the rows of a list made taller, before any scroll", async () => {
		await page.viewport(900, 1_000);
		const root = await mountBrowserIn(480, many());
		root.style.height = "200px";
		const list = root.querySelector(".files-list") as HTMLElement;
		list.scrollTop = 28 * 100;
		await frames();
		root.style.height = "980px";
		await frames();
		expect(list.clientHeight).toBeGreaterThan(800);
		const view = list.getBoundingClientRect();
		const last = document.elementFromPoint(view.left + 60, view.bottom - 5);
		expect(nameOf(last)).toMatch(/^f01[23]\d$/);
	});
});

describe("what stays in view, by the panel's width and language (#1378)", () => {
	const LANGUAGES = ["en", "fr", "es", "de", "pt", "zh", "ja"] as const;
	const DEEP = `/${Array.from({ length: 12 }, (_, i) => `a-long-folder-${i + 1}`).join("/")}`;
	const files: FileEntryView[] = Array.from({ length: 12 }, (_, index) => ({
		name: `a-file-with-a-long-name-${index}.tar.gz`,
		kind: "file",
		size: 10,
		mtime: null,
		mode: null,
		attributes: null,
		owner: null,
		group: null,
	}));

	async function mountDeep(
		width: number,
		maximized: boolean,
		over: PaneBox | null = null,
	): Promise<HTMLElement> {
		useAuthStore().clientId = "ME";
		useWriteLockStore().handleWriteLock(ON_NAS, "ME");
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: DEEP, entries: files, truncated: 0 },
		});
		useFilesPanelStore().browse(ON_NAS, DEEP);
		useFilesPanelStore().togglePin();
		const root = document.createElement("div");
		root.style.cssText = `position: relative; display: flex; width: ${width}px; height: 640px`;
		mountIn(root, () =>
			h(FilesPanel, {
				form: maximized ? "sheet" : over === null ? "docked" : "overlay",
				side: "right",
				width,
				// Pinned to a terminal of another tab: its header has all it can.
				attachedOnScreen: false,
				over,
				maximized,
			}),
		);
		await frames();
		root.querySelector<HTMLElement>(".files-row")?.click();
		root
			.querySelectorAll<HTMLElement>(".files-row")[11]
			?.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }));
		await frames();
		return root;
	}

	for (const language of LANGUAGES) {
		it.each([
			[300, false],
			[420, false],
			[1_100, true],
		])(`keeps every control inside, words whole, at %i px: ${language}`, async (width, full) => {
			await page.viewport(1_200, 700);
			await useDisplayLanguageStore().choose(language);
			const root = await mountDeep(width, full);
			const panel = (root.querySelector(".files-panel") as Element).getBoundingClientRect();
			expect(panel.width).toBe(width);
			const controls = [
				...root.querySelectorAll(
					".files-header button, .files-pathbar > *:not([hidden]), .files-actions button",
				),
			];
			// Show terminal, pin, maximize, close; Up, the path, Refresh, Follow; Upload, Download,
			// New folder, Clear selection.
			expect(controls).toHaveLength(12);
			for (const control of controls) {
				const box = control.getBoundingClientRect();
				const what = control.getAttribute("aria-label") ?? control.textContent;
				expect(box.width, `${what}`).toBeGreaterThanOrEqual(20);
				expect(box.left, `${what}`).toBeGreaterThanOrEqual(panel.left);
				expect(box.right, `${what}`).toBeLessThanOrEqual(panel.right);
				expect(box.top, `${what}`).toBeGreaterThanOrEqual(panel.top);
				expect(box.bottom, `${what}`).toBeLessThanOrEqual(panel.bottom);
				if (control.matches("button")) {
					expect(control.scrollWidth, `${what} is cut`).toBeLessThanOrEqual(control.clientWidth);
				}
			}
			// Upload, Download, New folder, as they are read: by line, then from the left.
			const places = [
				"[data-files-upload]",
				"[data-files-download]",
				".files-actions__new-folder",
			].map((each) => (root.querySelector(each) as Element).getBoundingClientRect());
			for (const [i, box] of places.entries()) {
				const before = places[i - 1];
				if (before === undefined) continue;
				expect(box.top > before.top || box.left >= before.right).toBe(true);
			}
		});
	}

	it.each(LANGUAGES)(
		"keeps the header of the writer's panel inside, words whole, at 300 px: %s",
		async (language) => {
			await useDisplayLanguageStore().choose(language);
			const store = useFilesPanelStore();
			store.close();
			store.takeWriterPanel(ON_NAS, true);
			store.openFor(null);
			const root = await mountPanel(BUNDLED_THEMES.nord as (typeof BUNDLED_THEMES)[string], {
				form: "overlay",
			});
			const panel = (root.querySelector(".files-panel") as Element).getBoundingClientRect();
			expect(root.querySelector(".files-header__owner")).not.toBeNull();
			const controls = [...root.querySelectorAll(".files-header button")];
			// Dock here, pin, maximize, close.
			expect(controls).toHaveLength(4);
			for (const control of controls) {
				const box = control.getBoundingClientRect();
				expect(box.left).toBeGreaterThanOrEqual(panel.left);
				expect(box.right).toBeLessThanOrEqual(panel.right);
				expect(box.top).toBeGreaterThanOrEqual(panel.top);
				expect(box.bottom).toBeLessThanOrEqual(panel.bottom);
				expect(control.scrollWidth).toBeLessThanOrEqual(control.clientWidth);
			}
		},
	);

	it.each(["{Enter}", " ", "{ArrowDown}"])(
		"opens Upload's menu on its first entry with the key “%s”",
		async (pressed) => {
			const root = await mountDeep(300, false);
			root.querySelector<HTMLElement>("[data-files-upload]")?.focus();
			await userEvent.keyboard(pressed);
			await frames();
			expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
			expect(document.activeElement?.textContent?.trim()).toBe("Files…");
		},
	);

	it("keeps the scope question's title and buttons in view while it scrolls", async () => {
		useFilesPanelStore().setOptionsExpanded(true);
		const root = await mountPanel(BUNDLED_THEMES.nord as (typeof BUNDLED_THEMES)[string], {
			height: 380,
		});
		root.querySelector<HTMLElement>('.files-option input[role="switch"]')?.click();
		await settle();
		const options = root.querySelector(".files-options") as HTMLElement;
		const question = root.querySelector(".files-scope") as HTMLElement;
		// Opened below what was in view, it is brought there whole.
		const opened = question.getBoundingClientRect();
		const around = options.getBoundingClientRect();
		expect(opened.top).toBeGreaterThanOrEqual(around.top - 1);
		expect(opened.bottom).toBeLessThanOrEqual(around.bottom + 1);
		// Warnings enough for the question not to fit.
		for (let i = 0; i < 6; i++) {
			const more = document.createElement("p");
			more.textContent = "Everywhere also drops this host's own value, and this terminal's.";
			question.querySelector(".files-scope__choices")?.before(more);
		}
		const title = question.querySelector(".files-scope__ask") as Element;
		const buttons = question.querySelector(".files-scope__choices") as Element;
		const view = options.getBoundingClientRect();
		const start = question.getBoundingClientRect().top - view.top + options.scrollTop;
		const room = question.offsetHeight - options.clientHeight;
		expect(room).toBeGreaterThan(40);
		for (const share of [0, 0.5, 1]) {
			options.scrollTop = start + room * share;
			await frames();
			for (const el of [title, buttons]) {
				const box = el.getBoundingClientRect();
				expect(box.top, `${el.className} at ${share}`).toBeGreaterThanOrEqual(view.top - 1);
				expect(box.bottom, `${el.className} at ${share}`).toBeLessThanOrEqual(view.bottom + 1);
				const shown = document.elementFromPoint(box.left + 4, box.top + box.height / 2);
				expect(el.contains(shown), `${el.className} is covered at ${share}`).toBe(true);
			}
		}
	});

	describe.each([
		["the narrowest panel", { form: "docked", width: 300, height: 450 }],
		// `mountPanel` leaves 20 px beside the width it is given, which a sheet fills.
		["a sheet 360 px wide", { form: "sheet", width: 340, height: 480 }],
	] as const)("a question in %s, very low, its files at their least", (_, size) => {
		it.each(LANGUAGES.flatMap((language) => [[language, 1] as const, [language, 2] as const]))(
			"shows its title and buttons whole, and gives the room back: %s, warnings: %i",
			async (language, warnings) => {
				await page.viewport(1_200, 700);
				await useDisplayLanguageStore().choose(language);
				const [host] = useHostsStore().hosts;
				if (host !== undefined)
					host.label = "backup-server-with-a-very-long-name.internal.example.com";
				if (warnings === 1) {
					// Only the host has a value of its own: Everywhere alone drops something.
					mocks.hubFetch.mockImplementation(async (url: unknown) => {
						const answer = await answerCascade(url);
						if (!answer.ok) return answer;
						const { terminal } = await answer.json();
						return new Response(JSON.stringify({ terminal: { ...terminal, channel: {} } }));
					});
				}
				useAuthStore().clientId = "ME";
				useWriteLockStore().handleWriteLock(ON_NAS, "ME");
				mocks.listHostFiles.mockResolvedValue({
					ok: true,
					value: { path: "/srv/drop", entries: files, truncated: 0 },
				});
				useFilesPanelStore().setTransfersShare(0.7);
				const root = await mountPanel(BUNDLED_THEMES.nord as (typeof BUNDLED_THEMES)[string], size);
				await frames();
				const places = () =>
					[".files-pathbar", ".files-actions", ".files-options", ".files-transfers"].map((each) => {
						const { top, bottom } = (root.querySelector(each) as Element).getBoundingClientRect();
						return [each, top, bottom];
					});
				const before = places();

				// Follow the terminal's directory.
				const follow = root.querySelectorAll<HTMLElement>('.files-option input[role="switch"]')[1];
				follow?.click();
				await frames();
				expect(root.querySelectorAll(".files-scope__drops")).toHaveLength(warnings);
				const title = root.querySelector(".files-scope__ask") as HTMLElement;
				const choices = root.querySelector(".files-scope__choices") as HTMLElement;
				const buttons = [...choices.querySelectorAll("button")];
				expect(buttons).toHaveLength(3);
				expect(title.getBoundingClientRect().bottom).toBeLessThanOrEqual(
					choices.getBoundingClientRect().top,
				);
				for (const el of [title, choices, ...buttons]) {
					const box = el.getBoundingClientRect();
					for (const around of [".files-options", ".files-part", ".files-panel"]) {
						const view = (root.querySelector(around) as Element).getBoundingClientRect();
						const what = `${el.className} in ${around}`;
						expect(box.top, what).toBeGreaterThanOrEqual(view.top);
						expect(box.bottom, what).toBeLessThanOrEqual(view.bottom);
						expect(box.left, what).toBeGreaterThanOrEqual(view.left);
						expect(box.right, what).toBeLessThanOrEqual(view.right);
					}
				}
				for (const el of [title, ...buttons]) {
					const box = el.getBoundingClientRect();
					const shown = document.elementFromPoint(
						box.left + box.width / 2,
						box.top + box.height / 2,
					);
					expect(el.contains(shown), `${el.textContent} is covered`).toBe(true);
				}

				await userEvent.keyboard("{Escape}");
				await frames();
				expect(root.querySelector(".files-scope")).toBeNull();
				expect(document.activeElement).toBe(follow);
				expect(places()).toEqual(before);
			},
		);
	});

	it("keeps the list in view under a question, in a panel of an ordinary height", async () => {
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/srv/drop", entries: files, truncated: 0 },
		});
		const root = await mountPanel(BUNDLED_THEMES.nord as (typeof BUNDLED_THEMES)[string], {
			height: 800,
		});
		root.querySelector<HTMLElement>('.files-option input[role="switch"]')?.click();
		await frames();
		expect(root.querySelector(".files-scope")).not.toBeNull();
		// Three rows of 28 px.
		expect(root.querySelector(".files-list")?.clientHeight).toBeGreaterThanOrEqual(84);
	});

	/** The path as it is drawn: whole folders, "…" for those left out, and whether each is whole. */
	const pathShown = (root: HTMLElement): { text: string[]; cut: string[] } => {
		const view = (root.querySelector(".files-crumbs") as HTMLElement).getBoundingClientRect();
		const drawn = [...root.querySelectorAll<HTMLElement>(".files-crumbs button")].filter((el) =>
			el.checkVisibility({ visibilityProperty: true }),
		);
		const name = (el: HTMLElement) => (el.textContent ?? "").trim();
		const cut = drawn.filter((el) => {
			const box = el.getBoundingClientRect();
			const outside = box.left < view.left - 0.5 || box.right > view.right + 0.5;
			return outside || el.scrollWidth > el.clientWidth;
		});
		return { text: drawn.map(name), cut: cut.map(name) };
	};

	it("shows whole folders, the last always, and … for those that do not fit", async () => {
		const root = await mountDeep(300, false);
		expect(pathShown(root)).toEqual({ text: ["…", "a-long-folder-12"], cut: [] });
		const panel = root.querySelector(".files-panel") as HTMLElement;
		panel.style.width = "560px";
		await frames();
		expect(pathShown(root)).toEqual({
			text: ["…", "a-long-folder-10", "a-long-folder-11", "a-long-folder-12"],
			cut: [],
		});
		// Wide enough for the whole path, then narrow again: as the panel maximized, then put back.
		panel.style.width = "3000px";
		await frames();
		const all = Array.from({ length: 12 }, (_, i) => `a-long-folder-${i + 1}`);
		expect(pathShown(root)).toEqual({ text: ["/", ...all], cut: [] });
		panel.style.width = "300px";
		await frames();
		expect(pathShown(root)).toEqual({ text: ["…", "a-long-folder-12"], cut: [] });
	});

	it("never cuts a folder at any width of the panel", async () => {
		const root = await mountDeep(300, false);
		const panel = root.querySelector(".files-panel") as HTMLElement;
		const seen = new Set<number>();
		for (let width = 300; width < 1_000; width += 13) {
			panel.style.width = `${width}px`;
			await new Promise((resolve) => requestAnimationFrame(resolve));
			const { text, cut } = pathShown(root);
			expect(cut, `at ${width} px`).toEqual([]);
			expect(text.at(-1)).toBe("a-long-folder-12");
			seen.add(text.length);
		}
		expect(seen.size).toBeGreaterThan(3);
	});

	it("does not open the menu again when the path is folded again", async () => {
		const root = await mountDeep(300, false);
		const panel = root.querySelector(".files-panel") as HTMLElement;
		(root.querySelector(".files-crumbs__more button") as HTMLElement).click();
		await frames();
		expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
		for (const width of ["3000px", "300px"]) {
			panel.style.width = width;
			await frames();
			expect(document.querySelector('[role="menu"]')).toBeNull();
		}
	});

	it("ends a current folder too long for the bar with an ellipsis, its name on hover", async () => {
		const root = await mountDeep(300, false);
		const name = `the-current-folder-${"x".repeat(80)}`;
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: `/srv/${name}`, entries: files, truncated: 0 },
		});
		useFilesPanelStore().browse(ON_NAS, `/srv/${name}`);
		await frames();
		const { text, cut } = pathShown(root);
		expect(text).toEqual(["…", name]);
		expect(cut).toEqual([name]);
		const last = root.querySelector<HTMLElement>('.files-crumb[aria-current="location"]');
		const bar = (root.querySelector(".files-crumbs") as HTMLElement).getBoundingClientRect();
		expect(last?.getBoundingClientRect().right).toBeLessThanOrEqual(bar.right + 0.5);
		expect(last?.getBoundingClientRect().width).toBeGreaterThan(60);
		expect(getComputedStyle(last as HTMLElement).textOverflow).toBe("ellipsis");
		expect(getComputedStyle(last as HTMLElement).overflowX).toBe("hidden");
		expect(last?.title).toBe(name);
	});

	it("opens a folder left out of the path with the keyboard", async () => {
		const root = await mountDeep(300, false);
		(root.querySelector('.files-pathbar > [aria-label="Up one folder"]') as HTMLElement).focus();
		await userEvent.keyboard("{Tab}");
		const more = document.activeElement as HTMLElement;
		expect(more.getAttribute("aria-label")).toBe("Folders above");
		await userEvent.keyboard("{Enter}");
		await frames();
		const entries = [...document.querySelectorAll('[role="menuitem"]')];
		expect(entries.map((el) => el.textContent?.trim())).toEqual([
			"/",
			...Array.from({ length: 11 }, (_, i) => `a-long-folder-${i + 1}`),
		]);
		await userEvent.keyboard("{Escape}");
		await frames();
		expect(document.activeElement).toBe(more);
		await useDisplayLanguageStore().choose("fr");
		await frames();
		expect(more.getAttribute("aria-label")).toBe("Dossiers parents");
		await userEvent.keyboard("{Enter}");
		await frames();
		await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
		await frames();
		expect(mocks.listHostFiles.mock.calls.at(-1)?.[1]).toBe("/a-long-folder-1/a-long-folder-2");
		expect(document.querySelector('[role="menu"]')).toBeNull();
	});

	it("gives the keyboard to the folder chosen in the menu when … goes with the shorter path", async () => {
		const root = await mountDeep(300, false);
		(root.querySelector(".files-crumbs__more button") as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await frames();
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/a-long-folder-1", entries: files, truncated: 0 },
		});
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await frames();
		expect(pathShown(root).text).toEqual(["/", "a-long-folder-1"]);
		expect(document.activeElement?.textContent?.trim()).toBe("a-long-folder-1");
	});

	it("keeps the scroll and the keyboard where they are when an upload lists the folder again", async () => {
		const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
		const listed = (touched: number | null): FileEntryView[] =>
			Array.from({ length: 60 }, (_, i) => ({
				name: `f${String(i).padStart(2, "0")}`,
				kind: "file",
				size: 1,
				mtime: at(i === touched ? 28 : 1 + (i % 20)),
				mode: null,
				attributes: null,
				owner: null,
				group: null,
			}));
		const root = await mountDeep(420, false);
		const store = useFilesPanelStore();
		store.sortFilesBy("modified");
		const list = async (touched: number | null) =>
			mocks.listHostFiles.mockResolvedValue({
				ok: true,
				value: { path: DEEP, entries: listed(touched), truncated: 0 },
			});
		await list(null);
		root.querySelector<HTMLElement>('[aria-label="Refresh"]')?.click();
		await frames();
		const box = root.querySelector(".files-list") as HTMLElement;
		box.scrollTop = 300;
		await frames();
		const row = [...root.querySelectorAll<HTMLElement>(".files-row")].find(
			(el) => el.getBoundingClientRect().top > box.getBoundingClientRect().top + 40,
		) as HTMLElement;
		row.click();
		row.focus({ preventScroll: true });
		await frames();
		const name = row.querySelector(".files-row__name")?.textContent ?? "";
		const scrolled = box.scrollTop;
		// The file with the keyboard is the one replaced: it goes last, by its new date.
		await list(Number(name.slice(1)));
		(useTransfersStore().uploads as UploadView[]).push({
			id: "T1",
			hostId: NAS,
			channelId: ON_NAS,
			dir: DEEP,
			label: name,
			items: [{ itemId: 0, relPath: name, kind: "file", size: 1, state: "placed", acked: 1 }],
			sender: true,
			notResumable: false,
			seq: 1,
			folderConflicts: [],
			rate: 0,
			totals: { files: 1, bytes: 1, acked: 1, states: { placed: 1 } },
		});
		await frames();
		const focused = document.activeElement as HTMLElement;
		expect(focused.querySelector(".files-row__name")?.textContent).toBe(name);
		expect(focused.dataset.index).toBe("59");
		expect(box.scrollTop).toBe(scrolled);
	});

	it.each([
		["at the window's left", "left: 0; top: 0; bottom: 0; width: 300px", null],
		["at the window's right", "right: 0; top: 0; bottom: 0; width: 300px", null],
		[
			"floating at its bottom",
			"inset: 0",
			{ left: 600, right: 0, top: 400, bottom: 0, width: 300 },
		],
	])("opens its menus whole inside the window, the panel %s", async (_, place, over) => {
		await page.viewport(900, 640);
		// Only the lines of Options and Transfers under the actions: the least room there is.
		useFilesPanelStore().setTransfersCollapsed(true);
		useFilesPanelStore().setOptionsExpanded(false);
		const root = await mountDeep(300, false, over);
		root.style.cssText = `position: fixed; display: flex; ${place}`;
		await frames();
		const floats = root.querySelector(".files-panel")?.matches(".files-panel--overlay");
		expect(floats).toBe(over !== null);
		const menu = () => document.querySelector('[role="menu"]') as HTMLElement;
		const inside = (el: HTMLElement): void => {
			const box = el.getBoundingClientRect();
			expect(box.width).toBeGreaterThan(100);
			expect(box.left).toBeGreaterThanOrEqual(0);
			expect(box.top).toBeGreaterThanOrEqual(0);
			expect(box.right).toBeLessThanOrEqual(window.innerWidth);
			expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
		};
		const headers = [...root.querySelectorAll<HTMLElement>(".files-sort")].filter((el) =>
			el.checkVisibility(),
		);
		expect(headers.length).toBeGreaterThan(1);
		for (const header of [headers[0], headers.at(-1)]) {
			const box = (header as HTMLElement).getBoundingClientRect();
			const at = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
			// The header is really what is there.
			expect(header?.contains(document.elementFromPoint(at.clientX, at.clientY))).toBe(true);
			header?.focus();
			header?.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...at }),
			);
			await frames();
			inside(menu());
			// A press takes the keyboard to the column pressed, not only to the first.
			const third = menu().querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')[2];
			await userEvent.click(third as HTMLElement);
			await frames();
			expect(third?.getAttribute("aria-checked")).toBe("false");
			expect(document.activeElement).toBe(third);
			await userEvent.keyboard("{Enter}");
			await frames();
			expect(third?.getAttribute("aria-checked")).toBe("true");
			inside(menu());
			expect(document.activeElement).toBe(third);
			await userEvent.keyboard("{Escape}");
			await frames();
			expect(menu()).toBeNull();
			expect(document.activeElement).toBe(header);
		}
		// Nothing selected, so that no line stands under the actions.
		root.querySelector<HTMLElement>(".files-actions__note button")?.click();
		await frames();
		const upload = root.querySelector("[data-files-upload]") as HTMLElement;
		upload.click();
		await frames();
		inside(menu());
		// Beside its button, not over it.
		const [own, button] = [menu().getBoundingClientRect(), upload.getBoundingClientRect()];
		expect(own.bottom <= button.top || own.top >= button.bottom).toBe(true);
		await userEvent.keyboard("{Escape}");
	});
});

describe("the pause buttons' text", () => {
	const PAUSE =
		"Finish the files being transferred now, then pause. No other file starts until you resume.";
	const PAUSE_NOW =
		"Stop right away. The unfinished files continue from where they stopped when you resume.";
	let shell: ShellDownloads;
	let stop: () => void;
	let root: HTMLElement;

	const main = () => root.querySelector("[data-download-main]") as HTMLButtonElement;
	/** The element the button names as its description. */
	const hint = () => document.getElementById(main().getAttribute("aria-describedby") ?? "");
	const seen = () => {
		const box = hint();
		return box?.checkVisibility() ? box.textContent : null;
	};
	const progress = async (
		written: number,
		status: "running" | "pausing" | "paused" = "running",
	) => {
		shell.say([
			listedDownload("logs", ["under_way", "waiting"], {
				hostId: NAS,
				terminal: ON_NAS,
				written,
				status,
			}),
		]);
		await settle();
	};

	beforeEach(async () => {
		shell = new ShellDownloads();
		stop = useDownloadsStore().follow(shell);
		root = document.createElement("div");
		root.style.cssText = "width: 320px; height: 300px; margin: 60px";
		mountIn(root, () => h(TransfersPart, { focusedChannelId: ON_NAS }));
		await settle();
		await progress(1);
		await userEvent.unhover(main());
	});
	afterEach(async () => {
		stop();
		await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
	});

	describe("pause tooltips", () => {
		it("show on hover, stay with the pointer on the text, and go when it leaves both", async () => {
			expect(seen()).toBeNull();
			expect(main().title).toBe("");
			await userEvent.hover(main());
			expect(seen()).toBe(PAUSE);
			await userEvent.hover(hint() as HTMLElement);
			expect(seen()).toBe(PAUSE);
			await userEvent.hover(root.querySelector(".transfers__toggle") as HTMLElement);
			expect(seen()).toBeNull();
		});

		it("stay when the focus leaves with the pointer on them, until Esc", async () => {
			main().focus();
			await userEvent.hover(main());
			main().blur();
			await settle();
			expect(seen()).toBe(PAUSE);
			await userEvent.keyboard("{Escape}");
			expect(seen()).toBeNull();
		});

		it("show on focus, and stay when the pointer leaves", async () => {
			main().focus();
			await settle();
			expect(seen()).toBe(PAUSE);
			await userEvent.hover(main());
			await userEvent.hover(root.querySelector(".transfers__toggle") as HTMLElement);
			expect(seen()).toBe(PAUSE);
			main().blur();
			await settle();
			expect(seen()).toBeNull();
		});

		it.each([
			["disconnected", "Connect and resume"],
			["active", "Resume"],
		] as const)("are the same element after ten updates, host %s", async (session, resume) => {
			useHostsStore().updateSessionStatus(NAS, session);
			await settle();
			main().focus();
			await settle();
			const button = main();
			const box = hint();
			for (let written = 2; written < 12; written++) await progress(written);
			expect(seen()).toBe(PAUSE);
			expect(main()).toBe(button);
			expect(hint()).toBe(box);
			await progress(12, "pausing");
			expect(main().textContent?.trim()).toBe("Pause now");
			expect(seen()).toBe(PAUSE_NOW);
			expect(document.activeElement).toBe(button);
			await progress(12, "paused");
			expect(main().textContent?.trim()).toBe(resume);
			expect(main()).toBe(button);
			expect(document.activeElement).toBe(button);
		});

		it("hide on Esc without moving the focus, until the pointer or the focus comes back", async () => {
			main().focus();
			await settle();
			// The app leaves this Esc to the text (App.vue, ownsEscape), and takes the next.
			expect(main().closest("[data-own-escape]")).not.toBeNull();
			await userEvent.keyboard("{Escape}");
			expect(main().closest("[data-own-escape]")).toBeNull();
			expect(seen()).toBeNull();
			expect(document.activeElement).toBe(main());
			await progress(50);
			expect(seen()).toBeNull();
			await userEvent.hover(main());
			expect(seen()).toBe(PAUSE);
			await userEvent.keyboard("{Escape}");
			await userEvent.hover(root.querySelector(".transfers__toggle") as HTMLElement);
			main().blur();
			main().focus();
			await settle();
			expect(seen()).toBe(PAUSE);
		});
	});

	it("a Space held then released on Pause gives one order", async () => {
		main().focus();
		const key = { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
		const down = { ...key, type: "keyDown", text: " " } as const;
		await cdp().send("Input.dispatchKeyEvent", down);
		await cdp().send("Input.dispatchKeyEvent", { ...down, autoRepeat: true });
		await cdp().send("Input.dispatchKeyEvent", { ...down, autoRepeat: true });
		await cdp().send("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
		await settle();
		expect(shell.orders).toEqual([["logs", { order: "pause" }]]);
		expect(document.activeElement).toBe(main());
	});

	it("Discard says what it removes: on hover, and under it without hover", async () => {
		shell.say([
			listedDownload("logs", ["failed"], {
				hostId: NAS,
				terminal: ON_NAS,
				status: "ended",
				holdsPartial: true,
			}),
		]);
		await settle();
		const discard = root.querySelector("[data-download-discard]") as HTMLElement;
		const said = document.getElementById(discard.getAttribute("aria-describedby") ?? "");
		expect(said?.textContent).toBe("Removes the files that could not be saved under their names");
		expect(said?.checkVisibility()).toBe(false);
		await userEvent.hover(discard);
		expect(said?.checkVisibility()).toBe(true);
		await userEvent.unhover(discard);
		expect(said?.checkVisibility()).toBe(false);

		await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
		await frames();
		expect(said?.checkVisibility()).toBe(true);
		expect(said?.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			discard.getBoundingClientRect().bottom,
		);
	});

	it("pause text without hover: under each button, always", async () => {
		// A touch screen, the emulation of which leaves nothing to hover with.
		await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
		await frames();
		expect(window.matchMedia("(hover: none)").matches).toBe(true);
		const under = () =>
			(hint() as HTMLElement).getBoundingClientRect().top >= main().getBoundingClientRect().bottom;
		expect([seen(), under()]).toEqual([PAUSE, true]);
		await progress(20, "pausing");
		expect([seen(), under()]).toEqual([PAUSE_NOW, true]);
	});
});
