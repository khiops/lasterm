/**
 * The window, mounted whole as in App.spec.ts, where happy-dom cannot answer: where things sit,
 * and what a real click does with the keyboard (#936). The same harness (App.fixture.ts), in a
 * browser.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";

vi.mock("./services/ws-client.js", () =>
	import("./App.doubles.fixture.js").then((m) => m.wsClientModule),
);
vi.mock("@xterm/xterm", () => import("./App.doubles.fixture.js").then((m) => m.xtermModule));
vi.mock("@xterm/addon-fit", () => import("./App.doubles.fixture.js").then((m) => m.fitAddonModule));
vi.mock("@xterm/addon-unicode11", () =>
	import("./App.doubles.fixture.js").then((m) => m.unicodeAddonModule),
);
vi.mock("@xterm/addon-search", () =>
	import("./App.doubles.fixture.js").then((m) => m.searchAddonModule),
);
vi.mock("./composables/terminal-font.js", () => ({ awaitTerminalFont: () => Promise.resolve() }));
vi.mock("./composables/useBellSound.js", () => ({ playBellSound: vi.fn() }));

/** The desktop's window, which the title bar is drawn for: only the tests that say so are in it. */
const desktop = vi.hoisted(() => ({ on: false }));
vi.mock("@tauri-apps/api/window", () => ({
	getCurrentWindow: () => {
		if (!desktop.on) throw new Error("not the desktop");
		return { isMaximized: async () => false, onResized: async () => () => {} };
	},
}));

import "./styles/base.css";
import type { ChannelRow } from "./App.doubles.fixture.js";
import {
	click,
	dialogs,
	focusPane,
	HOST_A,
	HOST_B,
	mountWindow,
	mouseDown,
	pane,
	paneWithKeyboard,
	press,
	runPaletteRow,
	settle,
	split,
	term,
	unmountWindow,
	vacant,
} from "./App.fixture.js";
import {
	AWKWARD_THEMES,
	inEachState,
	layersAt,
	pixels,
	type Rgb,
	sameColour,
	themeColour,
	whileDragged,
	withoutTransitions,
} from "./components/calm-look.fixture.js";
import { useThemeStore } from "./stores/theme.js";

const live = (id: string, writer?: string): ChannelRow => ({
	id,
	hostId: HOST_A,
	status: "live",
	title: id,
	...(writer !== undefined && { writer }),
});

/** A box's place and size, as numbers `toEqual` compares. */
const placeOf = (rect: DOMRect): number[] => [rect.x, rect.y, rect.width, rect.height];

const box = (selector: string): DOMRect => {
	const el = document.querySelector(selector);
	if (el === null) throw new Error(`no ${selector}`);
	return el.getBoundingClientRect();
};

/** What the panes and the files panel share: below the tab bar, inside the window's edges. */
const shared = (): DOMRect => {
	const body = box(".terminal-body");
	return new DOMRect(body.x, body.y, body.width - 4, body.height - 4);
};

beforeEach(async () => {
	await page.viewport(1400, 900);
});

afterEach(async () => {
	await unmountWindow();
	desktop.on = false;
	document.documentElement.removeAttribute("style");
	vi.restoreAllMocks();
});

// The strip for the rail, the list and the tab bar (#639): the terminals take both rows, so the
// strip coming and going never resizes one, and it is never drawn over one.
describe("the key hints of the window's zones", () => {
	it("sit under the rail and the list, never over a terminal", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		focusPane("P1");
		const before = box(".terminal-main");

		await press("F6", { ctrl: true });

		const strip = box(".zone-key-hints");
		const rail = box(".app-layout > .host-rail");
		const list = box(".app-layout > .channel-sidebar");
		const main = box(".terminal-main");
		expect(strip.height).toBeGreaterThan(0);
		// Its row is as tall as its line, no taller.
		expect(strip.height).toBe(box(".zone-key-hints .key-hint-strip__line").height);
		expect(placeOf(main)).toEqual(placeOf(before));
		expect(strip.top).toBeGreaterThanOrEqual(rail.bottom);
		expect(strip.top).toBeGreaterThanOrEqual(list.bottom);
		expect(strip.left).toBe(rail.left);
		expect(strip.right).toBe(list.right);
		expect(strip.right).toBeLessThanOrEqual(main.left);
		expect(strip.bottom).toBe(main.bottom);
	});
});

