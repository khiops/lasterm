/**
 * The transfers in every theme (#1378), as a browser draws them in the panel: each text at 4.5:1 on
 * what it is on, whatever the pointer does to its control, a disabled one at 3:1; each bar at 3:1,
 * in the colour of how its transfer went. Three themes of a user's own are among them, whose raw
 * colours do not read.
 */
import type { LastermTheme } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, userEvent } from "vitest/browser";

const mocks = vi.hoisted(() => ({ listHostFiles: vi.fn(), hubFetch: vi.fn() }));

vi.mock("../../utils/host-files.js", () => ({
	listHostFiles: mocks.listHostFiles,
	createHostFolder: vi.fn(),
	readHostTree: vi.fn(),
	HUB_UNREACHABLE: "HUB_UNREACHABLE",
}));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import "../../styles/base.css";
import { useChannelsStore } from "../../stores/channels.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { contrastRatio } from "../../stores/theme.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { listedDownload, ShellDownloads } from "../../utils/desktop-downloads.fixture.js";
import type { ListedDownload } from "../../utils/desktop-downloads.js";
import type { UploadItemView, UploadView } from "../../utils/transfers-view.js";
import {
	coloursIn,
	drawnGround,
	EVERY_THEME,
	inEachState,
	sameColour,
	textContrast,
	textsIn,
	themeColour,
	withoutTransitions,
} from "../calm-look.fixture.js";
import {
	answerCascade,
	frames,
	mountPanel,
	NAS,
	ON_NAS,
	openPanelStores,
	settle,
	unmountPanel,
} from "./files-panel.fixture.js";

const PI = "01ARZ3NDEKTSV4RRFFQ69G5FP1";
const THEMES = Object.entries(EVERY_THEME);

let shell: ShellDownloads;
let stopFollowing: () => void;
let still: HTMLStyleElement;

beforeEach(async () => {
	openPanelStores();
	const hosts = useHostsStore();
	const nas = hosts.hosts[0];
	if (nas === undefined) throw new Error("no host");
	hosts.hosts = [nas, { ...nas, id: PI, label: "raspberrypi" }];
	mocks.listHostFiles.mockResolvedValue({ ok: false, code: "HOST_NOT_CONNECTED", message: "x" });
	mocks.hubFetch.mockImplementation(answerCascade);
	useFilesPanelStore().setTransfersShare(0.7);
	still = withoutTransitions();
	shell = new ShellDownloads();
	stopFollowing = useDownloadsStore().follow(shell);
	await settle();
});

afterEach(() => {
	stopFollowing();
	still.remove();
	unmountPanel();
});

const item = (
	itemId: number,
	relPath: string,
	state: UploadItemView["state"],
	over: Partial<UploadItemView> = {},
): UploadItemView => ({ itemId, relPath, kind: "file", size: 10, state, acked: 4, ...over });

function upload(id: string, items: UploadItemView[], over: Partial<UploadView> = {}): UploadView {
	const states: Record<string, number> = {};
	for (const { kind, state } of items)
		if (kind === "file") states[state] = (states[state] ?? 0) + 1;
	const files = Object.values(states).reduce((sum, n) => sum + n, 0);
	return {
		id,
		hostId: NAS,
		channelId: ON_NAS,
		dir: "/srv",
		label: id,
		items,
		sender: true,
		notResumable: false,
		seq: 1,
		folderConflicts: [],
		rate: 0,
		totals: { files, bytes: 100, acked: 40, states },
		updatedAt: "2026-11-05T09:00:00.000Z",
		fromThisDevice: true,
		...over,
	};
}

const ON_NAS_TOO = { hostId: NAS, hostName: "nas", terminal: ON_NAS };
const download = (
	id: string,
	states: Parameters<typeof listedDownload>[1],
	over: Partial<ListedDownload> = {},
) => listedDownload(id, states, { ...ON_NAS_TOO, ...over });

