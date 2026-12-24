/**
 * TerminalPane drawn by a browser (#936): what happy-dom does not compute, a
 * pointer over a button and a click reaching whatever lies under the point it
 * lands on. The pane is mounted whole, as TerminalPane.fixture.ts sets it up,
 * with base.css and a bundled theme, in a box of a real size.
 */
import { BUNDLED_THEMES, DISPLAY_LANGUAGES, type VisualProfile } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createApp, h, type Ref, ref } from "vue";
import "../styles/base.css";

vi.mock("../utils/tauri-runtime.js", { spy: true });

import { useChannelsStore } from "../stores/channels.js";
import { useConfigStore } from "../stores/config.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostsStore } from "../stores/hosts.js";
import { useNotificationStore } from "../stores/notifications.js";
import { useRecordingsStore } from "../stores/recordings.js";
import { useSessionStore } from "../stores/session.js";
import { contrastRatio, TEXT_CONTRAST_AA, useThemeStore } from "../stores/theme.js";
import { useTransfersStore } from "../stores/transfers.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { isWindowsDesktop } from "../utils/tauri-runtime.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";
import {
	drawnGround,
	EVERY_THEME,
	inEachState,
	layersAt,
	pixels,
	type Rgb,
	sameColour,
	textContrast,
	textsIn,
	themeColour,
	withoutTransitions,
} from "./calm-look.fixture.js";
import {
	attaches,
	attachOk,
	button,
	CLIENT,
	closePane,
	freshWindow,
	HOST,
	hear,
	host,
	lastOutput,
	mount,
	mountPane,
	press,
	refuse,
	root,
	S,
	settle,
	spawnRefused,
	spawns,
	T,
} from "./TerminalPane.fixture.js";

// The theme sets its tokens on the document, whichever window's stores do it.
// The pointer rests at the page's centre, wherever an earlier test left it,
// such as on a button this one reads before hovering it (#948).
beforeEach(async () => {
	setActivePinia(createPinia());
	useThemeStore().applyTheme(BUNDLED_THEMES["one-half-dark"]!);
	await userEvent.unhover(document.body);
	const still = withoutTransitions();
	return () => still.remove();
});

/** The pane's box: a pane's size, inside the page the browser shows. */
function sized(): void {
	root.style.width = "400px";
	root.style.height = "500px";
}

/** Another menu of the window, open. */
function mountOther(): void {
	const place = document.createElement("div");
	root.append(place);
	const other = createApp({
		render: () =>
			h(AppMenu, { open: true, x: 10, y: 10, label: "Others" }, () =>
				h(AppMenuItem, () => "Other"),
			),
	});
	other.mount(place);
	onTestFinished(() => other.unmount());
}

/** What a click at (x, y) lands on: a point off the page lands on nothing, which fails. */
function clickAt(x: number, y: number): Element {
	const hit = document.elementFromPoint(x, y);
	if (hit === null) throw new Error(`a click at ${x},${y} lands on nothing: off the page`);
	return hit;
}

/** What a click at the middle of `el` lands on. */
function clickAtMiddleOf(el: Element): Element {
	const box = el.getBoundingClientRect();
	return clickAt(box.left + box.width / 2, box.top + box.height / 2);
}

/** What a click near the bottom-left corner of the pane lands on: well away from any card. */
function clickNearCorner(): Element {
	const box = root.querySelector(".terminal-pane")!.getBoundingClientRect();
	return clickAt(box.left + 12, box.bottom - 12);
}

/** The one element `selector` names in the pane. */
function one(selector: string): Element {
	const found = root.querySelector(selector);
	if (found === null) throw new Error(`no ${selector} in the pane`);
	return found;
}

const card = () => root.querySelector(".exit-card");

/** A pane over T, which has ended. */
async function openEnded(): Promise<void> {
	mountPane(ref(T), "dead", { setUp: () => useHostsStore().hosts.push(host(HOST, "pi")) });
	sized();
	await vi.waitFor(() => expect(attaches()).toHaveLength(1));
	refuse(T, lastOutput());
	await vi.waitFor(() => expect(card()).not.toBeNull());
}

