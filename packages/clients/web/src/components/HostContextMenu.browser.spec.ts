/**
 * The menus of a host, a tab, a terminal, a terminal group and the profiles list in a real layout
 * (#1190, #1378): the host's submenu from the keyboard, where each one is drawn, and whether its
 * texts read in every theme.
 */
import type { Channel, ChannelGroup, Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, createApp, h, nextTick, reactive, type VNode } from "vue";
import "../styles/base.css";
import { useHostsStore } from "../stores/hosts.js";
import { type HostVisibleProfile, useProfilesStore } from "../stores/profiles.js";
import { TEXT_CONTRAST_AA, useThemeStore } from "../stores/theme.js";
import ChannelGroupHeader from "./ChannelGroupHeader.vue";
import ChannelItem from "./ChannelItem.vue";
import {
	drawnGround,
	EVERY_THEME,
	inEachState,
	textContrast,
	textsIn,
	withoutTransitions,
} from "./calm-look.fixture.js";
import HostContextMenu from "./HostContextMenu.vue";
import ProfileDropdown from "./ProfileDropdown.vue";
import TabContextMenu from "./TabContextMenu.vue";

const STAMP = "2026-09-29T00:00:00.000Z";
const host = (id: string, more: Partial<Host> = {}): Host => ({
	id,
	type: "ssh",
	label: id,
	iconType: "auto",
	trustRemoteHints: "ask",
	sortOrder: 0,
	os: "linux",
	arch: null,
	createdAt: STAMP,
	updatedAt: STAMP,
	...more,
});
const CHANNEL: Channel = {
	id: "c1",
	sessionId: "s1",
	groupId: "ops",
	cols: 80,
	rows: 24,
	status: "live",
	displayTitle: "build",
	createdAt: STAMP,
	updatedAt: STAMP,
};
const GROUP: ChannelGroup = {
	id: "web",
	hostId: "h1",
	name: "web",
	sortOrder: 0,
	collapsed: false,
	createdAt: STAMP,
};

const apps: App[] = [];
let pinia: ReturnType<typeof createPinia>;
let still: HTMLStyleElement;

beforeEach(() => {
	pinia = createPinia();
	setActivePinia(pinia);
	still = withoutTransitions();
});

afterEach(async () => {
	still.remove();
	for (const app of apps.splice(0)) app.unmount();
	document.body.innerHTML = "";
	document.documentElement.removeAttribute("style");
	vi.restoreAllMocks();
	await userEvent.unhover(document.body);
});

function mount(render: () => VNode): void {
	const root = document.createElement("div");
	document.body.appendChild(root);
	const app = createApp({ render });
	app.use(pinia);
	app.mount(root);
	apps.push(app);
}