// The window's own panel docks, narrowing every pane of the tab; the writer's panel a reader only
// follows floats over that terminal's pane, below its header, and resizes nothing (#838,
// utils/files-panel.spec.ts, stores/files-panel-sharing.spec.ts).
describe("the files panel's form", () => {
	it("docks the window's own panel beside the panes, which it narrows", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		const area = box(".pane-area").width;
		focusPane("P1");

		await press("E", { ctrl: true, shift: true });

		expect(document.querySelector(".files-panel--docked")).not.toBeNull();
		expect(document.querySelector(".files-resize-handle")).not.toBeNull();
		expect(box(".pane-area").width).toBeCloseTo(area - 300 - 4, 0);
	});

	// 300 px for the panel and 4 for its handle, beside the 480 px the panes keep.
	it.each([
		[784, "docked"],
		[783, "overlay"],
	])("in a pane area of %i px, is %s", async (width, form) => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		await page.viewport(1400 - box(".pane-area").width + width, 900);
		await vi.waitFor(() => expect(box(".pane-area").width).toBe(width));
		await settle();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		expect(document.querySelector(`.files-panel--${form}`)).not.toBeNull();
		expect(box(".pane-area").width).toBe(form === "docked" ? 480 : width);
	});

	// T1, which another window writes, in the middle column of three, above P4.
	it("floats the writer's panel a reader follows over that terminal's pane, and resizes nothing", async () => {
		const { hub } = await mountWindow({
			channels: [live("T2"), live("T1", "client-other"), live("T4"), live("T3")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split(
							"vertical",
							term("T2", "P1"),
							split(
								"vertical",
								split("horizontal", term("T1", "P2"), term("T4", "P4")),
								term("T3", "P3"),
							),
							0.33,
						),
						activePane: "P2",
					},
				],
			},
		});
		const area = box(".pane-area").width;
		focusPane("P2");

		hub.hear({ type: "FILES_PANEL", channelId: "T1", open: true });
		await settle();

		const panel = box("#files-panel");
		const followed = pane("P2")?.querySelector(".terminal-pane")?.getBoundingClientRect();
		const header = pane("P2")?.querySelector(".pane-header")?.getBoundingClientRect();
		expect(document.querySelector(".files-panel--overlay")).not.toBeNull();
		expect(document.querySelector(".files-resize-handle")).toBeNull();
		expect(box(".pane-area").width).toBe(area);
		expect(panel.left).toBeGreaterThanOrEqual(followed?.left ?? Number.NaN);
		expect(panel.right).toBeLessThanOrEqual(followed?.right ?? Number.NaN);
		expect(panel.top).toBe(header?.bottom);
		expect(panel.bottom).toBeLessThanOrEqual(followed?.bottom ?? Number.NaN);
		expect(panel.width).toBeGreaterThan(0);
		expect(panel.height).toBeGreaterThan(0);
	});

	// Only a docked panel has an edge to drag; its width is `[layout] transfer_panel_width`.
	it("keeps the width its edge is dragged to", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		const area = box(".pane-area").width;
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const edge = document.querySelector(".files-resize-handle");
		const x = box(".files-resize-handle").left;

		edge?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: x }));
		document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x - 40 }));
		document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x - 40 }));
		await settle();

		const saved = hub.calls("PUT", "/api/config/ui").map((call) => call.body);
		expect(saved).toEqual([{ layout: { transferPanelWidth: 340 } }]);
		expect(box("#files-panel").width).toBe(340);
		expect(box(".pane-area").width).toBeCloseTo(area - 340 - 4, 0);
	});

	it("is widened by its edge until the panes have 480 px left, never into a panel with no edge", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		await page.viewport(1400 - box(".pane-area").width + 800, 900);
		await vi.waitFor(() => expect(box(".pane-area").width).toBe(800));
		await settle();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const edge = document.querySelector(".files-resize-handle") as HTMLElement;
		const x = edge.getBoundingClientRect().left;
		edge.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: x }));
		document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x - 60 }));
		document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x - 60 }));
		await settle();
		expect(box("#files-panel").width).toBe(316);
		await press("ArrowLeft", { code: "ArrowLeft" }, edge);
		await settle();
		expect(box("#files-panel").width).toBe(316);
		expect(box(".pane-area").width).toBe(480);
		expect(document.querySelector(".files-resize-handle")).not.toBeNull();
	});

	it("opens at the width it was left at", async () => {
		await mountWindow({
			channels: [live("T1")],
			ui: { layout: { transferPanelWidth: 340 } },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		const area = box(".pane-area").width;
		focusPane("P1");

		await press("E", { ctrl: true, shift: true });

		expect(box("#files-panel").width).toBe(340);
		expect(box(".pane-area").width).toBeCloseTo(area - 340 - 4, 0);
	});

	// #1208: no fixed 520 px; the widest is half of what the panes and the panel share.
	it("is dragged past 520 px, up to half of the area", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		const body = shared().width;
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const x = box(".files-resize-handle").left;

		document
			.querySelector(".files-resize-handle")
			?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: x }));
		document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x - 2000 }));
		document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x - 2000 }));
		await settle();

		const widest = Math.floor(body / 2);
		expect(widest).toBeGreaterThan(520);
		expect(box("#files-panel").width).toBe(widest);
		expect(hub.calls("PUT", "/api/config/ui").map((call) => call.body)).toEqual([
			{ layout: { transferPanelWidth: widest } },
		]);
		expect(document.querySelector(".files-resize-handle")?.getAttribute("aria-valuemax")).toBe(
			String(widest),
		);
	});

	it("moves by 16 px on the arrows from the width it shows, never past the widest", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1")],
			ui: { layout: { transferPanelWidth: 1000 } },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const widest = Math.floor(shared().width / 2);
		const edge = document.querySelector<HTMLElement>(".files-resize-handle");

		// The panel shows `widest`, not the 1000 it was saved at: one step starts from what shows.
		await press("ArrowRight", {}, edge);
		await settle();
		expect(box("#files-panel").width).toBe(widest - 16);

		await press("ArrowLeft", {}, edge);
		await press("ArrowLeft", {}, edge);
		await settle();
		expect(box("#files-panel").width).toBe(widest);
		expect(hub.calls("PUT", "/api/config/ui").map((call) => call.body)).toEqual([
			{ layout: { transferPanelWidth: widest - 16 } },
			{ layout: { transferPanelWidth: widest } },
			{ layout: { transferPanelWidth: widest } },
		]);
	});

	it("clamps a saved width over the widest, and gives it back when the window grows", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1")],
			ui: { layout: { transferPanelWidth: 1000 } },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		expect(box("#files-panel").width).toBe(Math.floor(shared().width / 2));

		await page.viewport(2600, 900);
		await vi.waitFor(() => expect(box("#files-panel").width).toBe(1000));
		expect(hub.calls("PUT", "/api/config/ui")).toEqual([]);
	});
});