describe("TerminalPane failure, drawn", () => {
	// The error's own ground and buttons, above the terminal's opaque ground,
	// which once hid every message a pane had to give; and its buttons take the
	// click the overlay around them lets through.
	it("paints a failure above the terminal, and takes clicks on its buttons", async () => {
		freshWindow();
		useChannelsStore().registerPendingSpawn("pending-1", HOST);
		mount({ channel: ref<string | null>("pending-1") });
		sized();
		await vi.waitFor(() => expect(spawns()).toHaveLength(1));
		spawnRefused("SPAWN_FAILED", "the shell could not start");
		await vi.waitFor(() => expect(button("Retry")).toBeDefined());

		const message = root.querySelector(".terminal-error__box span")!;
		expect(clickAtMiddleOf(message).closest(".terminal-error__box")).toBe(
			one(".terminal-error__box"),
		);
		expect(clickAtMiddleOf(button("Retry")!)).toBe(button("Retry"));
		expect(clickAtMiddleOf(button("Close")!)).toBe(button("Close"));
	});

	it("keeps its buttons in a narrow pane, however long a word the reason holds", async () => {
		freshWindow();
		useChannelsStore().registerPendingSpawn("pending-1", HOST);
		mount({ channel: ref<string | null>("pending-1") });
		sized();
		root.style.width = "150px";
		await vi.waitFor(() => expect(spawns()).toHaveLength(1));
		spawnRefused("SPAWN_FAILED", `/srv/${"averylongname".repeat(10)}`);
		await vi.waitFor(() => expect(button("Retry")).toBeDefined());

		const pane = one(".terminal-pane").getBoundingClientRect();
		const reason = one(".terminal-error__box span");
		expect(reason.getBoundingClientRect().left).toBeGreaterThanOrEqual(pane.left);
		expect(reason.getBoundingClientRect().right).toBeLessThanOrEqual(pane.right);
		for (const label of ["Retry", "Close"]) {
			const box = button(label)!.getBoundingClientRect();
			expect(box.left, label).toBeGreaterThanOrEqual(pane.left);
			expect(box.right, label).toBeLessThanOrEqual(pane.right);
			expect(clickAtMiddleOf(button(label)!)).toBe(button(label));
		}
	});
});

describe("TerminalPane exit card, drawn (#927)", () => {
	// What the terminal last printed can be scrolled and selected around the
	// card: the overlay lets the pointer through everywhere but on the card.
	it("lets the pointer through to an ended terminal's output around its card", async () => {
		await openEnded();

		expect(clickNearCorner().closest(".terminal-container")).toBe(one(".terminal-container"));
		expect(clickAtMiddleOf(one(".exit-card")).closest(".exit-card")).toBe(one(".exit-card"));
		expect(clickAtMiddleOf(button("Restart")!)).toBe(button("Restart"));
	});

	// Over a terminal the hub has no record of, the screen is not that
	// terminal's: the scrim keeps the pointer.
	it("keeps the pointer on the gone card's scrim around it", async () => {
		mountPane(ref(T), "live");
		sized();
		await vi.waitFor(() => expect(attaches()).toHaveLength(1));
		hear({ type: "ERROR", code: "CHANNEL_NOT_FOUND", message: "No such terminal.", channelId: T });
		await vi.waitFor(() => expect(card()).not.toBeNull());

		expect(clickNearCorner().closest(".exit-overlay")).toBe(one(".exit-overlay"));
		expect(clickAtMiddleOf(button("Close")!)).toBe(button("Close"));
	});

	// The quiet line in place of the card (#595) has nothing to click; its
	// Cancel, while it waits for its host (#605), takes the click.
	it("lets the pointer through the quiet line, and onto its Cancel", async () => {
		await openEnded();
		button("Restart")?.click();
		await vi.waitFor(() => expect(spawns()).toHaveLength(1));
		spawnRefused("HOST_UNREACHABLE", "pi cannot be reached", {
			hostId: HOST,
			hostStatus: "disconnected",
		});
		await vi.waitFor(() => expect(button("Cancel")).toBeDefined());

		const line = root.querySelector(".exit-status__text")!;
		expect(line.textContent).toBe("Waiting for pi…");
		expect(clickAtMiddleOf(line).closest(".terminal-container")).toBe(one(".terminal-container"));
		expect(clickAtMiddleOf(button("Cancel")!)).toBe(button("Cancel"));
	});
});