async function drawn(): Promise<void> {
	await nextTick();
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

const menu = () => document.querySelector<HTMLElement>("[data-app-menu]");
const submenu = () => document.querySelector<HTMLElement>('[role="menu"] [role="menu"]');
const focused = () => document.activeElement?.textContent?.trim();

function insideWindow(el: Element | null): void {
	const box = (el as Element).getBoundingClientRect();
	expect(box.width).toBeGreaterThan(0);
	expect(box.left).toBeGreaterThanOrEqual(0);
	expect(box.top).toBeGreaterThanOrEqual(0);
	expect(box.right).toBeLessThanOrEqual(window.innerWidth);
	expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
}

/** `count` groups with names wider than a menu, the host `pi` being in the second one. */
function groups(count: number): void {
	const store = useHostsStore();
	store.hostGroups = Array.from({ length: count }, (_, i) => ({
		id: `g${i}`,
		name: `Group ${i} with a rather long name, longer than its menu is wide`,
		sortOrder: i,
		createdAt: STAMP,
		updatedAt: STAMP,
	}));
	store.hosts = [host("pi", { hostGroupId: "g1" }), host("nas")];
}

/** The host's menu, whose owner closes it when told, as App.vue does. */
function openHost(x = 20, y = 20) {
	const state = reactive({ hostId: "pi" as string | null, x, y });
	const told: string[] = [];
	mount(() =>
		h(HostContextMenu, {
			visible: state.hostId !== null,
			hostId: state.hostId ?? "",
			x: state.x,
			y: state.y,
			onClose: () => {
				told.push("close");
				state.hostId = null;
			},
		}),
	);
	return { state, told };
}

/** On "Move to group", then in it. */
async function enterGroups(): Promise<void> {
	await userEvent.keyboard("{End}{ArrowUp}{ArrowRight}");
	await drawn();
}

describe("the host menu's groups (#1378)", () => {
	it("open with Right on the first one, Left and Escape coming back out of them", async () => {
		groups(3);
		openHost();
		await drawn();
		for (const key of ["{ArrowLeft}", "{Escape}"]) {
			await enterGroups();
			expect(focused()).toBe("Ungrouped");
			await userEvent.keyboard(key);
			await drawn();
			expect(submenu()).toBeNull();
			expect(focused()).toBe("Move to Group");
			expect(menu()).not.toBeNull();
		}
	});

	it("tick the host's present one alone, and announce it as checked", async () => {
		groups(3);
		openHost();
		await drawn();
		await enterGroups();
		const choices = [...(submenu()?.querySelectorAll('[role="menuitemradio"]') ?? [])];
		expect(choices.map((el) => el.getAttribute("aria-checked"))).toEqual([
			"false",
			"false",
			"true",
			"false",
		]);
		expect(choices.map((el) => el.querySelector("svg")?.checkVisibility() === true)).toEqual([
			false,
			false,
			true,
			false,
		]);
	});

	it("stay open when the pointer leaves them, the keyboard being in them", async () => {
		groups(3);
		openHost();
		await drawn();
		await userEvent.hover(document.querySelector('[aria-haspopup="menu"]') as Element);
		await drawn();
		await enterGroups();
		await userEvent.unhover(submenu() as Element);
		await drawn();
		expect(focused()).toBe("Ungrouped");
	});
});

it.each([
	["Duplicate", "duplicateHost", ["pi"]],
	[
		"Group 0 with a rather long name, longer than its menu is wide",
		"moveHostToGroup",
		["pi", "g0"],
	],
] as const)(
	"leaves a second host's menu alone when the first one's %s is answered",
	async (entry, write, sent) => {
		groups(2);
		const store = useHostsStore();
		let answer: () => void = () => {};
		const read = vi.spyOn(store, "fetchHosts").mockResolvedValue();
		const asked = vi.spyOn(store, write as "duplicateHost").mockReturnValue(
			new Promise((done) => {
				answer = () => done({ ok: true, host: host("pi2") });
			}),
		);
		const { state, told } = openHost();
		await drawn();
		if (write === "moveHostToGroup") await enterGroups();
		(
			[...document.querySelectorAll<HTMLElement>(".app-menu-item")].find(
				(el) => el.textContent?.trim() === entry,
			) as HTMLElement
		).focus();
		await userEvent.keyboard("{Enter}");
		await drawn();
		expect(menu()).toBeNull();
		expect(asked.mock.calls).toEqual([sent]);
		expect(told.splice(0)).toEqual(["close"]);
		Object.assign(state, { hostId: "nas", x: 60 });
		await drawn();
		const had = document.activeElement;
		expect(menu()?.contains(had)).toBe(true);
		answer();
		await drawn();
		expect(read).not.toHaveBeenCalled();
		expect(told).toEqual([]);
		expect(menu()?.getAttribute("aria-label")).toBe("nas");
		expect(document.activeElement).toBe(had);
	},
);

/** Open the menu of what `selector` draws, as a right click at (x, y) does. */
function contextMenuOn(selector: string, x: number, y: number): void {
	document
		.querySelector(selector)
		?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: x, clientY: y }));
}