// #1208: the panel fills the tab, in place of the panes, which keep running and keep their size.
describe("maximizing the files panel", () => {
	const open = async () => {
		const mounted = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		return mounted;
	};
	const maximizeButton = () =>
		document.querySelector<HTMLElement>('#files-panel [aria-label="Maximize the files panel"]');
	const maximize = async () => {
		const button = maximizeButton();
		if (button === null) throw new Error("no Maximize button");
		button.click();
		await settle(4);
	};

	it("fills the tab over the panes, which keep their place and size", async () => {
		await open();
		const terminal = pane("P1");
		const before = placeOf(box(".pane-area"));

		await maximize();

		expect(placeOf(box("#files-panel"))).toEqual(placeOf(shared()));
		expect(placeOf(box(".pane-area"))).toEqual(before);
		expect(pane("P1")).toBe(terminal);
		expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(true);
		expect(document.querySelector('#files-panel [aria-label="Restore the panes"]')).not.toBeNull();
	});

	it("brings the panes back at the width the panel had, on its button", async () => {
		await open();
		await maximize();

		document.querySelector<HTMLElement>('#files-panel [aria-label="Restore the panes"]')?.click();
		await settle(4);

		expect(box("#files-panel").width).toBe(300);
		expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(false);
		expect(maximizeButton()).not.toBeNull();
	});

	it("brings the panes back on Escape, the keyboard in the pane", async () => {
		await open();
		await maximize();

		await press("Escape");
		await settle(4);

		expect(box("#files-panel").width).toBe(300);
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("keeps Escape for a text field, a question, a dialog and a modified press", async () => {
		await open();
		await maximize();
		const panel = document.querySelector("#files-panel") as HTMLElement;
		const field = Object.assign(document.createElement("input"), { type: "text" });
		const question = document.createElement("div");
		question.setAttribute("data-own-escape", "");
		question.tabIndex = 0;
		const dialog = document.createElement("div");
		dialog.setAttribute("aria-modal", "true");
		dialog.tabIndex = 0;
		panel.append(field, question, dialog);
		try {
			for (const target of [field, question, dialog]) {
				target.focus();
				await press("Escape");
				await settle(2);
				expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(true);
			}
			await press("Escape", { shift: true });
			await settle(2);
			expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(true);
		} finally {
			field.remove();
			question.remove();
			dialog.remove();
		}
	});

	it("fills the tab from a floating panel too", async () => {
		await page.viewport(900, 800);
		await open();
		expect(document.querySelector(".files-panel--overlay")).not.toBeNull();

		await maximize();

		expect(placeOf(box("#files-panel"))).toEqual(placeOf(shared()));
	});

	it("lets go of the maximized state when the window shrinks to a sheet", async () => {
		await open();
		await maximize();

		await page.viewport(500, 800);
		// A maximized panel is drawn as a sheet already: it is the window's shrinking that must be
		// seen, which lets go of the maximized state, before the window grows back.
		await vi.waitFor(
			() => {
				expect(document.querySelector(".files-panel--sheet")).not.toBeNull();
				expect(document.querySelector(".files-panel--maximized")).toBeNull();
			},
			{ timeout: 5000 },
		);
		await page.viewport(1400, 900);

		await vi.waitFor(() => expect(document.querySelector(".files-panel--docked")).not.toBeNull(), {
			timeout: 5000,
		});
		expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(false);
		expect(box("#files-panel").width).toBe(300);
	});

	it("is not kept: a panel closed while maximized opens docked again", async () => {
		const { hub } = await open();
		await maximize();
		document
			.querySelector<HTMLElement>('#files-panel [aria-label="Close the files panel"]')
			?.click();
		await settle(4);

		focusPane("P1");
		await press("E", { ctrl: true, shift: true });

		expect(box("#files-panel").width).toBe(300);
		expect(hub.calls("PUT", "/api/config/ui")).toEqual([]);
	});
});

// Opened from the palette, Settings has nowhere to give the keyboard back to: the keyboard goes to
// the pane, once the panel has left the page, whichever way it closes (#637, #940). happy-dom runs
// no leave transition, so only a browser keeps the panel's focused control past the close.
describe("closing Settings opened from the palette", () => {
	// Two panes, so that the pane given the keyboard is the one that had it, not the first.
	const twoPanes = () =>
		mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
	// As a click in the pane does: the pane becomes the tab's active one, its terminal takes the keys.
	const clickPane = async (paneId: string) => {
		await mouseDown(pane(paneId)?.querySelector(".terminal-pane"));
		focusPane(paneId);
	};

	const closings: Record<string, () => Promise<unknown>> = {
		"its ×": () => click("Close settings panel"),
		Esc: () => press("Escape"),
		"Ctrl+,": () => press(",", { ctrl: true }),
	};

	for (const [way, close] of Object.entries(closings)) {
		it(`gives the keyboard to the pane on ${way}`, async () => {
			await twoPanes();
			await clickPane("P2");
			await runPaletteRow("Settings");
			expect(dialogs()).toEqual(["Settings"]);
			expect(document.activeElement?.closest(".settings-panel")).not.toBeNull();

			await close();

			await vi.waitFor(() => expect(document.querySelector(".settings-panel")).toBeNull());
			expect(paneWithKeyboard()).toBe("P2");
		});
	}
});

// Opened from a control of the window, Settings gives the keyboard back to it, not to the pane.
describe("closing Settings opened from a control", () => {
	it("gives the keyboard back to the rail's gear Settings was opened from", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		const gear = document.querySelector<HTMLElement>('[aria-label="Open settings panel"]');
		gear?.focus();
		gear?.click();
		await settle();
		expect(dialogs()).toEqual(["Settings"]);

		await press("Escape");

		await vi.waitFor(() => expect(document.querySelector(".settings-panel")).toBeNull());
		expect(document.activeElement).toBe(gear);
	});
});

// ─── The calm look (#1378) ───────────────────────────────────────────────────

type Point = [number, number];

/** The middle of what a selector finds. */
const at = (selector: string): Point => {
	const { left, top, width, height } = box(selector);
	return [left + width / 2, top + height / 2];
};

/** Two terminals side by side, the first one active. */
const sideBySide = (more: Partial<Parameters<typeof mountWindow>[0]> = {}) =>
	mountWindow({
		channels: [live("T1"), live("T2")],
		layout: {
			tabs: [
				{
					id: "TAB1",
					root: split("vertical", term("T1", "P1"), term("T2", "P2")),
					activePane: "P1",
				},
			],
		},
		...more,
	});

const cardOf = (paneId: string): DOMRect => {
	const card = pane(paneId)?.querySelector(".app-card");
	if (card === null || card === undefined) throw new Error(`no card in pane ${paneId}`);
	return card.getBoundingClientRect();
};

let still: HTMLStyleElement | null = null;

describe("the window's one ground", () => {
	beforeEach(() => {
		still = withoutTransitions();
	});
	afterEach(() => still?.remove());

	/** The desktop's window with more tabs than its bar holds, two terminals and the files panel. */
	async function openFull(): Promise<void> {
		desktop.on = true;
		const ids = Array.from({ length: 16 }, (_, i) => `T${i + 1}`);
		await mountWindow({
			channels: ids.map((id) => live(id)),
			layout: {
				tabs: ids.slice(1).map((id, i) => ({
					id: `TAB${i + 1}`,
					root:
						i === 0 ? split("vertical", term("T1", "P0"), term(id, "P1")) : term(id, `P${i + 1}`),
				})),
			},
		});
		await vi.waitFor(() => box(".titlebar"));
		await vi.waitFor(() => box(".tab-bar__more--right"));
	}

	/** Points of every area that is no card, none on a text, a mark or a control's drawing. */
	const areas = (): Record<string, Point> => {
		const [bar, tabs, rail, list, count, body, tab] = [
			".titlebar",
			".tab-bar",
			".host-rail",
			".channel-sidebar",
			".tab-bar__more--right",
			".terminal-body",
			".tab + .tab", // The second one, not selected.
		].map(box) as [DOMRect, DOMRect, DOMRect, DOMRect, DOMRect, DOMRect, DOMRect];
		return {
			"the title bar": [bar.left + bar.width / 2, bar.top + 16],
			"the title bar's last row": [bar.left + bar.width / 2, bar.bottom - 1],
			"the tab row's first row": [tab.left + 2, tabs.top],
			"the tab row's last row": [tab.left + 2, tabs.bottom - 1],
			"the overflow count": [count.right - 2, count.top + 4],
			"the rail": [rail.left + 2, 640],
			"the rail's last column": [rail.right - 1, 640],
			"the list's first column": [list.left, 640],
			"the list": [list.left + list.width / 2, 640],
			"the list's last column": [list.right - 1, 640],
			"a splitter": at(".pane-splitter"),
			"the right edge": [body.right - 2, body.top + 300],
			"the bottom edge": [body.left + 300, body.bottom - 2],
		};
	};

	/** The ground each theme gives, its list's colour. */
	const GROUNDS: Record<string, Rgb> = {
		"catppuccin-mocha": [24, 24, 37],
		"user-midgrey": [112, 112, 112],
		"user-split": [34, 0, 68],
	};

	it.each(Object.entries(GROUNDS))(
		"is one colour in %s, with no line between its areas",
		async (name, ground) => {
			await openFull();
			const theme = AWKWARD_THEMES[name];
			if (theme !== undefined) useThemeStore().applyTheme(theme);
			await settle();
			const drawn = await pixels();
			for (const [area, point] of Object.entries(areas()))
				expect(sameColour(drawn(...point), ground, 1), `${area}: ${drawn(...point)}`).toBe(true);
		},
	);

	it("keeps that colour under the count of hidden tabs and its fade, over any tab", async () => {
		await openFull();
		const count = box(".tab-bar__more--right");
		const drawn = await pixels();
		// Over the tabs it hides: the ground from its own edge to the fade, which ends 60 % along.
		for (let x = count.right - 1; x > count.left + count.width * 0.42; x--)
			expect(sameColour(drawn(x, count.top + 2), [24, 24, 37], 1), `at ${x}`).toBe(true);
	});

	it.each(Object.entries(GROUNDS))(
		"takes each area's own opacity, over one colour, in %s",
		async (name, ground) => {
			await openFull();
			const theme = AWKWARD_THEMES[name];
			if (theme !== undefined) useThemeStore().applyTheme(theme);
			useThemeStore().applyOpacity({ terminal: 100, sidebar: 70, hostRail: 90, tabBar: 50 });
			// As the desktop draws it over the window's material.
			document.querySelector(".app-root")?.classList.add("app-root--transparent");
			const layers = await layersAt(areas());
			const ALPHA: Record<string, number> = {
				"the title bar": 1,
				"the title bar's last row": 1,
				"the overflow count": 1,
				"the rail": 0.9,
				"the rail's last column": 0.9,
				"the list's first column": 0.7,
				"the list": 0.7,
				"the list's last column": 0.7,
			};
			for (const [area, { alpha, colour }] of Object.entries(layers)) {
				expect(alpha, area).toBeCloseTo(ALPHA[area] ?? 0.5, 1);
				expect(sameColour(colour, ground, 4), `${area}: ${colour}`).toBe(true);
			}
		},
	);

	it("lies once under a gap, an edge and a card's rounded corner, and not under a terminal", async () => {
		await sideBySide();
		useThemeStore().applyOpacity({ terminal: 60, sidebar: 100, hostRail: 100, tabBar: 80 });
		document.querySelector(".app-root")?.classList.add("app-root--transparent");
		const [card, other, body] = [cardOf("P1"), cardOf("P2"), box(".terminal-body")];
		const layers = await layersAt({
			terminal: [card.left + 200, card.top + 300],
			gap: [card.right + 1, card.top + 300],
			edge: [body.right - 2, body.top + 300],
			"top left corner": [card.left, card.top],
			"top right corner": [card.right - 1, card.top],
			"bottom left corner": [other.left, other.bottom - 1],
			"bottom right corner": [other.right - 1, other.bottom - 1],
		});
		const { terminal, ...ground } = layers;
		expect(terminal?.alpha).toBeCloseTo(0.6, 1);
		expect(sameColour(terminal?.colour as Rgb, [30, 30, 46], 4)).toBe(true);
		for (const [name, { alpha, colour }] of Object.entries(ground)) {
			expect(alpha, name).toBeCloseTo(0.8, 1);
			expect(sameColour(colour, [24, 24, 37], 4), `${name}: ${colour}`).toBe(true);
		}
	});
});

describe("the cards", () => {
	it("have their corners, line, gaps, edges and text insets", async () => {
		await sideBySide();
		const [first, second, body] = [cardOf("P1"), cardOf("P2"), box(".terminal-body")];
		expect(second.left - first.right).toBe(4);
		// Half each: both give up the gap.
		expect(second.width).toBeCloseTo(first.width, 1);
		expect(first.left).toBe(body.left);
		expect(first.top).toBe(body.top);
		expect(body.right - second.right).toBe(4);
		expect(body.bottom - second.bottom).toBe(4);

		const area = pane("P2")?.querySelector(".terminal-area")?.getBoundingClientRect() as DOMRect;
		const header = pane("P2")?.querySelector(".pane-header")?.getBoundingClientRect() as DOMRect;
		expect(header.height).toBe(28);
		expect(header.top - second.top).toBe(1);
		expect(area.top).toBe(header.bottom);
		expect([area.left - second.left, second.right - area.right]).toEqual([1, 1]);
		expect(second.bottom - area.bottom).toBe(1);

		// The text, inside xterm's own padding, which the size of the terminal is worked out from.
		const xterm = pane("P2")?.querySelector(".xterm") as HTMLElement;
		const text = getComputedStyle(xterm);
		expect(xterm.getBoundingClientRect().left).toBe(area.left);
		expect(xterm.getBoundingClientRect().right).toBe(area.right);
		expect([text.paddingLeft, text.paddingRight, text.paddingTop, text.paddingBottom]).toEqual([
			"6px",
			"0px",
			"0px",
			"4px",
		]);

		// The line on each side, and a corner of 10 px: on its diagonal, 3 px in.
		const card = pane("P2")?.querySelector(".app-card") as Element;
		expect(getComputedStyle(card).borderRadius).toBe("10px");
		const drawn = await pixels();
		const line = themeColour("--nt-card-line");
		const middle: Point = [second.left + second.width / 2, second.top + second.height / 2];
		for (const point of [
			[second.left, middle[1]],
			[second.right - 1, middle[1]],
			[middle[0], second.top],
			[middle[0], second.bottom - 1],
		] as Point[])
			expect(sameColour(drawn(...point), line, 1), `${point}: ${drawn(...point)}`).toBe(true);
		const ground: Rgb = [24, 24, 37];
		for (const depth of [0, 1])
			expect(sameColour(drawn(second.left + depth, second.top + depth), ground, 2)).toBe(true);
		expect(sameColour(drawn(second.left + 3, second.top + 3), ground, 2)).toBe(false);
	});

	it("include the docked files panel, one gap from the panes", async () => {
		await sideBySide();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const panel = box(".files-panel--docked");
		const body = box(".terminal-body");
		expect(panel.left - cardOf("P2").right).toBe(4);
		expect([body.right - panel.right, body.bottom - panel.bottom]).toEqual([4, 4]);
		const drawn = await pixels();
		const line = themeColour("--nt-card-line");
		expect(sameColour(drawn(panel.left, panel.top + 300), line, 1)).toBe(true);
		expect(sameColour(drawn(panel.left + 150, panel.top), line, 1)).toBe(true);
		expect(sameColour(drawn(panel.left, panel.top), [24, 24, 37], 2)).toBe(true);
		expect(sameColour(drawn(panel.left + 1, panel.top + 300), [30, 30, 46], 1)).toBe(true);
	});
});

describe("the active terminal's line", () => {
	/** Whether each pane's card wears the accent, on all four sides or on none. */
	async function marked(...ids: string[]): Promise<boolean[]> {
		const drawn = await pixels();
		const active = themeColour("--nt-card-active-line");
		return ids.map((id) => {
			const card = cardOf(id);
			const [x, y] = [card.left + card.width / 2, card.top + card.height / 2];
			const sides = [
				drawn(card.left, y),
				drawn(card.right - 1, y),
				drawn(x, card.top),
				drawn(x, card.bottom - 1),
			].map((colour) => sameColour(colour, active));
			expect(new Set(sides).size, id).toBe(1);
			return sides[0] ?? false;
		});
	}

	it("is on the active one of two only, and follows a click and the keyboard", async () => {
		await sideBySide();
		focusPane("P1");
		await settle();
		expect(await marked("P1", "P2")).toEqual([true, false]);

		await userEvent.click(pane("P2")?.querySelector(".terminal-area") as Element);
		await settle();
		expect(await marked("P1", "P2")).toEqual([false, true]);

		focusPane("P2");
		await press("ArrowLeft", { code: "ArrowLeft", alt: true });
		await settle();
		expect(await marked("P1", "P2")).toEqual([true, false]);
	});

	it("is on none when the terminal is alone, or beside an empty pane", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		expect(await marked("P1")).toEqual([false]);
		await unmountWindow();

		await mountWindow({
			channels: [live("T1")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split("vertical", term("T1", "P1"), vacant("V1")),
						activePane: "P1",
					},
				],
			},
		});
		expect(await marked("P1", "V1")).toEqual([false, false]);
		// The empty pane is a card as the others.
		const empty = cardOf("V1");
		const drawn = await pixels();
		const line = themeColour("--nt-card-line");
		expect(sameColour(drawn(empty.left, empty.top + 200), line, 1)).toBe(true);
		expect(sameColour(drawn(empty.left + 200, empty.top), line, 1)).toBe(true);
		expect(sameColour(drawn(empty.left, empty.top), [24, 24, 37], 2), "its corner").toBe(true);
	});

	it("goes once one of the two terminals is detached, or while the second has yet to start", async () => {
		const { hub } = await sideBySide();
		focusPane("P1");
		await settle();
		expect(await marked("P1")).toEqual([true]);
		pane("P2")
			?.querySelector(".terminal-area")
			?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		const detach = [...document.querySelectorAll<HTMLElement>(".context-menu__item")].find(
			(item) => item.textContent?.trim() === "Detach",
		);
		detach?.click();
		await settle();
		const picker = document.querySelector(".vacant-pane");
		expect(picker, "an empty pane").not.toBeNull();
		const box = picker?.getBoundingClientRect() as DOMRect;
		await userEvent.click(picker?.querySelector(".picker-input") as Element);
		await settle();
		const drawn = await pixels();
		const edge = drawn(box.left, box.top + box.height / 2);
		expect(sameColour(edge, themeColour("--nt-card-line"), 1), "the empty pane in use").toBe(true);
		focusPane("P1");
		await settle();
		expect(await marked("P1")).toEqual([false]);

		hub.answersSpawns = false;
		picker?.querySelector<HTMLElement>(".picker-row")?.click();
		await settle();
		expect(document.querySelector(".vacant-pane")).toBeNull();
		const panes = [...document.querySelectorAll<HTMLElement>("[data-pane-id]")].map(
			(el) => el.dataset.paneId as string,
		);
		expect(panes).toHaveLength(2);
		expect(await marked(...panes)).toEqual([false, false]);
	});
});