/** Transfers in every state they have, the interrupted ones included. */
async function fill(): Promise<void> {
	const transfers = useTransfersStore();
	transfers.quitPending = "quit";
	const changed = (itemId: number, answer: "skip" | null) => ({
		itemId,
		relPath: `${itemId}.jpg`,
		was: { size: 10, lastModified: 0 },
		now: { size: 11, lastModified: 0 },
		answer,
	});
	(transfers.uploads as UploadView[]).push(
		upload(
			"photos/",
			[
				item(0, "photos", "placed", { kind: "dir", size: 0 }),
				item(1, "photos/a.jpg", "conflict"),
				item(2, "photos/b.jpg", "conflict"),
				item(3, "notes.md", "conflict"),
			],
			{ folderConflicts: [{ itemId: 0, conflicting: 2, total: 5 }], notResumable: true },
		),
		upload("tree/", [
			item(0, "sub", "placed", { kind: "dir", size: 0 }),
			item(1, "sub/a", "failed", { reason: "no space left" }),
			item(2, "b", "sending"),
			item(3, "c", "placed"),
		]),
		upload("placed", [item(0, "placed", "placed")], { state: "done" }),
		upload("elsewhere", [item(0, "elsewhere", "failed")], { hostId: PI, channelId: "GONE" }),
		upload("reading/", [item(0, "a", "interrupted")], { state: "interrupted", kept: "reading" }),
		upload("refused/", [item(0, "a", "interrupted")], {
			state: "interrupted",
			kept: "kept",
			resume: { phase: "redrop", why: "denied" },
		}),
		upload("changed/", [item(0, "a", "interrupted")], {
			state: "interrupted",
			kept: "kept",
			resume: {
				phase: "changed",
				files: [changed(1, null), changed(2, null), changed(3, "skip")],
				gone: 0,
				unreadable: 0,
			},
		}),
	);
	shell.say([
		download("running", ["under_way", "waiting"]),
		download("paused", ["saved", "waiting"], { status: "paused" }),
		download("failed", ["failed", "cancelled", "saved"], { status: "ended", holdsPartial: true }),
		download("lost", ["failed"], { status: "ended" }),
		download("saved", ["saved"], { status: "ended", written: 100 }),
		download("cancelled", ["saved", "cancelled"], { status: "ended", written: 100 }),
		download("stopped", ["saved", "waiting"], { status: "interrupted", interruption: "closed" }),
	]);
	await settle();
}

const part = (root: HTMLElement) => root.querySelector(".transfers") as HTMLElement;
const press = async (el: Element | null | undefined) => {
	if (!(el instanceof HTMLElement)) throw new Error("nothing to press");
	el.click();
	await settle();
};

async function mountFilled(
	theme: LastermTheme,
	options: Parameters<typeof mountPanel>[1] = {},
): Promise<HTMLElement> {
	const root = await mountPanel(theme, options);
	await fill();
	const row = [...root.querySelectorAll("[data-upload-row]")].find((one) =>
		one.textContent?.includes("tree/"),
	);
	await press(row?.querySelector(".transfer-row__expand"));
	await press(row?.querySelector(".node__expand"));
	await press(root.querySelector(".transfer-conflicts [aria-expanded=false]"));
	await frames();
	return root;
}

/** The control a text is of, itself or the one around it. */
const control = (el: Element) => el.closest("button, label");
const least = (el: Element) => (control(el)?.matches(":disabled") ? 3 : 4.5);

function expectReads(el: Element, when: string): void {
	const ratio = textContrast(el);
	expect(ratio, `${el.className} "${el.textContent?.trim()}", ${when}`).toBeGreaterThanOrEqual(
		least(el),
	);
	for (let at: Element | null = el; at !== null; at = at.parentElement)
		expect(getComputedStyle(at).opacity, `${at.className}, ${when}`).toBe("1");
}

const FORMS = [
	["docked", { form: "docked" }],
	["floating", { form: "overlay" }],
	["filling the area", { form: "sheet", width: 700, maximized: true }],
] as const;

