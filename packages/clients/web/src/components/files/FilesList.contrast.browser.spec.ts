/**
 * The files panel's header, path, list, actions and options (#1378) in every theme, bundled or a
 * user's: each text reads at 4.5:1 on what it is drawn on, in every state of the control that
 * carries it, 3:1 when disabled; the marks that are not texts reach 3:1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

const mocks = vi.hoisted(() => ({ listHostFiles: vi.fn(), hubFetch: vi.fn() }));

vi.mock("../../utils/host-files.js", () => ({
	listHostFiles: mocks.listHostFiles,
	createHostFolder: vi.fn(async () => ({ ok: false, code: "EXISTS", message: "It exists" })),
	readHostTree: vi.fn(),
	HUB_UNREACHABLE: "HUB_UNREACHABLE",
}));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import "../../styles/base.css";
import type { LastermTheme } from "@lasterm/shared";
import { useAuthStore } from "../../stores/auth.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { contrastRatio } from "../../stores/theme.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import {
	coloursIn,
	drawnGround,
	EVERY_THEME,
	inEachState,
	over,
	type Rgb,
	textContrast,
	textsIn,
	withoutTransitions,
} from "../calm-look.fixture.js";
import {
	answerCascade,
	frames,
	mountPanel,
	ON_NAS,
	openPanelStores,
	settle,
	unmountPanel,
} from "./files-panel.fixture.js";

const TEXT = 4.5;
const MARK = 3;

let root: HTMLElement;
let still: HTMLStyleElement;

const file = (name: string, kind: "file" | "directory" | "symlink" = "file") => ({
	name,
	kind,
	size: kind === "directory" ? null : 1_234,
	mtime: "2026-12-01T10:00:00Z",
	mode: 0o100644,
	attributes: null,
	owner: "o",
	group: "g",
});

function lists(truncated = 0, entries = [file("www", "directory"), file("a.txt"), file("b.txt")]) {
	mocks.listHostFiles.mockResolvedValue({
		ok: true,
		value: { path: "/srv/drop", entries, truncated },
	});
}

beforeEach(() => {
	still = withoutTransitions();
	openPanelStores();
	mocks.hubFetch.mockImplementation(answerCascade);
	useAuthStore().clientId = "ME";
	useWriteLockStore().handleWriteLock(ON_NAS, "ME");
	useFilesPanelStore().browse(ON_NAS, "/srv/drop");
	lists();
});

afterEach(() => {
	unmountPanel();
	still.remove();
	vi.useRealTimers();
});

const part = (): HTMLElement => root.querySelector('[data-files-part="files"]') as HTMLElement;
const one = (selector: string): HTMLElement => {
	const found = document.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};
const named = (within: string, text: string): HTMLElement => {
	const found = [...one(within).querySelectorAll<HTMLElement>("button")].find(
		(el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim() === text,
	);
	if (found === undefined) throw new Error(`no ${text} in ${within}`);
	return found;
};

/** Neither `el` nor what it is in is faded. */
function isWhole(el: Element, what: string): void {
	for (let at: Element | null = el; at !== null; at = at.parentElement) {
		expect(getComputedStyle(at).opacity, `${what} is faded`).toBe("1");
	}
}

/** Every text of `within` reads, and none is faded, whatever its contrast then is. */
function reads(within: Element, state: string): void {
	const texts = textsIn(within);
	expect(texts.length, `${state}: no text`).toBeGreaterThan(0);
	for (const el of texts) {
		// The host's badge has the host's own colour.
		if (el.closest(".host-badge") !== null) continue;
		const what = `${state}: “${el.textContent?.trim().slice(0, 40)}”`;
		const least = el.closest(":disabled") === null ? TEXT : MARK;
		expect(textContrast(el), what).toBeGreaterThanOrEqual(least);
		isWhole(el, what);
	}
	for (const field of within.querySelectorAll<HTMLInputElement>("input.app-field")) {
		expect(getComputedStyle(field).opacity, `${state}: a field is faded`).toBe("1");
		expect(getComputedStyle(field, "::placeholder").opacity, `${state}: its placeholder`).toBe("1");
	}
	for (const field of within.querySelectorAll("input[placeholder]")) {
		expect(textContrast(field, "::placeholder"), `${state}: a placeholder`).toBeGreaterThanOrEqual(
			TEXT,
		);
	}
}