describe("the floating files panel's top", () => {
	it("stays a line and a header down the pane area, whatever pane is active, even with no tab", async () => {
		await page.viewport(900, 800);
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split("horizontal", term("T1", "P1"), term("T2", "P2")),
						activePane: "P2",
					},
				],
			},
		});
		focusPane("P2");
		await press("E", { ctrl: true, shift: true });
		const top = () => box(".files-panel--overlay").top - box(".pane-area").top;
		expect(top()).toBe(29);
		focusPane("P1");
		await settle();
		expect(top()).toBe(29);
		document.querySelector<HTMLElement>(".tab__close")?.click();
		await settle();
		expect(document.querySelectorAll(".tab")).toHaveLength(0);
		expect(top()).toBe(29);
	});
});

describe("the search bar across the foot of a pane", () => {
	it("keeps every button inside a pane too narrow for one line", async () => {
		await page.viewport(1000, 700);
		await sideBySide({ ui: { search: { position: "bottom-bar" } } });
		focusPane("P1");
		await press("F", { ctrl: true, shift: true });
		const card = cardOf("P1");
		expect(card.width).toBeLessThan(384);
		const bar = pane("P1")?.querySelector(".search-overlay") as Element;
		const buttons = [...bar.querySelectorAll(".app-button")];
		expect(buttons.length).toBe(7);
		for (const button of buttons) {
			const drawn = button.getBoundingClientRect();
			expect(drawn.left, button.className).toBeGreaterThan(card.left);
			expect(drawn.right, button.className).toBeLessThan(card.right);
			expect(drawn.bottom, button.className).toBeLessThan(card.bottom);
		}
	});
});