describe("the transfers' texts read (#1378)", () => {
	it.each(THEMES.flatMap(([name, theme]) => FORMS.map((form) => [name, ...form, theme] as const)))(
		"in %s, %s",
		async (_name, _form, options, theme) => {
			const root = await mountFilled(theme, options);
			const texts = textsIn(part(root));
			const written = texts.map((el) => el.textContent).join("\n");
			// What each state adds is on screen, and read.
			for (const word of [
				"Interrupted transfers",
				"Discard all",
				"Skip all",
				"already exists in",
				"Everywhere",
				"no space left",
				"will quit when",
				"Clear finished",
			])
				expect(written).toContain(word);
			expect(texts).toContain(root.querySelector("[data-download-until]"));
			expect(texts.some((el) => control(el)?.matches(":disabled"))).toBe(true);
			for (const el of texts) expectReads(el, "at rest");
			// The interrupted ones, folded into a line.
			useTransfersStore().notNow();
			await settle();
			const folded = textsIn(root.querySelector(".interrupted__folded") as Element);
			expect(folded.map((el) => el.textContent?.trim())).toEqual([
				expect.stringContaining("interrupted"),
				"Resume",
			]);
			for (const el of folded) expectReads(el, "folded");
		},
	);

	it.each(THEMES.flatMap(([name, theme]) => FORMS.map((form) => [name, ...form, theme] as const)))(
		"in %s, %s, hovered, pressed and with the keyboard",
		async (_name, _form, options, theme) => {
			const root = await mountFilled(theme, options);
			/** One of each look: a kind of button, on a surface, in a place that colours it. */
			const looks = new Map<string, HTMLElement>();
			for (const el of part(root).querySelectorAll<HTMLElement>("button, label")) {
				if (el.matches(":disabled")) continue;
				const chosen = el.querySelector("input:checked") !== null;
				const surface = el.closest(".surface-float, .surface-card")?.className;
				const key = `${el.className}|${el.parentElement?.className}|${surface}|${chosen}`;
				if (!looks.has(key)) looks.set(key, el);
			}
			expect(looks.size).toBeGreaterThan(15);
			for (const el of looks.values()) {
				const written = textsIn(el);
				await inEachState(el, (state) => {
					expect(textsIn(el), `${el.className}, ${state}`).toEqual(written);
					for (const text of written) expectReads(text, state);
				});
				const focusable = el.querySelector("input") ?? el;
				await userEvent.keyboard("{Shift}");
				focusable.focus();
				expect(focusable.matches(":focus-visible")).toBe(true);
				expect(textsIn(el), `${el.className}, focused`).toEqual(written);
				for (const text of written) expectReads(text, "focused");
				// Its hint, if it has one, would cover the next control.
				focusable.blur();
				await settle();
			}
		},
	);

	it.each(THEMES)(
		"in %s, the hints of Pause and Discard, with a hover or not",
		async (_n, theme) => {
			const root = await mountFilled(theme);
			const buttons = ["[data-download-main]", "[data-download-discard]"].map(
				(one) => root.querySelector(one) as HTMLElement,
			);
			const hintOf = (button: HTMLElement) => {
				const hint = document.getElementById(button.getAttribute("aria-describedby") ?? "");
				return hint?.querySelector(".button-hint__text") as Element;
			};
			for (const button of buttons) {
				await userEvent.hover(button);
				expect(hintOf(button).checkVisibility()).toBe(true);
				expectReads(hintOf(button), "hovered");
				await userEvent.unhover(button);
				expect(hintOf(button).checkVisibility()).toBe(false);
				button.focus();
				await settle();
				expect(hintOf(button).checkVisibility()).toBe(true);
				expectReads(hintOf(button), "focused");
				button.blur();
				await settle();
			}
			// A touch screen, the emulation of which leaves nothing to hover with.
			await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
			try {
				await frames();
				for (const button of buttons) {
					expect(hintOf(button).checkVisibility()).toBe(true);
					expectReads(hintOf(button), "under its button");
				}
			} finally {
				await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
			}
		},
	);
});

describe("the transfers' bars (#1378)", () => {
	const bar = (root: HTMLElement, name: string) => {
		const row = [...root.querySelectorAll("[data-upload-row], [data-download-row]")].find(
			(one) => one.querySelector(".transfer-row__name")?.textContent === name,
		);
		return row?.querySelector(".transfer-row__fill") as HTMLElement;
	};
	const fillOf = (el: Element) => {
		const [r, g, b, alpha] = coloursIn(getComputedStyle(el).backgroundColor)[0] ?? [0, 0, 0, 0];
		expect(alpha).toBe(1);
		return [r, g, b] as [number, number, number];
	};

	/** Drawn on `done` of its track, at 3:1 on what is around it. */
	const expectSeen = (root: HTMLElement, fill: HTMLElement, done: number, name: string) => {
		const drawn = fillOf(fill);
		const track = fill.parentElement as HTMLElement;
		const whole = track.getBoundingClientRect().width;
		expect(fill.checkVisibility({ visibilityProperty: true }), name).toBe(true);
		expect(whole, name).toBeGreaterThan(40);
		expect(fill.getBoundingClientRect().height, name).toBeGreaterThan(0);
		expect(getComputedStyle(fill).opacity, name).toBe("1");
		expect(fill.getBoundingClientRect().width / whole, name).toBeCloseTo(done, 1);
		expect(contrastRatio(drawn, drawnGround(track)), `${name}, empty`).toBeGreaterThanOrEqual(3);
		const panel = drawnGround(part(root));
		expect(contrastRatio(drawn, panel), `${name}, the panel`).toBeGreaterThanOrEqual(3);
		return drawn;
	};

	it.each(THEMES)("in %s, show at 3:1, in the colour of how it went", async (_name, theme) => {
		const root = await mountFilled(theme);
		for (const [name, colour] of [
			["running/", "--s-mark"],
			["cancelled/", "--s-mark"],
			["saved/", "--s-success"],
			["placed", "--s-success"],
			["failed/", "--s-warning"],
			["lost/", "--s-warning"],
			["photos/", "--s-warning"],
		] as const) {
			const drawn = expectSeen(
				root,
				bar(root, name),
				["saved/", "cancelled/"].includes(name) ? 1 : 0.4,
				name,
			);
			expect(sameColour(drawn, themeColour(colour, part(root))), `${name} in ${colour}`).toBe(true);
		}
		expectSeen(root, root.querySelector(".node__fill") as HTMLElement, 0.4, "a file");
	});
});