/** Each menu, opened at a point; the profiles list is under its button, wherever that is. */
const MENUS: [string, (x: number, y: number) => void][] = [
	[
		"host",
		(x, y) => {
			groups(3);
			useHostsStore().updateSessionStatus("pi", "active");
			openHost(x, y);
		},
	],
	[
		"tab",
		(x, y) =>
			mount(() =>
				h(TabContextMenu, {
					visible: true,
					x,
					y,
					label: "build",
					tab: { id: "t1" } as never,
					activeChannelId: "c1",
					tabIndex: 1,
					tabCount: 2,
					isWelcome: false,
					isCustomTitle: false,
				}),
			),
	],
	[
		"listed terminal",
		(x, y) => {
			mount(() =>
				h(ChannelItem, {
					channel: CHANNEL,
					index: 1,
					isSelected: false,
					isUnread: false,
					focusable: true,
					availableGroups: [GROUP],
				}),
			);
			contextMenuOn(".channel-item", x, y);
		},
	],
	[
		"terminal group",
		(x, y) => {
			mount(() => h(ChannelGroupHeader, { group: GROUP, count: 2, hasDeadChannels: true }));
			contextMenuOn(".group-header", x, y);
		},
	],
	[
		"profiles",
		(x, y) => {
			vi.spyOn(useProfilesStore(), "fetchHostProfiles").mockResolvedValue([
				{ id: "p1", name: "PowerShell 7", shell: "pwsh.exe", overrideType: "default" },
				{ id: "p2", name: "bash", shell: "/bin/bash", iconType: "emoji", iconValue: "🐚" },
			] as unknown as HostVisibleProfile[]);
			const anchor = document.createElement("button");
			anchor.style.cssText = `position:fixed;left:${x - 10}px;top:${y - 10}px;width:20px;height:20px`;
			document.body.appendChild(anchor);
			const state = reactive({ visible: false });
			mount(() => h(ProfileDropdown, { visible: state.visible, anchorEl: anchor, hostId: "pi" }));
			state.visible = true;
		},
	],
];

it("the profiles list is under its button, their right edges in line", async () => {
	await page.viewport(800, 600);
	(MENUS.find(([name]) => name === "profiles") as (typeof MENUS)[number])[1](500, 100);
	await drawn();
	const box = (menu() as HTMLElement).getBoundingClientRect();
	expect([box.right, box.top]).toEqual([510, 114]);
});

describe.each([
	[800, 600],
	[480, 700],
	[360, 640],
] as const)("in a window of %i by %i", (width, height) => {
	const CORNERS = [
		[0, 0],
		[width - 1, 0],
		[0, height - 1],
		[width - 1, height - 1],
	] as const;

	it.each(MENUS)("the %s menu ends inside it from each corner", async (_, open) => {
		await page.viewport(width, height);
		for (const [x, y] of CORNERS) {
			open(x, y);
			await drawn();
			insideWindow(menu());
			expect(document.activeElement).toBe(
				menu()?.querySelector('[role="menuitem"]:not(:disabled)'),
			);
			apps.pop()?.unmount();
		}
	});

	it("the host's groups are beside its menu, or in it where neither side has room", async () => {
		await page.viewport(width, height);
		groups(3);
		const places: string[] = [];
		for (const x of [0, width - 1]) {
			openHost(x, 0);
			await drawn();
			await enterGroups();
			const [of, to] = [menu(), submenu()].map((el) => (el as Element).getBoundingClientRect());
			if (of === undefined || to === undefined) throw new Error("no menu");
			// Over the menu's padding, by less than 10 pixels.
			if (getComputedStyle(submenu() as Element).position === "static") {
				expect(Math.max(of.left, width - of.right)).toBeLessThan(to.width + 10);
				places.push("in it");
			} else if (to.left > of.right - 10) places.push("right");
			else {
				expect(to.right).toBeLessThan(of.left + 10);
				expect(width - of.right).toBeLessThan(to.width + 10);
				places.push("left");
			}
			apps.pop()?.unmount();
		}
		if (width === 800) expect(places).toEqual(["right", "left"]);
		if (width === 360) expect(places).toEqual(["in it", "in it"]);
	});

	it("the host's 40 groups end inside it, End reaching the last entry, in view", async () => {
		await page.viewport(width, height);
		groups(40);
		for (const [x, y] of CORNERS) {
			openHost(x, y);
			await drawn();
			await enterGroups();
			// Drawn in the menu's own flow, it is the menu that ends inside and scrolls.
			if (getComputedStyle(submenu() as Element).position !== "static") insideWindow(submenu());
			await userEvent.keyboard("{End}");
			await drawn();
			expect(focused()).toBe("+ New group");
			insideWindow(menu());
			insideWindow(document.activeElement);
			const entry = document.activeElement as Element;
			const box = entry.getBoundingClientRect();
			// Not hidden by what scrolls it.
			expect(
				entry.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
			).toBe(true);
			apps.pop()?.unmount();
		}
	});
});