describe("a window with no tab", () => {
	it("keeps the whole name of a long host inside the card, on its button", async () => {
		await page.viewport(600, 600);
		await mountWindow({
			hosts: [
				{
					id: HOST_A,
					label: "production-database-replica-europe-west.internal.example.com/maintenance",
					type: "ssh",
					connected: true,
				},
			],
			layout: { tabs: [] },
		});
		const card = box(".pane-empty");
		const button = document.querySelector(".pane-empty-action") as HTMLElement;
		const drawn = button.getBoundingClientRect();
		expect(drawn.left).toBeGreaterThanOrEqual(card.left);
		expect(drawn.right).toBeLessThanOrEqual(card.right);
		expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
		expect(button.scrollHeight).toBeLessThanOrEqual(button.clientHeight);
	});
});

describe("the handles between the cards, and the window's close button", () => {
	const GROUND: Rgb = [24, 24, 37];
	beforeEach(() => {
		still = withoutTransitions();
	});
	afterEach(() => still?.remove());

	const background = (el: Element) => getComputedStyle(el).backgroundColor;

	it.each([".pane-splitter", ".files-resize-handle"])(
		"%s is the ground at rest, a mark hovered and dragged",
		async (selector) => {
			await sideBySide();
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			const handle = document.querySelector(selector) as HTMLElement;
			const mark = themeColour("--nt-ground-mark");
			expect(sameColour((await pixels())(...at(selector)), GROUND, 1)).toBe(true);

			const states: Record<string, string> = {};
			await inEachState(handle, (state) => {
				states[state] = background(handle);
			});
			expect(states["at rest"]).toBe("rgb(24, 24, 37)");
			expect(states.hovered).toBe(`rgb(${mark.join(", ")})`);
			expect(states.pressed).toBe(`rgb(${mark.join(", ")})`);

			await whileDragged(handle, -40, async () => {
				await settle();
				expect(background(handle)).toBe(`rgb(${mark.join(", ")})`);
			});
			expect(background(handle)).toBe("rgb(24, 24, 37)");
		},
	);

	it.each([".pane-splitter", ".files-resize-handle"])(
		"%s dragged past its stop keeps its mark until the drag ends",
		async (selector) => {
			await sideBySide();
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			const handle = document.querySelector(selector) as HTMLElement;
			const mark = themeColour("--nt-ground-mark");
			await whileDragged(handle, -5000, async () => {
				await settle();
				expect(handle.getBoundingClientRect().left).toBeGreaterThan(0);
				expect(background(handle)).toBe(`rgb(${mark.join(", ")})`);
			});
			expect(background(handle)).toBe("rgb(24, 24, 37)");
		},
	);

	it("the close button turns red under the pointer", async () => {
		desktop.on = true;
		await sideBySide();
		await vi.waitFor(() => box(".titlebar-btn-close"));
		const close = document.querySelector(".titlebar-btn-close") as HTMLElement;
		const states: Record<string, string> = {};
		await inEachState(close, (state) => {
			states[state] = background(close);
		});
		expect(states["at rest"]).toBe("rgba(0, 0, 0, 0)");
		expect(states.hovered).toBe("rgb(232, 17, 35)");

		// Its ring is seen on the red too, whatever the theme's accent.
		close.blur();
		close.focus({ focusVisible: true } as FocusOptions);
		await userEvent.hover(close);
		const ring = getComputedStyle(close);
		expect([ring.outlineStyle, ring.outlineColor]).toEqual(["solid", "rgb(255, 255, 255)"]);
	});
});