describe("the transfers in the panel's width (#1378)", () => {
	it.each([300, 420])("keep every button inside a panel of %i px", async (width) => {
		const theme = EVERY_THEME["lasterm-dark"] as LastermTheme;
		const root = await mountFilled(theme, { width });
		const box = (root.querySelector(".files-panel") as HTMLElement).getBoundingClientRect();
		const buttons = [...part(root).querySelectorAll("button, label")];
		expect(buttons.length).toBeGreaterThan(30);
		for (const el of buttons) {
			const at = el.getBoundingClientRect();
			expect(at.right, el.textContent?.trim()).toBeLessThanOrEqual(box.right);
			expect(at.left, el.textContent?.trim()).toBeGreaterThanOrEqual(box.left);
		}
		const list = root.querySelector(".transfers__body") as HTMLElement;
		expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
	});
});

describe("a group's heading, the host beside a long terminal title (#1482)", () => {
	const TITLE = "Administrator: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

	async function heading(width: number, host: string) {
		const hosts = useHostsStore();
		hosts.hosts = hosts.hosts.map((one) => (one.id === NAS ? { ...one, label: host } : one));
		const root = await mountPanel(EVERY_THEME["lasterm-dark"] as LastermTheme, { width });
		useChannelsStore().channelIndex.set(ON_NAS, { displayTitle: TITLE } as never);
		(useTransfersStore().uploads as UploadView[]).push(
			upload("notes.md", [item(0, "notes.md", "placed")]),
		);
		await frames();
		const line = root.querySelector(".transfers__host") as HTMLElement;
		const part = (name: string) => line.querySelector(`.transfers__${name}`) as HTMLElement;
		const cut = (el: HTMLElement) => el.scrollWidth > el.clientWidth;
		return { line, cut, host: part("host-name"), title: part("host-terminal"), mark: part("this") };
	}

	it.each([300, 380])("keeps the host's name whole at %i px, and cuts the title", async (width) => {
		const { line, cut, host, title, mark } = await heading(width, "local");
		expect(title.textContent?.trim()).toBe(TITLE);
		expect([cut(host), cut(title)]).toEqual([false, true]);
		expect(host.getBoundingClientRect().width).toBeGreaterThan(20);
		expect(mark.getBoundingClientRect().right).toBeLessThanOrEqual(
			line.getBoundingClientRect().right,
		);
	});

	it("cuts a host's name longer than the heading, and keeps the rest inside", async () => {
		const { line, cut, host, mark } = await heading(300, "build-machine.".repeat(8));
		expect(cut(host)).toBe(true);
		expect(host.getBoundingClientRect().width).toBeGreaterThan(100);
		expect(mark.getBoundingClientRect().right).toBeLessThanOrEqual(
			line.getBoundingClientRect().right,
		);
	});
});

describe("the filter from the keyboard (#1378)", () => {
	it("is one stop of Tab, and the arrows change it, the list following", async () => {
		const root = await mountPanel(EVERY_THEME["lasterm-dark"] as LastermTheme);
		await fill();
		const group = root.querySelector(".app-segments") as HTMLElement;
		const [all, own] = [...group.querySelectorAll("input")];
		const hosts = () => root.querySelectorAll(".transfers__host").length;
		expect(hosts()).toBe(2);
		(root.querySelector(".transfers__toggle") as HTMLElement).focus();
		for (let i = 0; i < 40 && !group.contains(document.activeElement); i++)
			await userEvent.keyboard("{Tab}");
		expect(document.activeElement).toBe(all);
		await userEvent.keyboard("{ArrowRight}");
		await settle();
		expect(document.activeElement).toBe(own);
		expect(useTransfersStore().filter).toBe("terminal");
		expect(hosts()).toBe(1);
		await userEvent.keyboard("{ArrowLeft}");
		await settle();
		expect([document.activeElement, useTransfersStore().filter, hosts()]).toEqual([all, "all", 2]);
		await userEvent.keyboard("{ArrowRight}");
		await settle();
		await userEvent.keyboard("{Tab}");
		expect(group.contains(document.activeElement)).toBe(false);
		await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
		expect(document.activeElement).toBe(own);
		await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
		expect(group.contains(document.activeElement)).toBe(false);
	});
});
