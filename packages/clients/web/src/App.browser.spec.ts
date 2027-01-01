/**
 * The window, mounted whole as in App.spec.ts, where happy-dom cannot answer: where things sit,
 * and what a real click does with the keyboard (#936). The same harness (App.fixture.ts), in a
 * browser.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
/** The Windows desktop, whose terminals open their menu by the keyboard. */
const windows = vi.hoisted(() => ({ on: false }));
vi.mock("./utils/tauri-runtime.js", async (original) => ({
	...(await original<typeof import("./utils/tauri-runtime.js")>()),
	isWindowsDesktop: () => windows.on,
}));

import { DEFAULT_APPEARANCE, DEFAULT_PROFILE } from "@lasterm/shared";
import "./styles/base.css";
import { type ChannelRow, CLIENT_HERE, json } from "./App.doubles.fixture.js";
import {
	button,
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
import { useHostsStore } from "./stores/hosts.js";
import { useSessionStore } from "./stores/session.js";
import { useSettingsStore } from "./stores/settings.js";
import { useThemeStore } from "./stores/theme.js";
import { useTransfersStore } from "./stores/transfers.js";
import { useWriteLockStore } from "./stores/writelock.js";
import type { UploadView } from "./utils/transfers-view.js";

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
	windows.on = false;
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

// The banner says the host's name as it is written, wherever it is drawn (#1378).
it("shows a host's banner in the case typed, in the pane and the files panel", async () => {
	await mountWindow({
		hosts: [
			{
				id: HOST_A,
				label: "Web-01",
				type: "local",
				profile_json: JSON.stringify({
					visualProfile: {
						preset: "custom",
						banner: {
							enabled: true,
							text: "Prod – {host}",
							bgColor: "#e06c75",
							textColor: "#ffffff",
						},
						border: { style: "none", color: "" },
						tint: { enabled: false, color: "#e06c75", opacity: 0 },
					},
				}),
			},
		],
		channels: [live("T1")],
		layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
	});
	focusPane("P1");
	await press("E", { ctrl: true, shift: true });

	for (const where of [".terminal-pane", "#files-panel"]) {
		const banner = document.querySelector(`${where} .environment-banner`);
		expect(banner?.textContent?.trim(), where).toBe("Prod – Web-01");
		expect(getComputedStyle(banner as Element).textTransform, where).toBe("none");
	}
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
		// The app learns the new width with the next frame, which a busy machine paints late.
		await vi.waitFor(() => {
			expect(document.querySelector(`.files-panel--${form}`)).not.toBeNull();
			expect(box(".pane-area").width).toBe(form === "docked" ? 480 : width);
		});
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
		// The edge stops where the panes keep 480 px (plus its handle), before half of the area.
		await vi.waitFor(() => expect(edge.getAttribute("aria-valuemax")).toBe("316"));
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

	it.each(["docked", "maximized"])(
		"goes back to the pane on Escape from the transfers' filter, %s",
		async (form) => {
			await open();
			if (form === "maximized") await maximize();
			(useTransfersStore().uploads as UploadView[]).push({
				id: "U1",
				hostId: "H1",
				channelId: "T1",
				dir: "/srv",
				label: "notes.md",
				items: [],
				sender: false,
				notResumable: false,
				seq: 1,
				folderConflicts: [],
				rate: 0,
				totals: { files: 1, bytes: 1, acked: 1, states: { placed: 1 } },
			});
			await settle(4);
			const filter = document.querySelector<HTMLElement>("#files-panel .app-segments input");
			filter?.focus();
			expect(document.activeElement).toBe(filter);

			await press("Escape");
			await settle(4);

			expect(paneWithKeyboard()).toBe("P1");
		},
	);

	it("keeps Escape for a text field, a question, a dialog and a modified press", async () => {
		await open();
		await maximize();
		const panel = document.querySelector("#files-panel") as HTMLElement;
		const field = Object.assign(document.createElement("input"), { type: "text" });
		const radio = Object.assign(document.createElement("input"), { type: "radio" });
		const question = document.createElement("div");
		question.setAttribute("data-own-escape", "");
		question.tabIndex = 0;
		const dialog = document.createElement("div");
		dialog.setAttribute("aria-modal", "true");
		dialog.tabIndex = 0;
		try {
			// One at a time: a dialog on screen keeps Escape for all of them.
			for (const target of [field, radio, question, dialog]) {
				panel.append(target);
				target.focus();
				expect(document.activeElement).toBe(target);
				await press("Escape");
				await settle(2);
				expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(true);
				target.remove();
			}
			(panel.querySelector("button") as HTMLElement).focus();
			await press("Escape", { shift: true });
			await settle(2);
			expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(true);
		} finally {
			field.remove();
			radio.remove();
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
		const detach = [...document.querySelectorAll<HTMLElement>(".context-menu .app-menu-item")].find(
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

// ─── The shared dialogs and menus (#1378) ────────────────────────────────────

const windowGround = () => document.documentElement.style.getPropertyValue("--nt-bg");
/** The grounds of `lasterm-dark` and `lasterm-light`, and of the themes the hub gives below. */
const NEUTRAL_DARK = "#1e1e1e";
const NEUTRAL_LIGHT = "#ffffff";
const NORD = "#2e3440";
const DRACULA = "#282a36";
const ONE_HALF_LIGHT = "#fafafa";
/** The colour the hub below gives the scrollbars. */
const HUB_THUMB = "#ff0000";
const scrollbarThumb = () =>
	document.documentElement.style.getPropertyValue("--nt-scrollbar-thumb");

const after = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The system in dark or light mode; the function returned changes it. */
function systemMode(dark: boolean): (dark: boolean) => void {
	const listeners = new Set<(event: MediaQueryListEvent) => void>();
	let now = dark;
	const actual = window.matchMedia.bind(window);
	vi.spyOn(window, "matchMedia").mockImplementation((query) => {
		if (!query.includes("prefers-color-scheme")) return actual(query);
		return {
			get matches() {
				return now;
			},
			media: query,
			addEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
				listeners.add(listener),
			removeEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
				listeners.delete(listener),
		} as unknown as MediaQueryList;
	});
	return (value) => {
		now = value;
		for (const listener of [...listeners]) listener({ matches: value } as MediaQueryListEvent);
	};
}

/** The hub's appearance, and the theme of host A when it has one. */
const themed = (theme: string, following: boolean, ofHost?: string, ofTerminal?: string) =>
	json({
		appearance: {
			...DEFAULT_APPEARANCE,
			theme,
			autoSwitch: { enabled: following, darkTheme: "dracula", lightTheme: "one-half-light" },
			scrollbar: { ...DEFAULT_APPEARANCE.scrollbar, thumbColor: HUB_THUMB },
		},
		terminal: {
			resolved: { ...DEFAULT_PROFILE, theme: ofTerminal ?? ofHost ?? DEFAULT_PROFILE.theme },
			host: ofHost === undefined ? null : { theme: ofHost },
			channel: ofTerminal === undefined ? null : { theme: ofTerminal },
		},
	});

describe("the pairing screen", () => {
	const shown = () => document.querySelector(".pairing-overlay") !== null;
	/** Every colour the screen is drawn in: its texts', grounds' and edges'. */
	const coloursShown = () =>
		new Set(
			[...document.querySelectorAll(".pairing-overlay, .pairing-overlay *")].flatMap((el) => {
				const style = getComputedStyle(el);
				return [style.color, style.backgroundColor, style.borderTopColor];
			}),
		);
	const MOCHA = ["rgb(30, 30, 46)", "rgb(205, 214, 244)", "rgb(137, 180, 250)", "rgb(49, 50, 68)"];

	/** The text, ground and lower edge of the card, the field and the button, while it waits for a code. */
	const DRAWN_DARK = [
		"rgb(236, 236, 236),rgb(30, 30, 30),rgb(49, 49, 49)",
		"rgb(236, 236, 236),rgba(236, 236, 236, 0.07),rgb(143, 143, 143)",
		"rgb(123, 123, 123),rgba(0, 0, 0, 0),rgba(0, 0, 0, 0)",
	];
	const DRAWN_LIGHT = [
		"rgb(28, 28, 28),rgb(255, 255, 255),rgb(235, 235, 235)",
		"rgb(28, 28, 28),rgba(28, 28, 28, 0.07),rgb(119, 119, 119)",
		"rgb(147, 147, 147),rgba(0, 0, 0, 0),rgba(0, 0, 0, 0)",
	];

	/** Type the code, and send it. */
	async function pair(): Promise<void> {
		await userEvent.fill(document.querySelector(".code-input") as Element, "12345678");
		await click("Connect");
	}

	async function followsTheSystem(setDark: (dark: boolean) => void, idle = true): Promise<void> {
		const parts = [".pairing-card", ".code-input", ".pairing-btn"];
		const drawn = () =>
			parts.map((part) => {
				const style = getComputedStyle(document.querySelector(part) as Element);
				return [style.color, style.backgroundColor, style.borderBottomColor].join();
			});
		expect(windowGround()).toBe(NEUTRAL_DARK);
		expect(MOCHA.filter((colour) => coloursShown().has(colour))).toEqual([]);
		expect(scrollbarThumb()).not.toBe(HUB_THUMB);
		if (idle) expect(drawn()).toEqual(DRAWN_DARK);
		setDark(false);
		await after(150);
		expect(windowGround()).toBe(NEUTRAL_LIGHT);
		expect(MOCHA.filter((colour) => coloursShown().has(colour))).toEqual([]);
		if (idle) expect(drawn()).toEqual(DRAWN_LIGHT);
		// For the time of the screen: the theme chosen stays what it was.
		expect(useThemeStore().currentTheme?.name).toBe("catppuccin-mocha");
		setDark(true);
		expect(windowGround()).toBe(NEUTRAL_DARK);
	}

	it("is neutral and follows the system's mode without a token", async () => {
		const setDark = systemMode(true);
		await mountWindow({ unpaired: true });
		expect(shown()).toBe(true);
		await followsTheSystem(setDark);
	});

	it("is neutral and follows the system's mode after a refused token", async () => {
		const setDark = systemMode(true);
		await mountWindow({ refused: true });
		await vi.waitFor(() => expect(shown()).toBe(true));
		await followsTheSystem(setDark);
	});

	it("starts light when the system is", async () => {
		systemMode(false);
		await mountWindow({ unpaired: true });
		expect(windowGround()).toBe(NEUTRAL_LIGHT);
	});

	it.each([
		["without a token", { unpaired: true }],
		["after a refused token", { refused: true }],
	])(
		"%s, gives way to the hub's theme once paired, which a change of mode leaves alone",
		async (_, start) => {
			const setDark = systemMode(true);
			let answer = () => {};
			const held = new Promise<void>((done) => {
				answer = done;
			});
			const { hub } = await mountWindow({
				...start,
				answers: {
					"POST /api/pair/verify": () => json({ token: "b".repeat(64) }),
					"GET /api/config/cascade": () => themed("nord", false),
					"GET /api/config/ui": async () => {
						await held;
						return undefined;
					},
				},
			});
			onTestFinished(answer);
			await vi.waitFor(() => expect(shown()).toBe(true));
			hub.acceptsToken = true;
			const hostsRead = hub.calls("GET", "/api/hosts").length;
			await pair();
			await vi.waitFor(() => expect(hub.calls("GET", "/api/config/ui")).not.toHaveLength(0));
			// The hub's data is being read: the screen is there, neutral still.
			expect(shown()).toBe(true);
			await followsTheSystem(setDark, false);

			answer();
			await vi.waitFor(() => expect(shown()).toBe(false));
			await settle();
			expect(windowGround()).toBe(NORD);
			// All of it with no reload, the hosts too.
			expect(hub.calls("GET", "/api/hosts").length).toBeGreaterThan(hostsRead);
			expect(document.querySelector(".host-rail .badge-wrapper")).not.toBeNull();
			setDark(false);
			await settle();
			expect(windowGround()).toBe(NORD);
		},
	);

	it("keeps its own scrollbars while the hub's settings are read, which come with the rest", async () => {
		systemMode(true);
		let answer = () => {};
		const held = new Promise<void>((done) => {
			answer = done;
		});
		const { hub } = await mountWindow({
			unpaired: true,
			answers: {
				"POST /api/pair/verify": () => json({ token: "b".repeat(64) }),
				"GET /api/config/cascade": () => themed("nord", false),
				"GET /api/hosts": async () => {
					await held;
					return undefined;
				},
			},
		});
		await pair();
		try {
			await vi.waitFor(() => expect(hub.calls("GET", "/api/hosts")).not.toHaveLength(0));
			expect(shown()).toBe(true);
			expect(windowGround()).toBe(NEUTRAL_DARK);
			expect(scrollbarThumb()).not.toBe(HUB_THUMB);
		} finally {
			answer();
		}
		await vi.waitFor(() => expect(shown()).toBe(false));
		expect(scrollbarThumb()).toBe(HUB_THUMB);
	});

	it("says a code accepted only once the hub has let it in, and else its refusal alone", async () => {
		await mountWindow({
			refused: true,
			answers: { "POST /api/pair/verify": () => json({ token: "b".repeat(64) }) },
		});
		await vi.waitFor(() => expect(shown()).toBe(true));
		const said: string[] = [];
		const seen = new MutationObserver(() => {
			const status = document.querySelector(".pairing-overlay [role=status]");
			if (status !== null) said.push(status.textContent ?? "");
		});
		seen.observe(document.body, { subtree: true, childList: true });
		onTestFinished(() => seen.disconnect());
		await pair();
		await vi.waitFor(() =>
			expect(document.querySelector(".pairing-overlay [role=alert]")).not.toBeNull(),
		);
		expect(said).toEqual([]);
	});

	it("leaves the keyboard in the shortcuts' help opened while the code was checked, then takes it", async () => {
		let answer = () => {};
		const held = new Promise<void>((done) => {
			answer = done;
		});
		await mountWindow({
			answers: {
				"POST /api/pair/verify": async () => {
					await held;
					return new Response("{}", { status: 401 });
				},
			},
		});
		// Refused later on, as when it is revoked: the shortcuts have been read.
		useSessionStore().authFailed = true;
		await settle();
		await pair();
		const help = () => document.querySelector(".shortcuts-dialog");
		try {
			await press("/", { ctrl: true });
			expect(help()?.contains(document.activeElement)).toBe(true);
		} finally {
			answer();
		}
		await vi.waitFor(() =>
			expect(document.querySelector(".pairing-overlay [role=alert]")).not.toBeNull(),
		);
		await settle();
		expect(help()?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(help()).toBeNull();
		expect(document.activeElement).toBe(document.querySelector(".code-input"));
	});

	it("gives way to a hub's theme that follows the system, which goes on following it", async () => {
		const setDark = systemMode(true);
		await mountWindow({
			unpaired: true,
			answers: {
				"POST /api/pair/verify": () => json({ token: "b".repeat(64) }),
				"GET /api/config/cascade": () => themed("nord", true),
			},
		});
		await pair();
		await vi.waitFor(() => expect(windowGround()).toBe(DRACULA));
		setDark(false);
		await vi.waitFor(() => expect(windowGround()).toBe(ONE_HALF_LIGHT));
	});

	it.each([
		["host", undefined],
		["terminal", "one-half-light"],
	])("gives way at once to the own theme of the %s in front", async (_, ofTerminal) => {
		const setDark = systemMode(true);
		const own = ofTerminal === undefined ? NORD : ONE_HALF_LIGHT;
		const worn: string[] = [];
		const watching = new MutationObserver(() => {
			if (windowGround() !== NEUTRAL_DARK) worn.push(windowGround());
		});
		watching.observe(document.documentElement, { attributes: true });
		onTestFinished(() => watching.disconnect());
		await mountWindow({
			unpaired: true,
			hosts: [
				{
					id: HOST_A,
					label: "alpha",
					type: "local",
					profile_json: JSON.stringify({ theme: "nord" }),
				},
			],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
			answers: {
				"POST /api/pair/verify": () => json({ token: "b".repeat(64) }),
				"GET /api/config/cascade": () => themed("nord", true),
				[`GET /api/config/cascade?host_id=${HOST_A}&channel_id=T1`]: async () => {
					await after(400);
					return themed("nord", true, "nord", ofTerminal);
				},
			},
		});
		await pair();
		// In place as the screen goes, and not left by a change of the system's mode, which the
		// hub's own theme follows.
		await vi.waitFor(() => expect(shown()).toBe(false), { interval: 5 });
		expect(windowGround()).toBe(own);
		setDark(false);
		await settle();
		expect(windowGround()).toBe(own);
		// Never the hub's own theme in between.
		expect(worn.filter((ground) => ground !== own)).toEqual([]);
	});
});

const oneTerminal = (more: Partial<Parameters<typeof mountWindow>[0]> = {}) =>
	mountWindow({
		channels: [live("T1")],
		layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		...more,
	});
const elementShownAt = (el: Element | null) => {
	const rect = (el as Element).getBoundingClientRect();
	return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
};

it("keeps the keyboard in a host's SSH ports, and gives it back to the host", async () => {
	await oneTerminal({
		hosts: [
			{ id: HOST_A, label: "alpha", type: "local" },
			{ id: HOST_B, label: "beta", type: "ssh" },
		],
		answers: {
			[`GET /api/hosts/${HOST_B}/ssh-ports`]: () =>
				json([
					{
						id: "rule",
						enabled: true,
						local_port: 5522,
						remote_host: "localhost",
						remote_port: 22,
						status: "listening",
					},
				]),
		},
	});
	const badge = document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${HOST_B}"]`);
	badge?.focus();
	await userEvent.click(badge as Element, { button: "right" });
	await settle();
	await userEvent.click(button("SSH Ports…") as Element);
	const card = () => document.querySelector(".ports-dialog");
	await vi.waitFor(() => expect(card()?.querySelector(".ports-rule") ?? null).not.toBeNull());
	const add = document.activeElement;
	expect(add?.textContent?.trim()).toBe("Add port");
	// All the way round, through every control of the rule, and back.
	const reached = new Set<Element | null>();
	do {
		await userEvent.tab();
		expect(card()?.contains(document.activeElement)).toBe(true);
		reached.add(document.activeElement);
	} while (document.activeElement !== add && reached.size < 20);
	expect(document.activeElement).toBe(add);
	expect(card()?.querySelectorAll("input:enabled, button:enabled")).toHaveLength(reached.size);
	await userEvent.keyboard("{Escape}");
	await settle();
	expect(card()).toBeNull();
	expect(document.activeElement).toBe(badge);
});

describe("the dialog of the pairing code", () => {
	const card = () => document.querySelector<HTMLElement>(".pairing-gen-card");
	const holdsKeyboard = () => card()?.contains(document.activeElement) === true;

	it("takes the keyboard, keeps it, and gives it back on Escape", async () => {
		await oneTerminal();
		focusPane("P1");
		await runPaletteRow("Pair a device");
		expect(dialogs()).toEqual(["Pair a device"]);
		expect(card()?.getAttribute("aria-modal")).toBe("true");
		// Under the notice that the hub has stopped, at 10001.
		expect(getComputedStyle(card()?.parentElement as Element).zIndex).toBe("2000");
		expect(holdsKeyboard()).toBe(true);
		for (let i = 0; i < 4; i++) {
			await userEvent.tab();
			expect(holdsKeyboard()).toBe(true);
		}
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(card()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("opens over Settings from the page Devices, and gives its button the keyboard back", async () => {
		await oneTerminal();
		await press(",", { ctrl: true });
		await userEvent.click(document.querySelector('[data-category-id="devices"]') as Element);
		await settle();
		const pair = document.querySelector('.devices-category [data-control="pair"]');
		await userEvent.click(pair as Element);
		await settle();
		expect(holdsKeyboard()).toBe(true);
		const generate = card()?.querySelector(".gen-btn") ?? null;
		expect(generate).not.toBeNull();
		expect(elementShownAt(generate)?.closest(".gen-btn")).toBe(generate);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(card()).toBeNull();
		expect(document.querySelector(".settings-panel")).not.toBeNull();
		expect(document.activeElement).toBe(pair);
	});

	it("gives it back when closed by a press beside it", async () => {
		await oneTerminal();
		focusPane("P1");
		await runPaletteRow("Pair a device");
		await userEvent.click(card()?.parentElement as Element, { position: { x: 5, y: 5 } });
		await settle();
		expect(card()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("puts the keyboard on Copy once the code is there, and still closes on Escape", async () => {
		await page.viewport(360, 640);
		let answer = () => {};
		const held = new Promise<void>((done) => {
			answer = done;
		});
		const { hub } = await oneTerminal({
			answers: {
				"POST /api/pair": async () => {
					await held;
					return json({
						code: "12345678",
						expires_at: new Date(Date.now() + 3500).toISOString(),
					});
				},
			},
		});
		focusPane("P1");
		await runPaletteRow("Pair a device");
		const generate = card()?.querySelector<HTMLElement>(".gen-btn");
		generate?.focus();
		await userEvent.keyboard("{Enter}");
		try {
			await vi.waitFor(() => expect(card()?.querySelector(".spinner")).not.toBeNull());
			// It stays where it is while the code is made, a second press asking for no other.
			expect(document.activeElement).toBe(generate);
			await userEvent.keyboard("{Enter}");
			expect(hub.calls("POST", "/api/pair")).toHaveLength(1);
		} finally {
			answer();
		}
		await vi.waitFor(() => expect(card()?.querySelector(".code-value")).not.toBeNull());
		await settle();
		expect(document.activeElement).toBe(card()?.querySelector(".copy-btn"));
		const box = card()?.getBoundingClientRect() as DOMRect;
		expect(box.left).toBeGreaterThanOrEqual(0);
		expect(box.right).toBeLessThanOrEqual(360);
		expect(box.bottom).toBeLessThanOrEqual(640);
		for (const part of ["h2", "#pairing-gen-desc"])
			expect(
				elementShownAt(card()?.querySelector(part) ?? null)?.closest(part),
				part,
			).not.toBeNull();
		// The code gone, and Copy with it.
		await vi.waitFor(() => expect(card()?.querySelector(".code-value")).toBeNull(), 6000);
		await settle();
		expect(document.activeElement).toBe(generate);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(card()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("stops the settings' shortcut, and has the keyboard back after the shortcuts' help", async () => {
		await oneTerminal();
		focusPane("P1");
		await runPaletteRow("Pair a device");
		const had = document.activeElement;

		await press(",", { ctrl: true });
		expect(document.querySelector(".settings-panel")).toBeNull();

		await press("/", { ctrl: true });
		const help = document.querySelector(".shortcuts-dialog");
		expect(help?.contains(document.activeElement)).toBe(true);
		expect(help?.contains(elementShownAt(help))).toBe(true);
		await press("Escape");
		await settle();
		expect(document.querySelector(".shortcuts-dialog")).toBeNull();
		expect(document.activeElement).toBe(had);
		expect(holdsKeyboard()).toBe(true);
	});
});

// Settings leave the window in view on the right, and a part of it in the centre: a theme is seen on
// it before it is chosen (#1378).
it.each(["right", "centre"] as const)(
	"a theme card tries its theme on the window while the pointer or the keyboard is on it: %s",
	async (settingsPlacement) => {
		await oneTerminal({
			answers: {
				"GET /api/config/cascade": () =>
					json({
						appearance: { ...DEFAULT_APPEARANCE, theme: "nord", settingsPlacement },
						terminal: { resolved: DEFAULT_PROFILE, host: null, channel: null },
					}),
			},
		});
		await vi.waitFor(() => expect(windowGround()).toBe(NORD));
		useSettingsStore().openAt({
			hostId: null,
			channelId: null,
			category: "appearance",
			scope: "global",
		});
		const card = (theme: string) =>
			document.querySelector<HTMLElement>(`.theme-card[title="${theme}"]`);
		await vi.waitFor(() => expect(card("dracula")).not.toBeNull());
		expect(document.querySelector(".settings-overlay--centre") !== null).toBe(
			settingsPlacement === "centre",
		);

		await userEvent.hover(card("dracula") as Element);
		await vi.waitFor(() => expect(windowGround()).toBe(DRACULA));
		await userEvent.hover(document.querySelector(".settings-title") as Element);
		await vi.waitFor(() => expect(windowGround()).toBe(NORD));

		card("dracula")?.focus();
		await vi.waitFor(() => expect(windowGround()).toBe(DRACULA));
		document.querySelector<HTMLElement>(".settings-close")?.focus();
		await vi.waitFor(() => expect(windowGround()).toBe(NORD));
		expect(useThemeStore().currentTheme?.name).toBe("nord");
	},
);

it("a confirmation over the settings is on top, holds the keyboard and gives it back to them", async () => {
	await oneTerminal();
	await press(",", { ctrl: true });
	const panel = document.querySelector(".settings-panel");
	const had = document.activeElement;
	expect(panel?.contains(had)).toBe(true);

	window.dispatchEvent(
		new CustomEvent("nt:window-background-restart", { detail: { effect: "mica" } }),
	);
	await settle();
	const question = document.querySelector(".confirm-dialog");
	expect(question?.contains(elementShownAt(question))).toBe(true);
	expect(question?.contains(document.activeElement)).toBe(true);
	for (let i = 0; i < 4; i++) {
		await userEvent.tab();
		expect(question?.contains(document.activeElement)).toBe(true);
	}

	await userEvent.keyboard("{Escape}");
	await settle();
	expect(document.querySelector(".confirm-dialog")).toBeNull();
	expect(document.querySelector(".settings-panel")).toBe(panel);
	expect(document.activeElement).toBe(had);
});

describe("a menu over the window", () => {
	const GROUPED = {
		hosts: [
			{ id: HOST_A, label: "alpha", type: "local" as const },
			{ id: HOST_B, label: "beta", type: "ssh" as const, host_group_id: "G1" },
		],
		hostGroups: [{ id: "G1", name: "ops" }],
	};
	const menu = () => document.querySelector<HTMLElement>("[data-app-menu]");
	const header = () => document.querySelector(".group-header") as Element;
	/** What a terminal receives from the keyboard. */
	function keysOf(paneId: string): string[] {
		const keys: string[] = [];
		pane(paneId)?.addEventListener("keydown", (event) => keys.push(event.key));
		return keys;
	}
	/** Right-click a list's own ground, under its rows. */
	const rightClickGround = async (selector: string) => {
		const ground = document.querySelector(selector) as Element;
		const box = ground.getBoundingClientRect();
		await userEvent.click(ground, { button: "right", position: { x: 20, y: box.height * 0.8 } });
		await settle();
	};
	const openGroupMenu = async () => {
		await userEvent.click(header(), { button: "right" });
		await settle();
		expect(menu()?.contains(document.activeElement)).toBe(true);
	};

	it("opens a dialog that has the keyboard, then gives it back where it was before the menu", async () => {
		await oneTerminal(GROUPED);
		focusPane("P1");
		await openGroupMenu();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(menu()).toBeNull();
		const dialog = document.querySelector(".group-action-dialog");
		expect(dialog?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(document.querySelector(".group-action-dialog")).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it.each([
		["Edit Host", `.badge-wrapper[data-host-id="${HOST_B}"]`],
		["Delete", `.badge-wrapper[data-host-id="${HOST_B}"]`],
		["Kill Terminal", ".channel-item"],
	])("%s of the menu on %s opens a dialog that gives the keyboard back", async (entry, on) => {
		await oneTerminal(GROUPED);
		// The press gives it the keyboard before its menu opens.
		const target = document.querySelector(on);
		if (target === null) throw new Error(`nothing at ${on}`);
		await userEvent.click(target, { button: "right" });
		await settle();
		(button(entry, menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(menu()).toBeNull();
		const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
		expect(dialog?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(dialogs()).toEqual([]);
		expect(document.activeElement).toBe(target);
	});

	it("asks for the name of a new group from a host's menu, with the keyboard, then gives it back", async () => {
		await oneTerminal(GROUPED);
		const badge = document.querySelector(`.badge-wrapper[data-host-id="${HOST_B}"]`) as Element;
		await userEvent.click(badge, { button: "right" });
		await settle();
		(button("Move to Group", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{ArrowRight}{End}");
		expect(document.activeElement?.textContent?.trim()).toBe("+ New group");
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(menu()).toBeNull();
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.contains(document.activeElement)).toBe(true);
		const values = [...(dialog?.querySelectorAll("input") ?? [])].map((field) => field.value);
		expect(values).toContain("beta");
		expect(values).not.toContain("alpha");
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(dialogs()).toEqual([]);
		expect(document.activeElement).toBe(badge);
	});

	it.each(["Close Others", "Close All"])(
		"%s of a tab asks with the keyboard, then gives it back to the tab",
		async (entry) => {
			await mountWindow({
				channels: [live("T1"), live("T2")],
				layout: { tabs: ["T1", "T2"].map((t) => ({ id: `TAB-${t}`, root: term(t, `P-${t}`) })) },
			});
			const tab = document.querySelector('[data-tab-id="TAB-T2"]') as HTMLElement;
			await userEvent.click(tab);
			await settle();
			tab.focus();
			tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
			await settle();
			(button(entry, menu() as Element) as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			await settle();
			const question = document.querySelector(".confirm-dialog");
			expect(question?.contains(document.activeElement)).toBe(true);
			await userEvent.keyboard("{Escape}");
			await settle();
			expect(document.querySelector(".confirm-dialog")).toBeNull();
			expect(document.activeElement).toBe(tab);
			if (entry === "Close All") return;
			// Confirmed, the tab is still there to take it.
			tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
			await settle();
			(button(entry, menu() as Element) as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			await settle();
			(
				button("Close", document.querySelector(".confirm-dialog") as Element) as HTMLElement
			).focus();
			await userEvent.keyboard("{Enter}");
			await settle();
			expect(document.querySelectorAll("[data-tab-id]")).toHaveLength(1);
			expect(document.activeElement).toBe(tab);
		},
	);

	it("of the profiles opens under its button with the keyboard, which pressed again closes it", async () => {
		await oneTerminal(GROUPED);
		const chevron = document.querySelector(".tab-bar__add--chevron") as HTMLElement;
		await userEvent.click(chevron);
		await settle();
		expect(menu()?.classList.contains("profile-dropdown")).toBe(true);
		expect(document.activeElement).toBe(menu()?.querySelector('[role="menuitem"]'));
		await userEvent.click(chevron);
		await settle();
		expect(menu()).toBeNull();
	});

	it("gives the keyboard to the host's button once its SSH ports are closed", async () => {
		await oneTerminal({
			...GROUPED,
			answers: { [`GET /api/hosts/${HOST_B}/ssh-ports`]: () => json([]) },
		});
		focusPane("P1");
		const badge = document.querySelector(`.badge-wrapper[data-host-id="${HOST_B}"]`) as Element;
		// No press, which would give the badge the keyboard first: the terminal is what had the keyboard before the menu.
		badge.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		(button("SSH Ports…", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(document.querySelector(".ports-dialog")?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(document.querySelector(".ports-dialog")).toBeNull();
		expect(document.activeElement).toBe(badge);
	});

	it.each([
		["from its menu", "the tab in front", "T2", "T3"],
		["from its menu", "the last tab, in front", "T3", "T2"],
		["with Delete", "the tab in front", "T2", "T3"],
	])(
		"closing %s %s leaves the keyboard on the tab that takes its place",
		async (how, _, closed, next) => {
			await mountWindow({
				channels: [live("T1"), live("T2"), live("T3")],
				layout: {
					tabs: ["T1", "T2", "T3"].map((t) => ({ id: `TAB-${t}`, root: term(t, `P-${t}`) })),
				},
			});
			const tab = (t: string) => document.querySelector(`[data-tab-id="TAB-${t}"]`) as HTMLElement;
			await userEvent.click(tab(closed));
			await settle();
			// A tab brought to the front by a press gives the keyboard to its terminal.
			expect(paneWithKeyboard()).toBe(`P-${closed}`);
			tab(closed).focus();
			if (how === "with Delete") await userEvent.keyboard("{Delete}");
			else {
				tab(closed).dispatchEvent(
					new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
				);
				await settle();
				(button("Close", menu() as Element) as HTMLElement).focus();
				await userEvent.keyboard("{Enter}");
			}
			await settle();
			expect(tab(closed)).toBeNull();
			expect(tab(next).getAttribute("aria-selected")).toBe("true");
			expect(document.activeElement).toBe(tab(next));
			// Once the keyboard has left it, a press on it gives its terminal the keyboard again.
			for (const t of ["T1", next]) {
				await userEvent.click(tab(t));
				await settle();
				expect(paneWithKeyboard()).toBe(`P-${t}`);
			}
		},
	);

	it("Delete held down closes one tab, and a tab opened next takes the keyboard", async () => {
		const { hub } = await mountWindow({
			ui: { tabs: { scope: "perHost" } },
			channels: [live("T1"), live("T2"), live("T3")],
			layout: {
				tabs: ["T1", "T2", "T3"].map((t) => ({ id: `TAB-${t}`, root: term(t, `P-${t}`) })),
			},
		});
		const tab = (t: string) => document.querySelector(`[data-tab-id="TAB-${t}"]`) as HTMLElement;
		tab("T1").focus();
		await userEvent.keyboard("{Delete>}");
		await settle();
		expect(document.activeElement).toBe(tab("T2"));
		const repeated = { key: "Delete", repeat: true, bubbles: true, cancelable: true };
		tab("T2").dispatchEvent(new KeyboardEvent("keydown", repeated));
		await settle();
		await userEvent.keyboard("{/Delete}");
		expect(document.querySelectorAll("[data-tab-id]")).toHaveLength(2);
		expect(document.activeElement).toBe(tab("T2"));
		await userEvent.keyboard("{Control>}{Shift>}T{/Shift}{/Control}");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		await settle();
		expect(document.querySelectorAll("[data-tab-id]")).toHaveLength(3);
		expect(document.activeElement?.closest("[data-tab-id]")).toBeNull();
		expect(document.activeElement).not.toBe(document.body);
	});

	it("of a terminal, opened by its shortcut, and the file columns' close each other", async () => {
		windows.on = true;
		const answer = { path: "/home", entries: [{ name: "a.txt", kind: "file", size: 1 }] };
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
			answers: { "GET /api/channels/T1/files": () => json(answer) },
		});
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const name = await vi.waitFor(() => {
			const found = document.querySelector<HTMLElement>('.files-sort[data-sort="name"]');
			if (found === null) throw new Error("no list");
			return found;
		});
		const open = () => [...document.querySelectorAll<HTMLElement>("[data-app-menu]")];
		const columns = async () => {
			name.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
			await settle();
			expect(open().map((el) => el.classList.contains("context-menu"))).toEqual([false]);
			expect(open()[0]?.contains(document.activeElement)).toBe(true);
		};
		await columns();
		focusPane("P1");
		await userEvent.keyboard("{Shift>}{F10}{/Shift}");
		await settle();
		expect(open().map((el) => el.classList.contains("context-menu"))).toEqual([true]);
		expect(open()[0]?.contains(document.activeElement)).toBe(true);
		await columns();
	});

	it("of a pane that is not the active one gives the keyboard to its terminal", async () => {
		await sideBySide();
		focusPane("P1");
		await settle();
		pane("P2")
			?.querySelector(".terminal-pane")
			?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		expect(menu()?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(menu()).toBeNull();
		expect(document.activeElement).toBe(pane("P2")?.querySelector(".xterm-helper-textarea"));
	});

	it.each([
		["the host rail", ".rail-hosts", "Add new host", ["Edit Host", "Add Host"]],
		["the terminal list", ".sidebar-list", "Add new group", ["Create Group"]],
		["a host group", ".group-header", "Rename Group", ["Rename Group"]],
	])(
		"opens over the ground of %s on its first entry, whose dialog gives the keyboard back",
		async (_, ground, first, named) => {
			await oneTerminal(GROUPED);
			const had = document.querySelector<HTMLElement>(".rail-icon-btn") as HTMLElement;
			had.focus();
			await rightClickGround(ground);
			expect(document.activeElement?.textContent?.trim()).toBe(first);
			await userEvent.keyboard("{Enter}");
			await settle();
			expect(menu()).toBeNull();
			expect(dialogs()).toHaveLength(1);
			expect(named).toContain(dialogs()[0]);
			await userEvent.keyboard("{Escape}");
			await settle();
			expect(dialogs()).toEqual([]);
			expect(document.activeElement).toBe(had);
		},
	);

	it.each([
		["Add new host", "Add Host"],
		["Recordings…", "Recordings"],
	])("of the host rail opens what %s says", async (entry, named) => {
		await oneTerminal(GROUPED);
		await rightClickGround(".rail-hosts");
		await userEvent.click(button(entry, menu() as Element) as HTMLElement);
		await settle();
		expect(dialogs()).toEqual([named]);
	});

	it.each([
		[".rail-hosts", "/api/host-groups"],
		[".sidebar-list", "/api/groups"],
	])("over %s adds a group of its own kind", async (ground, path) => {
		const { hub } = await oneTerminal(GROUPED);
		await rightClickGround(ground);
		await userEvent.click(button("Add new group", menu() as Element) as HTMLElement);
		await settle();
		await userEvent.keyboard("web{Enter}");
		await vi.waitFor(() => expect(hub.calls("POST", path)).toHaveLength(1));
		await settle();
		const made = ["/api/host-groups", "/api/groups"].flatMap((at) => hub.calls("POST", at));
		expect(made.map((call) => call.path)).toEqual([path]);
		expect(made[0]?.body).toMatchObject({ name: "web" });
	});

	it.each([
		["a host group", ".group-header"],
		["the terminal", ".terminal-pane"],
	])("of %s keeps Escape from the terminal behind until it is released", async (_, on) => {
		await oneTerminal(GROUPED);
		focusPane("P1");
		const keys = keysOf("P1");
		document
			.querySelector(on)
			?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		expect(menu()?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape>3}");
		await settle();
		expect(menu()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
		expect(keys).toEqual([]);
		await userEvent.keyboard("{/Escape}{Escape}");
		expect(keys).toEqual(["Escape"]);
	});

	it("is under the pointer at its own place, over the window", async () => {
		await oneTerminal(GROUPED);
		await openGroupMenu();
		expect(menu()?.contains(elementShownAt(menu()))).toBe(true);
	});
});

// The question about a paste of several lines belongs to its pane: the others go on being used.
describe("a paste waiting for an answer", () => {
	it("leaves the other pane to the mouse and the keyboard, and sends nothing in its own", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1", CLIENT_HERE), live("T2", CLIENT_HERE)],
			layout: {
				tabs: [{ id: "TAB1", root: split("horizontal", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		const inputs = () =>
			hub.frames("INPUT").map((f) => [f.channelId, new TextDecoder().decode(f.data as Uint8Array)]);
		const question = () => pane("P1")?.querySelector(".paste-confirm") ?? null;
		focusPane("P1");
		const there = new Set(document.querySelectorAll("*"));
		const clipboardData = new DataTransfer();
		clipboardData.setData("text/plain", "make\nmake install");
		pane("P1")
			?.querySelector("textarea")
			?.dispatchEvent(
				new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
			);
		await settle();
		expect(question()?.contains(document.activeElement)).toBe(true);
		expect(document.activeElement?.tagName, "a key typed on does not paste").not.toBe("BUTTON");

		const other = pane("P2")?.querySelector(".xterm") as Element;
		expect(other.contains(elementShownAt(other)), "nothing covers the other pane").toBe(true);
		const free = other.getBoundingClientRect();
		for (const el of document.querySelectorAll("*")) {
			const box = el.getBoundingClientRect();
			const over =
				box.left < free.right &&
				box.right > free.left &&
				box.top < free.bottom &&
				box.bottom > free.top;
			if (!there.has(el)) expect(over, `over it: ${el.className}`).toBe(false);
		}
		// Nor its own pane: the card is all there is of the question.
		const added = [...document.querySelectorAll("*")].filter((el) => !there.has(el));
		expect(added.filter((el) => !question()?.contains(el))).toEqual([]);
		for (const pseudo of ["::before", "::after", "::backdrop"])
			expect(getComputedStyle(question() as Element, pseudo).content, pseudo).toMatch(
				/none|normal/,
			);
		// What a real terminal does of a press: this one is a double.
		const input = other.querySelector("textarea") as HTMLElement;
		other.addEventListener("mouseup", () => input.focus(), { once: true });
		await userEvent.click(other);
		await settle();
		expect(document.activeElement).toBe(input);
		await userEvent.keyboard("x");

		expect(inputs()).toEqual([["T2", "x"]]);
		expect(question()).not.toBeNull();

		await userEvent.click(button("Paste", question() as Element) as HTMLElement);
		await settle();
		expect(question()).toBeNull();
		expect(inputs()).toEqual([
			["T2", "x"],
			["T1", "make\rmake install"],
		]);
	});
});

// What had the keyboard can go while a dialog or a menu is open: the window's own place takes it.
describe("the keyboard, once what had it is gone", () => {
	const HOSTS = [
		{ id: HOST_A, label: "alpha", type: "local" as const },
		{ id: HOST_B, label: "beta", type: "ssh" as const },
	];
	const badge = () =>
		document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${HOST_B}"]`);
	const menu = () => document.querySelector<HTMLElement>("[data-app-menu]");
	const openHostMenu = async () => {
		badge()?.focus();
		badge()?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		expect(menu()?.contains(document.activeElement)).toBe(true);
	};
	const maximizeFiles = async () => {
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		await click("Maximize the files panel");
		await settle();
		expect(document.querySelector(".pane-area")?.hasAttribute("inert")).toBe(true);
	};
	const inFilesPanel = () => document.activeElement?.closest("#files-panel") !== null;

	it.each([
		["the active pane", false],
		["the files panel that fills the tab", true],
	])("is in %s after a host is deleted from its own button", async (_, maximized) => {
		const { hub } = await oneTerminal({ hosts: HOSTS });
		if (maximized) await maximizeFiles();
		hub.answers.set(`DELETE /api/hosts/${HOST_B}`, () => {
			hub.hosts = hub.hosts.filter((host) => host.id !== HOST_B);
			return json({});
		});
		await openHostMenu();
		(button("Delete", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		const question = document.querySelector(".delete-host-modal") as Element;
		(button("Delete", question) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(badge()).toBeNull());
		await settle();
		expect(document.querySelector(".delete-host-modal")).toBeNull();
		if (maximized) expect(inFilesPanel()).toBe(true);
		else expect(paneWithKeyboard()).toBe("P1");
	});

	/** The question that deletes HOST_B, open; each `refuse` answers the request sent, once. */
	async function askToDelete() {
		const { hub } = await oneTerminal({ hosts: HOSTS });
		let answer: ((response: Response) => void) | null = null;
		const held = () =>
			new Promise<Response>((done) => {
				answer = done;
			});
		hub.answers.set(`DELETE /api/hosts/${HOST_B}`, held);
		hub.answers.set(`DELETE /api/hosts/${HOST_B}?force=true`, held);
		await openHostMenu();
		(button("Delete", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		const question = document.querySelector(".delete-host-modal") as Element;
		return {
			question,
			confirm: button("Delete", question) as HTMLButtonElement,
			refuse: async (error: Record<string, unknown>) => {
				await vi.waitFor(() => expect(answer).not.toBeNull());
				answer?.(json({ error }, 409));
				answer = null;
				await vi.waitFor(() =>
					expect(question.querySelector('[role="alert"], .typing-text')).not.toBeNull(),
				);
				await settle();
			},
		};
	}
	const BUSY = { code: "HOST_BUSY", message: "busy" };
	const WOULD_END = { code: "TERMINALS_WOULD_END", message: "two", terminals: 2, unreachable: 0 };

	it("stays in the question that deletes a host, each time the hub refuses", async () => {
		const { question, confirm, refuse } = await askToDelete();
		const send = async () => {
			confirm.focus();
			await userEvent.keyboard("{Enter}");
			// The browser takes the keyboard off the disabled button.
			await vi.waitFor(() => expect(document.activeElement).toBe(document.body));
		};
		await send();
		await refuse(BUSY);
		expect(document.activeElement, "refused").toBe(confirm);
		await send();
		await refuse(WOULD_END);
		expect(document.activeElement, "asked for the name").toBe(question.querySelector("input"));
		await userEvent.keyboard(question.querySelector(".typing-text strong")?.textContent ?? "");
		await send();
		await refuse(BUSY);
		await vi.waitFor(() => expect(question.querySelector('[role="alert"]')).not.toBeNull());
		await settle();
		expect(document.activeElement, "refused, the name given").toBe(confirm);
	});

	it.each([
		["refuses", BUSY],
		["asks for the name", WOULD_END],
	])("stays on Cancel, moved there before the hub %s", async (_, error) => {
		const { question, confirm, refuse } = await askToDelete();
		confirm.focus();
		await userEvent.keyboard("{Enter}");
		const cancel = button("Cancel", question) as HTMLElement;
		cancel.focus();
		await refuse(error);
		expect(document.activeElement).toBe(cancel);
	});

	it.each(["Add Host", "Import SSH Config"])(
		"is in the active pane after %s, opened from the palette, is closed",
		async (row) => {
			await oneTerminal();
			focusPane("P1");
			await runPaletteRow(row);
			expect(document.activeElement?.closest('[aria-modal="true"]')).not.toBeNull();
			await userEvent.keyboard("{Escape}");
			await settle();
			expect(document.querySelector('[aria-modal="true"]')).toBeNull();
			expect(paneWithKeyboard()).toBe("P1");
		},
	);

	it.each(["Add Host", "Pair a device", "Keyboard Shortcuts", "Settings"])(
		"is in the files panel that fills the tab after %s is closed",
		async (row) => {
			await oneTerminal();
			await maximizeFiles();
			await runPaletteRow(row);
			expect(document.activeElement?.closest('[aria-modal="true"]')).not.toBeNull();
			await userEvent.keyboard("{Escape}");
			await vi.waitFor(() => expect(document.querySelector('[aria-modal="true"]')).toBeNull());
			await settle();
			expect(inFilesPanel()).toBe(true);
		},
	);

	it("is in the active pane when the host of an open menu goes, and the menu with it", async () => {
		const { hub } = await oneTerminal({ hosts: HOSTS });
		await openHostMenu();
		hub.hosts = hub.hosts.filter((host) => host.id !== HOST_B);
		await useHostsStore().fetchHosts();
		await settle();
		expect(badge()).toBeNull();
		await settle();
		expect(menu()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("is on the active tab after another one is closed from its own menu", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: { tabs: ["T1", "T2"].map((t) => ({ id: `TAB-${t}`, root: term(t, `P-${t}`) })) },
		});
		const active = document.querySelector('[data-tab-id][aria-selected="true"]') as HTMLElement;
		const other = document.querySelector('[data-tab-id][aria-selected="false"]') as HTMLElement;
		other.focus();
		expect(document.activeElement).toBe(other);
		other.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		(button("Close", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(other.isConnected).toBe(false);
		expect(document.activeElement).toBe(active);
	});

	it("is on the button that opens a terminal after the only tab is closed from its menu", async () => {
		await oneTerminal();
		const tab = document.querySelector('[data-tab-id="TAB1"]') as HTMLElement;
		tab.focus();
		tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		(button("Close", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(tab.isConnected).toBe(false);
		expect(document.activeElement?.matches(".pane-empty button")).toBe(true);
	});

	it("is in the active pane when the host whose SSH ports are open goes", async () => {
		const { hub } = await oneTerminal({
			hosts: HOSTS,
			answers: { [`GET /api/hosts/${HOST_B}/ssh-ports`]: () => json([]) },
		});
		await openHostMenu();
		(button("SSH Ports…", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(document.querySelector(".ports-dialog")?.contains(document.activeElement)).toBe(true);
		hub.hosts = hub.hosts.filter((host) => host.id !== HOST_B);
		await useHostsStore().fetchHosts();
		await settle();
		expect(document.querySelector(".ports-dialog")).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it.each([".wrd-deny", ".wrd-allow"])(
		"is in the active pane after a request to write is answered from its card: %s",
		async (answer) => {
			await oneTerminal();
			useWriteLockStore().incomingRequest = { channelId: "T1", fromClientId: "other" };
			await settle();
			(document.querySelector(answer) as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			await settle();
			expect(document.querySelector(".wrd-card")).toBeNull();
			expect(paneWithKeyboard()).toBe("P1");
		},
	);

	it("stays where it is when a request to write goes without it", async () => {
		await oneTerminal({ hosts: HOSTS });
		badge()?.focus();
		useWriteLockStore().incomingRequest = { channelId: "T1", fromClientId: "other" };
		await settle();
		useWriteLockStore().incomingRequest = null;
		await settle();
		expect(document.querySelector(".wrd-card")).toBeNull();
		expect(document.activeElement).toBe(badge());
	});

	it("is on the button that opens a terminal once every tab is closed from a tab's menu", async () => {
		await oneTerminal();
		const tab = document.querySelector('[data-tab-id="TAB1"]') as HTMLElement;
		tab.focus();
		tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		(button("Close All", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		const question = document.querySelector(".confirm-dialog");
		if (question !== null) {
			(button("Close", question) as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			await settle();
		}
		expect(tab.isConnected).toBe(false);
		expect(document.activeElement?.matches(".pane-empty button")).toBe(true);
	});

	it("is in the active pane after an ended terminal is deleted from its own menu", async () => {
		await oneTerminal({
			channels: [live("T1"), { ...live("T2"), status: "dead" }],
			// Late, as a hub's is: the menu has given the keyboard back to the row by then.
			answers: {
				"DELETE /api/channels/dead/named": async () => {
					await new Promise((done) => setTimeout(done, 100));
					return undefined;
				},
			},
		});
		const row = document.querySelector('[data-channel-id="T2"]') as HTMLElement;
		row.focus();
		expect(document.activeElement).toBe(row);
		row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		(button("Delete", menu() as Element) as HTMLElement).focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(row.isConnected).toBe(false));
		await settle();
		expect(paneWithKeyboard()).toBe("P1");
	});

	// The bin goes once the hub has answered, after the question gave the keyboard back to it.
	it("is on Cancel, then in the active pane once the ended terminals are cleared", async () => {
		await oneTerminal({
			channels: [live("T1"), { ...live("T2"), status: "dead" }],
			answers: {
				"DELETE /api/channels/dead/named": async () => {
					await new Promise((done) => setTimeout(done, 100));
					return undefined;
				},
			},
		});
		const bin = button("Delete all dead channels") as HTMLElement;
		bin.focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(document.activeElement).toBe(bin);

		await userEvent.keyboard("{Enter}");
		await settle();
		await userEvent.tab();
		expect(document.activeElement?.textContent?.trim()).toBe("Delete");
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(bin.isConnected).toBe(false));
		await settle();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("is in the files panel that fills the tab after a menu whose opener has gone", async () => {
		await oneTerminal({ hosts: HOSTS });
		await maximizeFiles();
		await openHostMenu();
		badge()?.remove();
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(menu()).toBeNull();
		expect(inFilesPanel()).toBe(true);
	});

	it.each(["Escape", "Tab"])(
		"is in the active pane after %s in a menu whose opener has gone",
		async (key) => {
			await oneTerminal({ hosts: HOSTS });
			await openHostMenu();
			badge()?.remove();
			await userEvent.keyboard(`{${key}}`);
			await settle();
			expect(menu()).toBeNull();
			expect(paneWithKeyboard()).toBe("P1");
		},
	);

	it("stays in the dialog an entry opened, and closing it gives it to the active pane", async () => {
		await oneTerminal({ hosts: HOSTS });
		await openHostMenu();
		(button("Edit Host", menu() as Element) as HTMLElement).focus();
		badge()?.remove();
		await userEvent.keyboard("{Enter}");
		await settle();
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.contains(document.activeElement)).toBe(true);
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(dialogs()).toEqual([]);
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("is where it was before the palette once that is closed, or in the active pane", async () => {
		await oneTerminal({ hosts: HOSTS });
		focusPane("P1");
		await press("P", { ctrl: true, shift: true });
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(dialogs()).toEqual([]);
		expect(paneWithKeyboard()).toBe("P1");

		badge()?.focus();
		await press("P", { ctrl: true, shift: true });
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(document.activeElement).toBe(badge());

		await press("P", { ctrl: true, shift: true });
		badge()?.remove();
		// From a result as from the field.
		(document.querySelector(".palette-item") as HTMLElement).focus();
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it.each([
		["added", "Add port", "POST", ""],
		["changed", "Edit", "PATCH", "/rule"],
	])(
		"is in the form of the SSH ports after a port %s is refused, what was typed kept",
		async (_, opens, method, path) => {
			const rule = {
				id: "rule",
				enabled: false,
				local_port: 22,
				remote_host: "localhost",
				remote_port: 22,
				status: "disabled",
			};
			await oneTerminal({
				hosts: HOSTS,
				answers: {
					[`GET /api/hosts/${HOST_B}/ssh-ports`]: () => json([rule]),
					// Late enough for the browser to take the keyboard off the disabled button.
					[`${method} /api/hosts/${HOST_B}/ssh-ports${path}`]: async () => {
						await new Promise((done) => setTimeout(done, 100));
						return json({ error: { code: "SSH_PORT_CLAIMED", message: "claimed" } }, 409);
					},
				},
			});
			await openHostMenu();
			(button("SSH Ports…", menu() as Element) as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			await settle();
			const ports = document.querySelector(".ports-dialog") as Element;
			(button(opens, ports) as HTMLElement).click();
			await settle();
			const [, remote] = ports.querySelectorAll<HTMLInputElement>(".ports-fields input");
			await userEvent.fill(remote as Element, "5522");
			(button("Save port", ports) as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			await vi.waitFor(() => expect(document.activeElement).toBe(document.body));
			await vi.waitFor(() => expect(ports.querySelector('[role="alert"]')).not.toBeNull());
			await settle();
			expect(document.activeElement).toBe(button("Save port", ports));
			expect(remote?.value).toBe("5522");
		},
	);

	it("is in the active pane after a press beside a dialog whose text was pressed first", async () => {
		await oneTerminal();
		focusPane("P1");
		await runPaletteRow("Add Host");
		const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
		// A press on text takes the keyboard off its control.
		(document.activeElement as HTMLElement).blur();
		await userEvent.click(dialog.parentElement as Element, { position: { x: 5, y: 5 } });
		await settle();
		expect(dialogs()).toEqual([]);
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("is on the button that opens a terminal when there is none", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [] },
		});

		await runPaletteRow("Add Host");
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(dialogs()).toEqual([]);
		expect(document.activeElement?.matches(".pane-empty button")).toBe(true);
	});

	it("is on the settings' page when a dialog over them closes and its button is gone", async () => {
		await oneTerminal();
		await press(",", { ctrl: true });
		const panel = document.querySelector(".settings-panel") as HTMLElement;
		const opener = document.createElement("button");
		panel.append(opener);
		opener.focus();
		window.dispatchEvent(
			new CustomEvent("nt:window-background-restart", { detail: { effect: "mica" } }),
		);
		await settle();
		expect(document.querySelector(".confirm-dialog")?.contains(document.activeElement)).toBe(true);
		opener.remove();
		await userEvent.keyboard("{Escape}");
		await settle();
		expect(document.querySelector(".confirm-dialog")).toBeNull();
		expect(document.activeElement).toBe(
			panel.querySelector(".settings-content :is(button, input, select)"),
		);
	});
});

// The host rail and the terminal list, which a button hides, and which float over the panes once
// folded, or in a compact window (#1560). What opens and closes them is tested in App.spec.ts;
// here, where they sit, and that what floats resizes nothing.
describe("the host rail and the terminal list", () => {
	const rail = ".app-layout > .host-rail";
	const list = ".app-layout > .channel-sidebar";
	const main = ".terminal-main";
	const toggle = () => document.querySelector<HTMLElement>(".panels-button button") as HTMLElement;
	const host = () =>
		document.querySelector<HTMLElement>(".host-rail [data-host-id]") as HTMLElement;
	const width = (selector: string) => box(selector).width;
	const open = (setup: Parameters<typeof mountWindow>[0] = {}) =>
		mountWindow({
			channels: [live("T1"), live("T2"), { ...live("T3"), status: "dead" }],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
			...setup,
		});
	/** Once what slides in is in place. */
	async function still(): Promise<void> {
		await settle();
		await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)));
	}
	async function pressOn(el: HTMLElement): Promise<void> {
		await userEvent.click(el);
		await still();
	}

	it("give the tabs and the panes their place when hidden, and take it back", async () => {
		await open({ ui: { layout: { sidebarWidth: 260 } } });
		const before = placeOf(box(main));
		expect([width(rail), width(list), box(main).left]).toEqual([48, 260, 308]);

		await pressOn(toggle());
		expect([width(rail), width(list)]).toEqual([0, 0]);
		expect([box(main).left, width(main)]).toEqual([0, 1400]);

		await pressOn(toggle());
		expect(placeOf(box(main))).toEqual(before);
	});

	it("keep their button in sight beside tabs scrolled to their end", async () => {
		const ids = Array.from({ length: 30 }, (_, i) => i + 1);
		await open({
			channels: ids.map((n) => live(`T${n}`)),
			layout: { tabs: ids.map((n) => ({ id: `TAB${n}`, root: term(`T${n}`, `P${n}`) })) },
		});
		const bar = document.querySelector(".tab-bar") as HTMLElement;
		bar.scrollLeft = bar.scrollWidth;
		await settle();
		expect(bar.scrollLeft).toBeGreaterThan(0);
		expect(box(".panels-button").right).toBeLessThanOrEqual(box(".tab-bar").left);
		await pressOn(toggle());
		expect(box(main).left).toBe(0);
	});

	it("show a folded list over the panes, which it resizes only once pinned", async () => {
		await open({
			ui: { layout: { sidebarWidth: 260 } },
			storage: { "lasterm:panels:list-folded": "true" },
		});
		const folded = placeOf(box(main));
		expect(box(main).left).toBe(48);

		await pressOn(host());
		expect(placeOf(box(list))).toEqual([48, 32, 260, box(".app-layout").height - 32]);
		expect(placeOf(box(main))).toEqual(folded);
		// Over the panes, and under the row of the tabs.
		const at = (x: number, y: number) => document.elementFromPoint(x, y);
		expect(at(100, box(".app-layout").top + 200)?.closest(".channel-sidebar")).not.toBeNull();
		expect(at(box(main).left + 12, box(main).top + 16)?.closest(".panels-button")).not.toBeNull();

		await pressOn(button("Keep the terminal list open") as HTMLElement);
		expect([box(main).left, width(main)]).toEqual([308, 1400 - 308]);
	});

	it("float over the files panel", async () => {
		await open({
			storage: { "lasterm:panels:list-folded": "true", "lasterm:files:open": "true" },
			ui: { transfer: { panelSide: "left" } },
		});
		const files = box("#files-panel");
		await pressOn(host());
		const covered = box(list);
		expect(covered.right).toBeGreaterThan(files.left + 20);
		const there = document.elementFromPoint(files.left + 10, files.top + 40);
		expect(there?.closest(".channel-sidebar")).not.toBeNull();
	});

	it.each([390, 320])("float together in a window %i px wide, and resize nothing", async (wide) => {
		await page.viewport(wide, 844);
		await open();
		const before = placeOf(box(main));
		expect(before.slice(0, 3)).toEqual([0, box(".app-layout").top, wide]);

		await pressOn(toggle());
		expect(placeOf(box(main))).toEqual(before);
		expect(width(rail)).toBe(56);
		expect(box(list).left).toBe(56);
		expect(box(list).top).toBe(box(".top-bar").bottom);
		expect(wide - box(list).right).toBeGreaterThanOrEqual(48);
		expect(document.querySelectorAll(".app-layout > .resize-handle")).toHaveLength(0);

		// The strip beside them, tapped.
		await userEvent.click(document.querySelector(".panels-veil") as HTMLElement, {
			position: { x: wide - 20, y: 400 },
		});
		await still();
		expect(width(rail)).toBe(0);
		expect(placeOf(box(main))).toEqual(before);
	});

	it("are large enough for a finger in a compact window", async () => {
		await page.viewport(390, 844);
		await open({
			hosts: [
				{ id: HOST_A, label: "alpha", type: "local" },
				{ id: HOST_B, label: "bravo", type: "ssh", host_group_id: "G1" },
			],
			hostGroups: [{ id: "G1", name: "Servers" }],
			ui: { layout: { hostRailBadgeSize: "small", hostRailColumns: 3 } },
		});
		const size = (el: Element) => {
			const { width, height } = el.getBoundingClientRect();
			return [el.className, Math.min(44, Math.round(width)), Math.min(44, Math.round(height))];
		};
		const small = (els: Element[]) =>
			els.map(size).filter(([, width, height]) => width !== 44 || height !== 44);
		expect(small([toggle(), document.querySelector(".tab-bar__add--main") as Element])).toEqual([]);
		expect(box(".top-bar").height).toBe(44);

		await pressOn(toggle());
		const controls = [
			...document.querySelectorAll(
				[rail, list]
					.flatMap((panel) => [
						`${panel} button`,
						`${panel} [role="button"]`,
						`${panel} [tabindex]`,
					])
					.join(", "),
			),
		].filter((el) => el.getBoundingClientRect().width > 0);
		expect(controls.length).toBeGreaterThan(8);
		expect(small(controls)).toEqual([]);
	});

	it("offer a finger the button that loads the hosts again", async () => {
		await page.viewport(390, 844);
		await open({ answers: { "GET /api/hosts": () => new Response("{}", { status: 500 }) } });
		await pressOn(toggle());
		const { width, height } = box(`${rail} .rail-load-error-retry`);
		expect(width).toBeGreaterThanOrEqual(44);
		expect(height).toBeGreaterThanOrEqual(44);
	});

	it("leave the main area 200 px in a window of 600 px", async () => {
		await page.viewport(600, 800);
		const { hub } = await open({
			ui: { layout: { sidebarWidth: 400, hostRailColumns: 5, hostRailBadgeSize: "large" } },
		});
		expect(width(main)).toBeGreaterThanOrEqual(200);
		expect(width(list)).toBe(144);
		await page.viewport(1400, 800);
		await vi.waitFor(() => expect(width(list)).toBe(400));
		expect(hub.calls("PUT", "/api/config/ui")).toEqual([]);
	});

	it("give the keyboard to the terminal on a click that lands on no control", async () => {
		await open({ storage: { "lasterm:panels:list-folded": "true" } });
		await pressOn(host());
		expect(document.activeElement).toBe(host());
		const bar = box(".tab-bar");
		await userEvent.click(document.querySelector(".terminal-main") as HTMLElement, {
			position: { x: bar.right - box(main).left - 40, y: 16 },
		});
		await still();
		expect(width(list)).toBe(0);
		expect(document.activeElement?.closest("[data-pane-id]")).not.toBeNull();
	});

	it("give the keyboard back to the terminal on a click beside them, in a compact window", async () => {
		await page.viewport(390, 800);
		await open();
		const had = focusPane("P1");
		await userEvent.keyboard("{Control>}{Shift>}B{/Shift}{/Control}");
		await still();
		expect(document.activeElement).not.toBe(had);
		await userEvent.click(document.querySelector(".panels-veil") as HTMLElement, {
			position: { x: 370, y: 300 },
		});
		await still();
		expect(width(list)).toBe(0);
		expect(document.activeElement).toBe(had);
	});

	// Its rules made to apply here, rather than emulated: that reaches the page's other spec files.
	it("appear at once under reduced motion", async () => {
		await open({ storage: { "lasterm:panels:list-folded": "true" } });
		const reduced = [...document.styleSheets]
			.flatMap((sheet) => [...sheet.cssRules])
			.filter((rule) => rule instanceof CSSMediaRule)
			.filter((rule) => rule.conditionText === "(prefers-reduced-motion: reduce)");
		for (const rule of reduced) rule.media.mediaText = "all";
		onTestFinished(() => {
			for (const rule of reduced) rule.media.mediaText = "(prefers-reduced-motion: reduce)";
		});
		host().click();
		await settle(1);
		expect(getComputedStyle(document.querySelector(list) as Element).animationName).toBe("none");
	});

	it("slide in, in less than 200 ms", async () => {
		await open({ storage: { "lasterm:panels:list-folded": "true" } });
		host().click();
		await settle(1);
		const style = getComputedStyle(document.querySelector(list) as Element);
		expect(style.animationName).not.toBe("none");
		expect(Number.parseFloat(style.animationDuration)).toBeGreaterThan(0);
		expect(Number.parseFloat(style.animationDuration)).toBeLessThan(0.2);
		expect(style.opacity).toBe("1");
	});
});