describe("the names of groups", () => {
	it("are shown in their own case, wherever they are", async () => {
		await mountWindow({
			hosts: [
				{ id: HOST_A, label: "alpha", type: "local" },
				{ id: HOST_B, label: "beta", type: "ssh", host_group_id: "G1" },
			],
			hostGroups: [{ id: "G1", name: "Web Servers" }],
			channels: [live("T1")],
			answers: {
				"GET /api/groups": () =>
					Response.json([{ id: "C1", host_id: HOST_A, name: "My Tools", sort_order: 0 }]),
			},
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});
		/** The name as rendered: `innerText` follows `text-transform`. */
		const seen = (root: string, name: string) => {
			const found = [...document.querySelectorAll<HTMLElement>(`${root} *`)].find(
				(el) =>
					el.children.length === 0 && el.textContent?.trim().toLowerCase() === name.toLowerCase(),
			);
			expect(found, `${name} in ${root}`).toBeDefined();
			return found?.innerText.trim();
		};
		expect(seen(".host-rail", "Web Servers")).toBe("Web Servers");
		expect(seen(".vacant-pane", "Web Servers")).toBe("Web Servers");
		expect(seen(".channel-sidebar", "My Tools")).toBe("My Tools");
		await press("P", { ctrl: true, shift: true });
		await settle();
		expect(seen(".palette-results", "Web Servers")).toBe("Web Servers");
	});
});