describe("TerminalPane buttons under the pointer", () => {
	/** Reads the button in each state, and that the pointer changes what it is drawn on. */
	async function expectReadable(label: string): Promise<void> {
		const grounds: string[] = [];
		await inEachState(button(label)!, (state) => {
			expect(textContrast(button(label)!), `${label} ${state}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			grounds.push(drawnGround(button(label)!).join());
		});
		expect(new Set(grounds).size, `${label}: ${grounds.join(" | ")}`).toBe(3);
	}

	it("keeps the card's buttons readable", async () => {
		await openEnded();
		for (const label of ["Restart", "Close"]) await expectReadable(label);
	});

	it("keeps the quiet line's Cancel readable", async () => {
		await openEnded();
		button("Restart")?.click();
		await vi.waitFor(() => expect(spawns()).toHaveLength(1));
		spawnRefused("HOST_UNREACHABLE", "pi cannot be reached", {
			hostId: HOST,
			hostStatus: "disconnected",
		});
		await vi.waitFor(() => expect(button("Cancel")).toBeDefined());
		await settle();
		await expectReadable("Cancel");
	});
});

describe("TerminalPane REC mark, drawn (#80)", () => {
	const mocha = BUNDLED_THEMES["catppuccin-mocha"]!;
	const { badgeDanger: _danger, ...ui } = mocha.ui;
	const midGrey = {
		...mocha,
		name: "mid-grey",
		colors: { ...mocha.colors, background: "#707070" },
		ui: { ...ui, badge: "#606060" },
	};
	for (const [name, theme] of Object.entries({ ...BUNDLED_THEMES, "a mid-grey theme": midGrey })) {
		// Mutation caught: the theme's red on a darkened ground (2.2:1 in one-half-light).
		it(`reads the REC mark in ${name}`, async () => {
			useThemeStore().applyTheme(theme);
			mountPane(ref(T), "live");
			sized();
			await vi.waitFor(() => expect(attaches()).toHaveLength(1));
			const recordings = useRecordingsStore();
			vi.spyOn(recordings, "refresh").mockResolvedValue();
			recordings.onState({
				type: "RECORDING_STATE",
				channelId: T,
				recordingId: "01K80REC000000000000000000",
				title: "build",
			});
			await settle();
			const mark = one(".pane-rec");
			const ratio = textContrast(mark);
			expect(ratio, `REC: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
		});
	}
});

describe("TerminalPane colours, drawn (#1382)", () => {
	// The text's colours come from xterm, the ground under it from the pane: both are those of its
	// host's theme, over a window in the global one.
	it("paints the ground of its host's theme, whatever the window's", async () => {
		mountPane(ref(T), "live", {
			setUp: () => {
				useHostsStore().hosts = [host(HOST, "pi", JSON.stringify({ theme: "nord" }))];
				const themes = useThemeStore();
				themes.availableThemes = Object.values(BUNDLED_THEMES);
				themes.setGlobalTheme(BUNDLED_THEMES["one-half-light"]!);
			},
		});
		sized();
		await vi.waitFor(() => expect(attaches()).toHaveLength(1));

		const ground = () => getComputedStyle(one(".terminal-container")).backgroundColor;
		expect(ground()).toBe("rgb(46, 52, 64)");
		useHostsStore().hosts = [host(HOST, "pi")];
		await vi.waitFor(() => expect(ground()).toBe("rgb(250, 250, 250)"));
	});
});

// ─── The calm look (#1378) ───────────────────────────────────────────────────

/** A live pane on a host with this look, 400×500 at the page's corner, once its terminal answered. */
async function openLook(
	visualProfile: Partial<VisualProfile> = {},
	{
		size = {},
		...props
	}: {
		beside?: Ref<string | null>;
		activeAt?: Ref<number>;
		size?: { cols?: number; rows?: number };
	} = {},
): Promise<HTMLElement> {
	mountPane(ref(T), "live", {
		...props,
		setUp: () => {
			useHostsStore().hosts = [host(HOST, "pi", JSON.stringify({ visualProfile }))];
		},
	});
	sized();
	root.style.cssText += "; position: absolute; top: 0; left: 0";
	await vi.waitFor(() => expect(attaches().length).toBeGreaterThan(0));
	attachOk(T, "", size);
	await settle();
	return one(".terminal-pane") as HTMLElement;
}

/** The colours drawn over an element, every few pixels. */
function drawnOver(at: (x: number, y: number) => Rgb, el: Element): string[] {
	const box = el.getBoundingClientRect();
	const drawn: string[] = [];
	for (let y = Math.ceil(box.top) + 1; y < box.bottom - 1; y += 3)
		for (let x = Math.ceil(box.left) + 1; x < box.right - 1; x += 3) drawn.push(at(x, y).join());
	return drawn;
}

describe("TerminalPane's header under what covers its terminal", () => {
	it("is drawn as without the host's tint, which the terminal takes", async () => {
		const drawn: Array<{ header: string[]; ground: string }> = [];
		for (const tint of [
			{ enabled: false, color: "#000000", opacity: 15 },
			{ enabled: true, color: "#000000", opacity: 15 },
		]) {
			await openLook({ tint });
			const at = await pixels();
			const terminal = one(".terminal-container").getBoundingClientRect();
			drawn.push({
				header: drawnOver(at, one(".pane-header")),
				// Beside the text, where the terminal is drawn whatever its size.
				ground: at(terminal.left + 3, terminal.top + 10).join(),
			});
			closePane();
			root.remove();
		}
		expect(drawn[1]?.header).toEqual(drawn[0]?.header);
		// Black at 15 % over the theme's #282c34.
		expect(drawn.map(({ ground }) => ground)).toEqual(["40,44,52", "34,37,44"]);
	});

	it("is drawn as before when the connection is lost, which veils the terminal", async () => {
		await openLook();
		const [header, terminal] = [one(".pane-header"), one(".terminal-container")];
		const before = await pixels();
		const [headerBefore, terminalBefore] = [header, terminal].map((el) => drawnOver(before, el));
		expect(headerBefore?.length).toBeGreaterThan(100);
		useSessionStore().connected = false;
		await vi.waitFor(() => one(".reconnecting-overlay"));
		const after = await pixels();
		expect(drawnOver(after, header)).toEqual(headerBefore);
		expect(drawnOver(after, terminal)).not.toEqual(terminalBefore);
		// The veil itself, far from the words at its middle.
		const corner = terminal.getBoundingClientRect();
		const veiled = after(corner.left + 3, corner.top + 10);
		expect(veiled).not.toEqual(before(corner.left + 3, corner.top + 10));
	});

	it("stays clear of the search and of the unread lines, which open below it", async () => {
		await openLook();
		// The unread lines show when the terminal comes back to the front.
		useChannelsStore().selectChannel(S);
		await settle();
		useNotificationStore().addUnreadLines(T, 5);
		useChannelsStore().selectChannel(T);
		await settle();
		press({ ctrlKey: true, shiftKey: true, key: "F" }, "\u0006");
		await settle();
		const bottom = one(".pane-header").getBoundingClientRect().bottom;
		for (const bar of [".search-overlay", ".unread-lines-bar"]) {
			const box = one(bar).getBoundingClientRect();
			expect(box.height, bar).toBeGreaterThan(0);
			expect(box.top, bar).toBeGreaterThanOrEqual(bottom);
		}
	});
});

describe("TerminalPane's search at the top", () => {
	it("leaves the button that connects its host again to a click", async () => {
		await openLook();
		useHostsStore().rememberDisconnectedByUser(HOST, true);
		await vi.waitFor(() => one(".detached-banner"));
		press({ ctrlKey: true, shiftKey: true, key: "F" }, "\u0006");
		await settle();
		expect(one(".search-overlay").getBoundingClientRect().height).toBeGreaterThan(0);
		const connect = one(".detached-banner .app-button");
		expect(clickAtMiddleOf(connect)).toBe(connect);
		const regex = one('.search-overlay button[title="Use Regular Expression"]');
		expect(clickAtMiddleOf(regex).closest(".app-button")).toBe(regex);
	});
});

describe("TerminalPane's search at the bottom", () => {
	it.each(["bottom-right", "bottom-bar"] as const)(
		"shows what is wrong with an expression, at the %s",
		async (position) => {
			const before = Array.from({ length: 15 }, (_, i) => ({ query: `search ${i}`, regex: false }));
			localStorage.setItem("lasterm:search-history", JSON.stringify(before));
			onTestFinished(() => localStorage.removeItem("lasterm:search-history"));
			const config = useConfigStore();
			config.uiConfig = { ...config.uiConfig, search: { ...config.uiConfig.search, position } };
			await openLook();
			useConfigStore().uiConfig = config.uiConfig;
			press({ ctrlKey: true, shiftKey: true, key: "F" }, "\u0006");
			await settle();
			await userEvent.click(one('button[title="Use Regular Expression"]'));
			await userEvent.fill(one(".search-overlay__input"), "[");
			const error = await vi.waitFor(() => one(".search-overlay__regex-error"));
			const [said, pane] = [error, one(".terminal-pane")].map((el) => el.getBoundingClientRect());
			expect(said!.bottom).toBeLessThanOrEqual(pane!.bottom);
			const input = one(".search-overlay__input");
			expect(said!.bottom).toBeLessThanOrEqual(input.getBoundingClientRect().top);
			expect(clickAtMiddleOf(error)).toBe(error);

			// Its history, whole between the header and the field, however short the pane.
			root.style.height = "180px";
			await userEvent.fill(input, "");
			const list = await vi.waitFor(() => one(".search-overlay__history"));
			const place = list.getBoundingClientRect();
			expect(place.height).toBeGreaterThan(40);
			expect(place.bottom).toBeLessThanOrEqual(input.getBoundingClientRect().top);
			expect(place.top).toBeGreaterThanOrEqual(one(".pane-header").getBoundingClientRect().bottom);
		},
	);
});

describe("TerminalPane drawn at the size another client gives its terminal", () => {
	it.each<[string, string, Rgb]>([
		["the terminal's colour", "#282c34", [40, 44, 52]],
		["another colour", "#803030", [128, 48, 48]],
	])(
		"draws one layer under it, the ground beside it in %s, and a line between",
		async (_, sidebar, ground) => {
			const theme = BUNDLED_THEMES["one-half-dark"]!;
			useThemeStore().applyTheme({ ...theme, ui: { ...theme.ui, sidebar } });
			useThemeStore().applyOpacity({ terminal: 60, sidebar: 100, hostRail: 100, tabBar: 80 });
			mountPane(ref(T), "live");
			sized();
			root.style.cssText += "; position: absolute; top: 0; left: 0";
			await vi.waitFor(() => expect(attaches()).toHaveLength(1));
			attachOk(T, "", { cols: 20, rows: 5 });
			await settle();
			const xterm = one(".xterm") as HTMLElement;
			xterm.style.height = "90px";
			const container = one(".terminal-container");
			const [box, room] = [xterm.getBoundingClientRect(), container.getBoundingClientRect()];
			expect(box.right).toBeLessThan(room.right - 40);

			const drawn = await layersAt({
				terminal: [box.left + 100, box.top + 40],
				right: [box.right + 20, box.top + 40],
				below: [box.left + 100, box.bottom + 40],
				"line at its right": [box.right, box.top + 40],
				"line under it": [box.left + 100, box.bottom],
			});
			const card: Rgb = [40, 44, 52];
			expect(drawn.terminal?.alpha).toBeCloseTo(0.6, 1);
			expect(sameColour(drawn.terminal!.colour, card, 4)).toBe(true);
			for (const beside of [drawn.right!, drawn.below!]) {
				expect(beside.alpha).toBeCloseTo(0.8, 1);
				expect(sameColour(beside.colour, ground, 4), beside.colour.join()).toBe(true);
			}
			for (const side of ["line at its right", "line under it"]) {
				expect(sameColour(drawn[side]!.colour, themeColour("--nt-card-line")), side).toBe(true);
				expect(sameColour(drawn[side]!.colour, card, 4), side).toBe(false);
			}
		},
	);

	it("tints the terminal alone, not the ground beside it", async () => {
		await openLook(
			{ tint: { enabled: true, color: "#ffffff", opacity: 15 } },
			{ size: { cols: 20, rows: 5 } },
		);
		const xterm = one(".xterm") as HTMLElement;
		xterm.style.height = "90px";
		const box = xterm.getBoundingClientRect();
		const at = await pixels();
		// White at 15 % over the theme's #282c34.
		expect(sameColour(at(box.left + 3, box.top + 40), [72, 76, 82], 2)).toBe(true);
		const ground = themeColour("--nt-ground");
		expect(sameColour(at(box.right + 20, box.top + 40), ground, 4), "beside it").toBe(true);
		expect(sameColour(at(box.left + 100, box.bottom + 40), ground, 4), "below it").toBe(true);
	});

	it("scrolls when it is smaller than the terminal", async () => {
		await openLook(); // 100 columns of 9 px, in 400 px
		const container = one(".terminal-container");
		expect(container.scrollWidth).toBeGreaterThan(container.clientWidth);
		await userEvent.wheel(container, { delta: { x: 50, y: 0 } });
		await vi.waitFor(() => expect(container.scrollLeft).toBe(50));
		(one(".xterm") as HTMLElement).style.height = "900px";
		expect(container.scrollHeight).toBeGreaterThan(container.clientHeight);
		await userEvent.wheel(container, { delta: { x: 0, y: 40 } });
		await vi.waitFor(() => expect(container.scrollTop).toBe(40));
		// The text's inset, the columns and the scrollbar.
		expect(one(".xterm").getBoundingClientRect().width).toBe(6 + 900 + 12);
	});
});

describe("TerminalPane's active line and the environment's border", () => {
	const ENVIRONMENT: Rgb = [229, 192, 123];
	it.each([
		["strong", { left: 3, right: 3, bottom: 3, top: 0 }],
		["subtle", { left: 2, right: 0, bottom: 0, top: 0 }],
		["none", { left: 0, right: 0, bottom: 0, top: 0 }],
	] as const)(
		"draws the line inside a %s border, and on the sides it leaves free",
		async (style, widths) => {
			const activeAt = ref(0);
			const pane = await openLook({ border: { style, color: "#e5c07b" } }, { activeAt });
			const box = pane.getBoundingClientRect();
			const middle = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
			/** The point `depth` pixels inside a side, at its middle. */
			const inside = (side: keyof typeof widths, depth: number): [number, number] =>
				({
					left: [box.left + depth, middle.y],
					right: [box.right - 1 - depth, middle.y],
					top: [middle.x, box.top + depth],
					bottom: [middle.x, box.bottom - 1 - depth],
				})[side] as [number, number];

			const active = await pixels();
			activeAt.value = 1;
			await settle();
			const other = await pixels();
			const line = themeColour("--nt-card-active-line");
			for (const side of ["left", "right", "top", "bottom"] as const) {
				for (let depth = 0; depth < widths[side]; depth++) {
					expect(active(...inside(side, depth)), `${side} ${depth}`).toEqual(ENVIRONMENT);
					expect(other(...inside(side, depth)), `${side} ${depth}`).toEqual(ENVIRONMENT);
				}
				const at = inside(side, widths[side]);
				expect(sameColour(active(...at), line), `${side}: ${active(...at)}`).toBe(true);
				expect(sameColour(other(...at), line), `${side}, not active`).toBe(false);
			}
		},
	);

	it.each([
		["strong", 3],
		["subtle", 2],
	] as const)("shows on a terminal its host tints, inside a %s border", async (style, depth) => {
		const pane = await openLook(
			{
				border: { style, color: "#e5c07b" },
				tint: { enabled: true, color: "#ffffff", opacity: 15 },
			},
			{ activeAt: ref(0) },
		);
		const theme = BUNDLED_THEMES["one-half-dark"]!;
		useThemeStore().setGlobalTheme({
			...theme,
			colors: { ...theme.colors, background: "#757575" },
			ui: { ...theme.ui, sidebar: "#757575", accent: "#ffffff" },
		});
		await settle();
		const { left } = pane.getBoundingClientRect();
		const at = await pixels();
		for (const part of [".pane-header", ".terminal-container"]) {
			const y = one(part).getBoundingClientRect().top + 10;
			const [line, beside] = [at(left + depth, y), at(left + depth + 2, y)];
			// White at 15 % over the card, under the terminal alone.
			const ground: Rgb = part === ".pane-header" ? [117, 117, 117] : [138, 138, 138];
			expect(sameColour(beside, ground, 2), `${part}: ${beside}`).toBe(true);
			expect(contrastRatio(line, beside), `${part}: ${line} on ${beside}`).toBeGreaterThanOrEqual(
				3,
			);
		}
	});
});

describe("TerminalPane's header", () => {
	const LONG = "~/Projects/a-rather-long-folder-name/with-another-inside — vim";

	/** A pane whose header is as full as it gets: recorded, with an upload to decide on. */
	async function openFull(title: string): Promise<HTMLElement> {
		await openLook();
		useChannelsStore().channels = [
			{
				id: T,
				sessionId: "s",
				cols: 100,
				rows: 30,
				status: "live",
				displayTitle: title,
				createdAt: "2026-12-24T00:00:00.000Z",
				updatedAt: "2026-12-24T00:00:00.000Z",
			},
		];
		const recordings = useRecordingsStore();
		vi.spyOn(recordings, "refresh").mockResolvedValue();
		recordings.onState({
			type: "RECORDING_STATE",
			channelId: T,
			recordingId: "01K80REC000000000000000000",
			title: "build",
		});
		const totals = { files: 1, bytes: 100, acked: 50, states: { conflict: 1 } };
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						transfer_id: "01ARZ3NDEKTSV4RRFFQ69G5FT1",
						channel_id: T,
						host_id: HOST,
						dir: "/srv",
						state: "running",
						totals,
						items: [
							{ item_id: 0, rel_path: "a", kind: "file", size: 100, state: "conflict", acked: 50 },
						],
					}),
				),
		);
		useTransfersStore().registerHandlers(useSessionStore().wsClient!);
		hear({
			type: "TRANSFER_PROGRESS",
			transferId: "01ARZ3NDEKTSV4RRFFQ69G5FT1",
			channelId: T,
			items: [],
			folders: [],
			totals,
		});
		await vi.waitFor(() => one(".transfer-chip"));
		return one(".pane-header") as HTMLElement;
	}

	/** Give the pane a width, and let the header fit to it. */
	async function widen(header: HTMLElement, width: number): Promise<void> {
		root.style.width = `${width + 2}px`; // the card's line on both sides
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(header.getBoundingClientRect().width).toBe(width);
	}

	const shown = (el: Element | null) =>
		(el?.getClientRects().length ?? 0) > 0 && el!.checkVisibility({ visibilityProperty: true });
	const chipIsCut = () => one(".transfer-chip__text").getBoundingClientRect().width < 20;

	it("writes a title as it is", async () => {
		await openFull("~/app");
		const title = one(".pane-title") as HTMLElement;
		expect(getComputedStyle(title).textTransform).toBe("none");
		expect(title.innerText).toBe("~/app");
	});

	const WRITERS = [
		["a reader", "another-client", false],
		["a writer reconnecting", null, true],
	] as const;
	it.each(DISPLAY_LANGUAGES.flatMap(({ locale }) => WRITERS.map((w) => [locale, ...w] as const)))(
		"gives up its state's word, then the actions' words, then the chip's, in %s for %s",
		async (language, _who, holder, reserved) => {
			vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
			const header = await openFull(LONG);
			await useDisplayLanguageStore().choose(language);
			expect(useDisplayLanguageStore().locale).toBe(language);
			useWriteLockStore().handleWriteLock(T, holder, reserved);
			await settle();

			// 500 px in Segoe UI, Windows' own font; a system whose font is wider needs as much more.
			const letters = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
			letters.font = getComputedStyle(one(".wl-action-text")).font;
			const wider = letters.measureText("abcdefghijklmnopqrstuvwxyz").width / 146.7;
			const wordsFit = Math.ceil((500 * Math.max(1, wider)) / 10) * 10;

			const actions = [...header.querySelectorAll<HTMLElement>(".wl-action-btn")];
			expect(actions).toHaveLength(2);
			const chip = one(".transfer-chip");
			await widen(header, 1000);
			const words = actions.map((action) => action.innerText.trim());
			const [chipWords, chipName] = [one(".transfer-chip__text").textContent, chip.ariaLabel];
			expect(Math.min(...words.map((word) => word.length))).toBeGreaterThan(1);

			const steps: string[] = [];
			for (let width = 1000; width >= 200; width -= 10) {
				await widen(header, width);
				const dropped = [
					!shown(header.querySelector(".wl-label")) && "word",
					![...header.querySelectorAll(".wl-action-text")].some(shown) && "labels",
					chipIsCut() && "chip",
				].filter((step) => step !== false);
				const labels = [...header.querySelectorAll(".wl-action-text")].map(shown);
				expect(labels[0], `both actions' words, ${width} px`).toBe(labels[1]);
				if (steps.at(-1) !== dropped.join()) steps.push(dropped.join());
				if (width >= wordsFit)
					expect([...header.querySelectorAll(".wl-action-text")].map(shown), `${width} px`).toEqual(
						[true, true],
					);
				// Narrower still, only the order in which the parts give way is looked at.
				if (width < 300) continue;

				// Whatever the width: nothing cut but the title, everything there, and the same height.
				expect(shown(header.querySelector(".pane-rec")), `${width} px`).toBe(true);
				expect(shown(header.querySelector(".files-button")), `${width} px`).toBe(true);
				expect(header.scrollWidth, `${width} px`).toBeLessThanOrEqual(header.clientWidth);
				expect(header.getBoundingClientRect().height).toBe(28);
			}
			expect(steps).toEqual(["", "word", "word,labels", "word,labels,chip"]);
			await widen(header, 300);

			// At 300 px, both actions are there and say what they do.
			expect(actions.map((action) => action.ariaLabel)).toEqual(words);
			const around = header.getBoundingClientRect();
			for (const action of actions) {
				const box = action.getBoundingClientRect();
				expect([box.width, box.height]).toEqual([24, 24]);
				expect(shown(action.querySelector("svg.app-icon path")), "its drawing").toBe(true);
				expect(box.right).toBeLessThanOrEqual(around.right);
				expect(box.top).toBeGreaterThanOrEqual(around.top);
				expect(box.bottom).toBeLessThanOrEqual(around.bottom);
			}
			expect(chipWords?.trim().startsWith("⚠")).toBe(true);
			expect(one(".transfer-chip__text").textContent).toBe(chipWords);
			expect(one(".transfer-chip__text").getBoundingClientRect().width).toBeGreaterThan(8);
			// Its name is the whole sentence the wide header gives, on the pointer too.
			expect([chip.ariaLabel, (chip as HTMLElement).title]).toEqual([chipName, chipName]);
			expect(chipName?.length).toBeGreaterThan(chipWords?.length ?? 0);
		},
	);

	it("shows Release on the active pane, else under the pointer or with the keyboard in it, and never moves for it", async () => {
		const activeAt = ref(1);
		const pane = await openLook({}, { beside: ref(S), activeAt });
		const other = root.querySelectorAll(".terminal-pane")[1]!;
		useWriteLockStore().handleWriteLock(T, CLIENT);
		await settle();
		const release = one(".wl-release");
		const seen = () => getComputedStyle(release).opacity === "1";
		const places = () => {
			const header = one(".pane-header").getBoundingClientRect();
			const drawn = [...one(".pane-header").querySelectorAll("*")].filter(shown);
			return drawn.map((el) => {
				const box = el.getBoundingClientRect();
				return [box.left - header.left, box.top - header.top, box.width, box.height].map(
					Math.round,
				);
			});
		};
		const before = places();
		await userEvent.hover(other);
		expect(seen(), "elsewhere").toBe(false);

		await userEvent.hover(pane.querySelector(".terminal-area")!);
		expect(seen(), "under the pointer").toBe(true);
		expect(places()).toEqual(before);
		await userEvent.hover(other);
		expect(seen(), "the pointer gone").toBe(false);

		(document.activeElement as HTMLElement | null)?.blur();
		const files = one(".files-button") as HTMLElement;
		for (let i = 0; i < 5 && document.activeElement !== files; i++) await userEvent.tab();
		expect(document.activeElement, "the files button").toBe(files);
		expect(seen(), "the keyboard in the header").toBe(true);
		await userEvent.tab();
		expect(document.activeElement).toBe(release);
		expect(seen(), "the keyboard on it").toBe(true);
		expect(places()).toEqual(before);
		(document.activeElement as HTMLElement).blur();
		expect(seen(), "the keyboard gone").toBe(false);

		activeAt.value = 0;
		await settle();
		expect(seen(), "active").toBe(true);
		expect(places()).toEqual(before);
	});
});