/** WCAG's 3:1, which a disabled entry has here. */
const DISABLED_CONTRAST = 3;

/** Every text of a menu's own entries reads in each state, with and without the keyboard. */
async function everyEntryReads(of = menu() as HTMLElement): Promise<void> {
	const entries = [...of.querySelectorAll<HTMLElement>(".app-menu-item")];
	expect(entries.length).toBeGreaterThan(1);
	for (const entry of entries) {
		const off = entry.matches(":disabled");
		const other = entries.find((el) => el !== entry && !el.matches(":disabled")) as HTMLElement;
		const written = textsIn(entry);
		expect(written.length).toBeGreaterThan(0);
		const wash = (name: string) => {
			const probe = document.createElement("i");
			probe.style.background = name;
			of.appendChild(probe);
			const ground = drawnGround(probe);
			probe.remove();
			return ground;
		};
		for (const keyboard of off ? [false] : [false, true]) {
			// A key, for the focus to be the keyboard's.
			await userEvent.keyboard("{Home}");
			(keyboard ? entry : other).focus();
			expect(entry.matches(":focus-visible")).toBe(keyboard);
			await inEachState(entry, (state) => {
				// One wash at a time: two states at once are the pressed one.
				const [rest, hovered] = keyboard
					? ["var(--s-selected)", "var(--s-pressed)"]
					: ["none", "var(--s-hover)"];
				const drawn = { "at rest": rest, hovered, pressed: "var(--s-pressed)" }[state];
				if (!off) expect(drawnGround(entry), state).toEqual(wash(drawn));
				expect(textsIn(entry), state).toEqual(written);
				for (const text of written) {
					const what = `${text.textContent?.trim()} ${state}, keyboard ${keyboard}`;
					expect(textContrast(text), what).toBeGreaterThanOrEqual(
						off ? DISABLED_CONTRAST : TEXT_CONTRAST_AA,
					);
				}
			});
		}
	}
}

describe.each(Object.keys(EVERY_THEME))("in %s", (name) => {
	it.each(MENUS)("every text of the %s menu reads, in each state", async (which, open) => {
		await page.viewport(800, 600);
		useThemeStore().applyTheme(EVERY_THEME[name] as (typeof EVERY_THEME)[string]);
		open(100, 100);
		await drawn();
		await everyEntryReads();
		if (which !== "host") return;
		open(100, 100);
		await drawn();
		await enterGroups();
		expect(submenu()?.querySelectorAll(".app-menu-item")).toHaveLength(5);
		await everyEntryReads(submenu() as HTMLElement);
	});

	it("the profiles list reads while it waits, and in its command field", async () => {
		useThemeStore().applyTheme(EVERY_THEME[name] as (typeof EVERY_THEME)[string]);
		let reply: (profiles: HostVisibleProfile[]) => void = () => {};
		vi.spyOn(useProfilesStore(), "fetchHostProfiles").mockReturnValue(
			new Promise((done) => {
				reply = done;
			}),
		);
		const state = reactive({ visible: false });
		mount(() =>
			h(ProfileDropdown, { visible: state.visible, anchorEl: document.body, hostId: "pi" }),
		);
		state.visible = true;
		await drawn();
		const waiting = textsIn(menu() as Element);
		expect(waiting).toHaveLength(1);
		expect(textContrast(waiting[0] as Element)).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
		reply([{ id: "p1", name: "bash", shell: "/bin/bash" } as HostVisibleProfile]);
		await drawn();
		await userEvent.keyboard("{End}{Enter}");
		await drawn();
		const field = menu()?.querySelector("input") as HTMLInputElement;
		expect(document.activeElement).toBe(field);
		expect(textContrast(field)).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
		expect(field.placeholder).not.toBe("");
		await inEachState(field, (state) => {
			expect(textContrast(field, "::placeholder"), state).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
		});
		await userEvent.keyboard("htop");
		expect(field.value).toBe("htop");
		await inEachState(field, (state) => {
			expect(textContrast(field), state).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
		});
	});
});