/** The keyboard on `el`, its ring shown. */
async function focusOn(el: HTMLElement): Promise<void> {
	await userEvent.keyboard("{Tab}");
	el.focus();
	expect(el.matches(":focus-visible"), `${el.className} has the keyboard`).toBe(true);
}

/** The contrast of a colour drawn on `ground`. */
function mark(css: string, ground: Rgb): number {
	const colour = coloursIn(css)[0];
	if (colour === undefined) throw new Error(`cannot read ${css}`);
	return contrastRatio(over(colour, ground), ground);
}

async function open(
	theme: LastermTheme,
	options: Parameters<typeof mountPanel>[1] = {},
): Promise<void> {
	root = await mountPanel(theme, { width: 560, ...options });
	await frames();
}

const row = (name: string): HTMLElement =>
	[...root.querySelectorAll<HTMLElement>(".files-row")].find(
		(el) => el.querySelector(".files-row__name")?.textContent === name,
	) as HTMLElement;

describe.each(Object.entries(EVERY_THEME))("in %s", (_, theme) => {
	it("reads the list and its actions in every state, and marks the selected row", async () => {
		await open(theme);
		row("a.txt").click();
		row("b.txt").dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
		await settle();
		reads(part(), "several selected");
		for (const [what, el] of [
			["a row", row("www")],
			["a selected row", row("b.txt")],
			["a folder of the path", named(".files-crumbs", "srv")],
			["the last folder of the path", named(".files-crumbs", "drop")],
			["the sorted header", one('[data-sort="name"]')],
			["another header", one('[data-sort="size"]')],
			["Upload", one("[data-files-upload]")],
			["Clear selection", named(".files-actions", "Clear selection")],
			["the options' line", one(".files-options__toggle")],
			["Follow", one(".files-follow")],
		] as const) {
			await inEachState(el, (state) => reads(el, `${what}, ${state}`));
			await focusOn(el);
			reads(el, `${what}, focused`);
		}
		// Icons alone: their drawing takes the text's colour.
		for (const el of [
			named(".files-pathbar", "Up one folder"),
			named(".files-pathbar", "Refresh"),
			named(".files-actions", "New folder"),
			named(".files-header", "Close the files panel"),
		]) {
			await inEachState(el, (state) => {
				const ratio = mark(getComputedStyle(el).color, drawnGround(el));
				expect(ratio, `${el.getAttribute("aria-label")}, ${state}`).toBeGreaterThanOrEqual(TEXT);
			});
		}

		const chosen = row("b.txt");
		chosen.focus();
		await inEachState(chosen, (state) => {
			const ground = drawnGround(chosen);
			const own = getComputedStyle(chosen, "::before");
			expect([own.width, own.height, own.left, own.content], state).toEqual([
				"3px",
				"16px",
				"0px",
				'""',
			]);
			expect(mark(own.backgroundColor, ground), `its mark, ${state}`).toBeGreaterThanOrEqual(MARK);
			reads(chosen, `focused and selected, ${state}`);
		});
		// The ring is for the keyboard.
		chosen.focus();
		await userEvent.keyboard("{ArrowUp}");
		await frames();
		const focused = document.activeElement as HTMLElement;
		expect(focused.matches(".files-row--selected:focus-visible")).toBe(true);
		await inEachState(
			focused,
			(state) => {
				const ring = getComputedStyle(focused);
				expect([ring.outlineStyle, ring.outlineWidth], state).toEqual(["solid", "2px"]);
				expect(mark(ring.outlineColor, drawnGround(focused)), `the ring, ${state}`).toBeGreaterThan(
					MARK - 0.001,
				);
			},
			{ press: false },
		);
	});

	it("reads Download with a file selected", async () => {
		await open(theme);
		row("a.txt").click();
		await settle();
		const button = one("[data-files-download]");
		expect(button.matches(":disabled")).toBe(false);
		await inEachState(button, (state) => reads(button, `Download, ${state}`));
		await focusOn(button);
		reads(button, "Download, focused");
	});

	it("outlines what is pressed: pinned, and following", async () => {
		await open(theme);
		useFilesPanelStore().togglePin();
		useFilesPanelStore().setLiveCwd(ON_NAS, { cwd: "/srv/drop", state: "live" } as never);
		useFilesPanelStore().follow(ON_NAS);
		await frames();
		for (const el of [one('.files-header [aria-pressed="true"]'), one(".files-follow")]) {
			expect(el.getAttribute("aria-pressed")).toBe("true");
			await inEachState(el, (state) => {
				const drawn = getComputedStyle(el);
				expect([drawn.borderTopStyle, drawn.borderTopWidth], state).toEqual(["solid", "1px"]);
				const edge = drawn.borderTopColor;
				expect(mark(edge, drawnGround(el)), `inside, ${state}`).toBeGreaterThanOrEqual(MARK);
				expect(mark(edge, drawnGround(el.parentElement)), state).toBeGreaterThanOrEqual(MARK);
				if (el.matches(".files-follow")) reads(el, `Following, ${state}`);
			});
		}
	});

	it("reads what a reader finds, and what is disabled", async () => {
		useWriteLockStore().handleWriteLock(ON_NAS, "ANOTHER");
		lists(12, []);
		await open(theme);
		expect(part().textContent).toContain("This folder is empty.");
		reads(part(), "a reader's empty folder");
		for (const el of [one("[data-files-upload]"), one("[data-files-download]")]) {
			expect(el.matches(":disabled")).toBe(true);
			await inEachState(el, (state) => reads(el, `disabled, ${state}`));
		}
		const ask = named(".files-actions", "Request write");
		await inEachState(ask, (state) => reads(ask, `Request write, ${state}`));
	});

	it("reads the new folder's field, its refusal, and the path as a field", async () => {
		await open(theme);
		named(".files-actions", "New folder").click();
		await settle();
		const field = one('input[aria-label="New folder name"]') as HTMLInputElement;
		for (const el of [
			field,
			named(".files-actions", "Cancel"),
			named(".files-actions", "Create"),
		]) {
			await inEachState(el, (state) => {
				if (el !== field) return reads(el, `the field's button, ${state}`);
				expect(textContrast(el, "::placeholder"), state).toBeGreaterThanOrEqual(TEXT);
				isWhole(el, `the empty field, ${state}`);
				expect(getComputedStyle(el, "::placeholder").opacity, state).toBe("1");
			});
		}
		field.value = "www";
		field.dispatchEvent(new Event("input"));
		field.focus();
		expect(textContrast(field), "the name typed").toBeGreaterThanOrEqual(TEXT);
		named(".files-actions", "Create").click();
		await settle();
		expect(one(".files-actions [role=alert]").textContent).toContain("It exists");
		reads(part(), "a refused name");
		row("www").dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
		await settle();
		expect(textContrast(one('input[aria-label="Path"]'))).toBeGreaterThanOrEqual(TEXT);
	});

	it("reads the header of a pinned panel, and of the writer's", async () => {
		useFilesPanelStore().togglePin();
		await open(theme, { attachedOnScreen: false });
		const show = named(".files-header", "Show terminal");
		await inEachState(show, (state) => reads(show, `Show terminal, ${state}`));
		await focusOn(show);
		reads(show, "Show terminal, focused");
		unmountPanel();
		openPanelStores();
		const store = useFilesPanelStore();
		store.close();
		store.takeWriterPanel(ON_NAS, true);
		store.openFor(null);
		await open(theme, { form: "overlay" });
		reads(one(".files-header"), "the writer's panel");
		const dock = named(".files-header", "Dock here");
		await inEachState(dock, (state) => reads(dock, `Dock here, ${state}`));
		await focusOn(dock);
		reads(dock, "Dock here, focused");
	});

	it("reads a listing on its way, one that failed, and one cut short", async () => {
		mocks.listHostFiles.mockReturnValue(new Promise(() => undefined));
		await open(theme);
		expect(part().textContent).toContain("Loading…");
		reads(part(), "loading");
		unmountPanel();
		mocks.listHostFiles.mockResolvedValue({ ok: false, code: "HOST_NOT_CONNECTED", message: "x" });
		await open(theme);
		reads(one(".files-failure"), "failed");
		for (const name of ["Retry", "Connect"]) {
			const el = named(".files-failure", name);
			await inEachState(el, (state) => reads(el, `${name}, ${state}`));
		}
		unmountPanel();
		lists(12);
		await open(theme);
		expect(part().textContent).toContain("12 more not shown.");
		reads(part(), "cut short");
	});

	it("reads the options and the question a change asks", async () => {
		useFilesPanelStore().setOptionsExpanded(true);
		await open(theme, { height: 1_200 });
		expect(one(".files-option--dim").textContent).toContain("this host has SFTP");
		const reason = [...one(".files-option--dim").querySelectorAll("*")].filter(
			(el) => el.children.length === 0 && el.textContent?.includes("this host has SFTP"),
		);
		expect(
			reason.map((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })),
		).toEqual([true]);
		one('.files-option--dim input[role="switch"]').click();
		await settle();
		reads(part(), "an option waits for its scope");
		const question = one(".files-scope");
		expect(drawnGround(question)).not.toBeNull();
		for (const el of question.querySelectorAll("button")) {
			await inEachState(el, (state) => reads(el, `${el.textContent?.trim()}, ${state}`));
		}
		const list = one(".files-option__select");
		await inEachState(list, (state) =>
			expect(textContrast(list), `the list, ${state}`).toBeGreaterThanOrEqual(TEXT),
		);
		const all = one(".files-options__all");
		await inEachState(all, (state) => reads(all, `All transfer settings, ${state}`));
	});

	it("reads its menus", async () => {
		await open(theme);
		one('[data-sort="size"]').dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 60 }),
		);
		await frames();
		reads(one('[role="menu"]'), "the columns");
		one('[role="menuitemcheckbox"][aria-checked="true"]').click();
		await settle();
		for (const on of ["true", "false"]) {
			const entry = one(`[role="menuitemcheckbox"][aria-checked="${on}"]`);
			await inEachState(entry, (state) => reads(entry, `a column, ticked ${on}, ${state}`));
			expect(
				[...entry.querySelectorAll("svg")].map((el) =>
					el.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
				),
				`the tick, ${on}`,
			).toEqual(on === "true" ? [true] : []);
		}
		expect(one('[role="menu"]').textContent).toContain("A narrow panel shows fewer.");
		const reset = one('[role="menuitem"]');
		await inEachState(reset, (state) => reads(reset, `Reset columns, ${state}`));
		one("[data-files-upload]").click();
		await frames();
		const uploads = [...document.querySelectorAll('[role="menuitem"]')];
		expect(uploads.map((el) => el.textContent?.trim())).toEqual(["Files…", "Folder…"]);
		for (const el of uploads) {
			await inEachState(el, (state) => reads(el, `${el.textContent?.trim()}, ${state}`));
		}
	});

	it("is the same floating and filling the area, both opaque", async () => {
		for (const options of [
			{ form: "overlay" },
			{ form: "sheet" },
			{ form: "sheet", maximized: true },
		] as const) {
			await open(theme, { ...options, opacity: 60 });
			row("a.txt").click();
			await settle();
			reads(part(), JSON.stringify(options));
			for (const el of [row("a.txt"), one("[data-files-upload]"), one(".files-options__toggle")]) {
				await inEachState(el, (state) => reads(el, `${JSON.stringify(options)}, ${state}`));
			}
			const panel = getComputedStyle(one(".files-panel"));
			// A sheet on a narrow window has the whole area: no corner to round, nothing under it.
			const card = options.form === "overlay" || "maximized" in options;
			expect(panel.borderTopLeftRadius).toBe(card ? "10px" : "0px");
			expect(panel.boxShadow === "none").toBe(!card);
			expect(coloursIn(panel.backgroundColor)[0]?.[3]).toBe(1);
			unmountPanel();
			openPanelStores();
			useFilesPanelStore().browse(ON_NAS, "/srv/drop");
			useAuthStore().clientId = "ME";
			useWriteLockStore().handleWriteLock(ON_NAS, "ME");
		}
	});
});