describe("the terminal's menu (#1378)", () => {
	const menu = () => document.querySelector<HTMLElement>(".context-menu");
	const input = () => root.querySelector<HTMLElement>("textarea") as HTMLElement;

	/** A terminal of the Windows desktop, whose menu has every entry. */
	async function openPane(): Promise<void> {
		vi.mocked(isWindowsDesktop).mockReturnValue(true);
		onTestFinished(() => void vi.mocked(isWindowsDesktop).mockReset());
		mountPane(ref(T), "live", {
			setUp: () => useHostsStore().updateSessionStatus(HOST, "active"),
		});
		sized();
		await vi.waitFor(() => expect(attaches()).toHaveLength(1));
		attachOk(T, "LIVE");
		await settle();
	}
	async function openMenuAt(x: number, y: number): Promise<void> {
		root
			.querySelector(".terminal-pane")
			?.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
			);
		await settle();
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
	}

	it("opens where it was asked, whatever the pane's own place", async () => {
		await openPane();
		root.style.cssText += "position:fixed;left:150px;top:90px";
		await openMenuAt(200, 130);
		const box = (menu() as HTMLElement).getBoundingClientRect();
		expect([box.left, box.top]).toEqual([200, 130]);
	});

	it("stays open when the pointer leaves it, and closes when another menu opens", async () => {
		await openPane();
		await openMenuAt(40, 40);
		await userEvent.hover(menu()?.querySelector(".app-menu-item--danger") as Element);
		await userEvent.unhover(menu() as Element);
		await settle();
		expect(menu()?.contains(document.activeElement)).toBe(true);
		mountOther();
		await settle();
		expect(menu()).toBeNull();
		expect(document.activeElement?.textContent?.trim()).toBe("Other");
	});

	it.each(["Escape", "Tab"])(
		"gives the keyboard to its terminal on %s, whatever had it before",
		async (key) => {
			await openPane();
			const elsewhere = document.createElement("button");
			root.append(elsewhere);
			elsewhere.focus();
			await openMenuAt(40, 40);
			expect(document.activeElement).toBe(
				menu()?.querySelector('[role="menuitem"]:not(:disabled)'),
			);
			await userEvent.keyboard(`{${key}}`);
			await settle();
			expect(menu()).toBeNull();
			expect(document.activeElement).toBe(input());
		},
	);

	it("leaves the keyboard on what is pressed outside it", async () => {
		await openPane();
		const elsewhere = document.createElement("button");
		elsewhere.textContent = "elsewhere";
		elsewhere.style.cssText = "position:fixed;right:10px;bottom:10px";
		root.append(elsewhere);
		await openMenuAt(40, 40);
		await userEvent.click(elsewhere);
		await settle();
		expect(menu()).toBeNull();
		expect(document.activeElement).toBe(elsewhere);
	});

	it.each([
		[800, 600],
		[480, 700],
		[360, 640],
	])("ends inside a window of %i by %i from each corner", async (width, height) => {
		await page.viewport(width, height);
		await openPane();
		for (const [x, y] of [
			[0, 0],
			[width - 1, 0],
			[0, height - 1],
			[width - 1, height - 1],
		] as const) {
			await openMenuAt(x, y);
			const box = (menu() as HTMLElement).getBoundingClientRect();
			expect(box.width).toBeGreaterThan(0);
			expect(box.left).toBeGreaterThanOrEqual(0);
			expect(box.top).toBeGreaterThanOrEqual(0);
			expect(box.right).toBeLessThanOrEqual(width);
			expect(box.bottom).toBeLessThanOrEqual(height);
			await userEvent.keyboard("{Escape}");
			await settle();
		}
	});

	it.each(Object.keys(EVERY_THEME))("reads in %s, in each state", async (name) => {
		await page.viewport(800, 600);
		await openPane();
		useThemeStore().applyTheme(EVERY_THEME[name] as (typeof EVERY_THEME)[string]);
		await openMenuAt(100, 60);
		const entries = [...document.querySelectorAll<HTMLElement>(".context-menu .app-menu-item")];
		expect(entries.length).toBeGreaterThan(5);
		// No connection here: "Paste" is among them, and cannot be used.
		expect(
			entries.filter((el) => el.matches(":disabled")).map((el) => el.textContent?.trim()),
		).toEqual(["Copy", "Paste"]);
		for (const entry of entries) {
			const least = entry.matches(":disabled") ? 3 : TEXT_CONTRAST_AA;
			entry.focus();
			const written = textsIn(entry);
			expect(written.length).toBeGreaterThan(0);
			await inEachState(entry, (state) => {
				expect(textsIn(entry), state).toEqual(written);
				for (const text of written)
					expect(textContrast(text), `${text.textContent?.trim()} ${state}`).toBeGreaterThanOrEqual(
						least,
					);
			});
		}
	});
});
