/**
 * The terminal list from the keyboard (#637): one terminal takes Tab, ↑ and ↓ move along the
 * list, over the group headers, and Enter opens the terminal.
 *
 * The sidebar is mounted with its real stores, fed channels directly.
 */
import { BUNDLED_THEMES, type Channel, type ChannelGroup } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAuthStore } from "../stores/auth.js";
import { useChannelsStore } from "../stores/channels.js";
import { useConfigStore } from "../stores/config.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useThemeStore } from "../stores/theme.js";
import "../styles/base.css";
import ChannelItem from "./ChannelItem.vue";
import ChannelSidebar from "./ChannelSidebar.vue";

const STAMP = "2026-09-28T00:00:00.000Z";

function channel(id: string, groupId?: string): Channel {
	return {
		id,
		sessionId: "s1",
		...(groupId !== undefined && { groupId }),
		cols: 80,
		rows: 24,
		status: "live",
		displayTitle: id,
		createdAt: STAMP,
		updatedAt: STAMP,
	};
}

function group(id: string, collapsed = false): ChannelGroup {
	return { id, hostId: "h1", name: id, sortOrder: 0, collapsed, createdAt: STAMP };
}

let app: App | null = null;
let root: HTMLElement;

/** Ops: o1 o2; General: g1 g2. */
function mountSidebar(options: { opsCollapsed?: boolean } = {}) {
	const channelsStore = useChannelsStore();
	channelsStore.activeHostId = "h1";
	channelsStore.groups = [group("ops", options.opsCollapsed ?? false)];
	channelsStore.channels = [
		channel("o1", "ops"),
		channel("o2", "ops"),
		channel("g1"),
		channel("g2"),
	];
	const openChannel = vi.fn();
	const selectChannel = vi.fn();
	const purgeDead = vi.fn();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () =>
			h(ChannelSidebar, {
				onOpenChannel: openChannel,
				onSelectChannel: selectChannel,
				onPurgeDead: purgeDead,
			}),
	});
	app.use(pinia);
	app.mount(root);
	return { channelsStore, openChannel, selectChannel, purgeDead };
}

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
	localStorage.clear();
	pinia = createPinia();
	setActivePinia(pinia);
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
	document.documentElement.removeAttribute("style");
	document.documentElement.removeAttribute("lang");
});

function item(id: string): HTMLElement {
	const el = root.querySelector(`[data-channel-id="${id}"]`);
	if (!el) throw new Error(`no item ${id}`);
	return el as HTMLElement;
}

function tabStops(): string[] {
	return [...root.querySelectorAll('[data-channel-id][tabindex="0"]')].map(
		(el) => el.getAttribute("data-channel-id") ?? "",
	);
}

function focused(): string | null {
	return document.activeElement?.getAttribute("data-channel-id") ?? null;
}

async function press(key: string): Promise<void> {
	const target = document.activeElement ?? root;
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
	await nextTick();
	await nextTick();
}

describe("ChannelSidebar keyboard", () => {
	it("is one zone, whose terminals are its items", () => {
		mountSidebar();
		expect(root.querySelector(".channel-sidebar")?.getAttribute("data-focus-zone")).toBe("sidebar");
		expect(item("o1").hasAttribute("data-zone-item")).toBe(true);
	});

	it("gives Tab to the selected terminal only, or else to the first", async () => {
		const { channelsStore } = mountSidebar();
		expect(tabStops()).toEqual(["o1"]);
		channelsStore.selectedChannelId = "g1";
		await nextTick();
		expect(tabStops()).toEqual(["g1"]);
	});

	it("moves down and up the list, over the group headers, and stops at its ends", async () => {
		const { selectChannel } = mountSidebar();
		item("o1").focus();
		await press("ArrowDown");
		expect(focused()).toBe("o2");
		// Over the "General" header.
		await press("ArrowDown");
		expect(focused()).toBe("g1");
		await press("End");
		expect(focused()).toBe("g2");
		await press("ArrowDown");
		expect(focused()).toBe("g2");
		await press("Home");
		expect(focused()).toBe("o1");
		await press("ArrowUp");
		expect(focused()).toBe("o1");
		expect(selectChannel).not.toHaveBeenCalled();
	});

	it("passes over a folded group's terminals", async () => {
		mountSidebar({ opsCollapsed: true });
		expect(tabStops()).toEqual(["g1"]);
		item("g1").focus();
		await press("ArrowUp");
		expect(focused()).toBe("g1");
	});

	it("opens the terminal on Enter", async () => {
		const { openChannel } = mountSidebar();
		item("o1").focus();
		await press("ArrowDown");
		await press("Enter");
		expect(openChannel).toHaveBeenCalledExactlyOnceWith("o2");
	});

	it.each([
		["one-half-dark", "2px solid #61afef"],
		["solarized-light", "2px solid #2279b6"],
	])("draws the keyboard's ring from the theme: %s", (theme, ring) => {
		useThemeStore().applyTheme(BUNDLED_THEMES[theme]!);
		mountSidebar();
		const outline = (id: string): string => {
			const style = getComputedStyle(item(id));
			return `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor}`;
		};
		expect(outline("o1")).not.toBe(ring);
		item("o1").focus();
		// happy-dom keeps computed styles until the DOM changes, and a focus change is not one.
		const mark = document.createComment("");
		document.body.append(mark);
		mark.remove();
		expect(outline("o1")).toBe(ring);
		expect(outline("o2")).not.toBe(ring);
	});
});

// The setting that names the ungrouped bucket (#937).
describe("ChannelSidebar, the ungrouped group's name", () => {
	const headers = (): string[] =>
		[...root.querySelectorAll(".group-header__name")].map((el) => el.textContent?.trim() ?? "");

	it("reads channels.defaultGroupName", async () => {
		mountSidebar();
		useConfigStore(pinia).uiConfig = { channels: { defaultGroupName: "Misc" } } as never;
		await nextTick();
		expect(headers()).toEqual(["ops", "Misc"]);
	});

	it("reads General when the setting is unset", () => {
		mountSidebar();
		expect(headers()).toEqual(["ops", "General"]);
	});

	it("translates the local name and sends a null destination when removing a grouped terminal", async () => {
		useAuthStore(pinia).setToken("test-token");
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status: 204 }));
		mountSidebar();

		await useDisplayLanguageStore(pinia).choose("fr");
		await nextTick();
		expect(headers()).toEqual(["ops", "Général"]);

		useConfigStore(pinia).uiConfig = { channels: { defaultGroupName: "" } } as never;
		await nextTick();
		expect(headers()).toEqual(["ops", "Général"]);

		useConfigStore(pinia).uiConfig = { channels: { defaultGroupName: "General" } } as never;
		await nextTick();
		expect(headers()).toEqual(["ops", "General"]);

		item("o1").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await nextTick();
		const action = [
			...document.querySelectorAll<HTMLButtonElement>(".channel-context-menu .app-menu-item"),
		].find((button) => button.textContent?.trim() === "Retirer du groupe");
		expect(action).toBeDefined();
		action?.click();
		await nextTick();
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/\/api\/channels\/o1$/),
			expect.objectContaining({ method: "PATCH", body: '{"group_id":null}' }),
		);
	});
});

describe("the menus of the terminal list", () => {
	const menuEntries = () => [...document.querySelectorAll<HTMLButtonElement>(".app-menu-item")];
	const texts = () => menuEntries().map((entry) => entry.textContent?.trim());
	const onEntry = () => document.activeElement?.textContent?.trim();

	async function openMenu(at: Element | null | undefined): Promise<void> {
		at?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await nextTick();
		await nextTick();
	}

	async function choose(text: string): Promise<void> {
		menuEntries()
			.find((entry) => entry.textContent?.trim() === text)
			?.click();
		await nextTick();
	}

	const header = (name: string) =>
		[...root.querySelectorAll(".group-header")].find((el) => el.textContent?.includes(name));

	/** One listed terminal alone, with every event it can send. */
	function mountItem(over: Partial<Channel>, groups: string[]): string[] {
		const said: string[] = [];
		const say =
			(what: string) =>
			(...args: unknown[]) =>
				said.push([what, ...args].join(" "));
		root = document.createElement("div");
		document.body.appendChild(root);
		app = createApp({
			render: () =>
				h(ChannelItem, {
					channel: { ...channel("c1"), ...over },
					index: 1,
					isSelected: false,
					isUnread: false,
					focusable: true,
					availableGroups: groups.map((id) => group(id)),
					onOpenNewTab: say("new-tab"),
					onOpenCurrentTab: say("current-tab"),
					onTriggerRename: say("rename"),
					onConfigureCommand: say("configure"),
					onSetWelcome: say("welcome"),
					onRestart: say("restart"),
					onMoveToGroup: say("move"),
					onDestroy: say("kill"),
					onDelete: say("delete"),
				}),
		});
		app.use(pinia);
		app.mount(root);
		return said;
	}

	const OPEN: [string, string][] = [
		["Open in New Tab", "new-tab c1"],
		["Open in Current Tab", "current-tab c1"],
		["Rename", "rename c1"],
	];
	const CONFIGURE: [string, string] = ["Configure Command", "configure c1"];
	const WELCOME: [string, string] = ["Set as Welcome Tab", "welcome c1"];

	it.each<[string, Partial<Channel>, string[], [string, string][]]>([
		["running, alone", {}, [], [...OPEN, CONFIGURE, WELCOME, ["Kill Terminal", "kill c1"]]],
		[
			"the welcome one, in a group",
			{ groupId: "ops", isWelcome: true },
			["web"],
			[
				...OPEN,
				CONFIGURE,
				["Unset Welcome Tab", "welcome c1"],
				["Remove from group", "move c1 "],
				["Move to web", "move c1 web"],
				["Kill Terminal", "kill c1"],
			],
		],
		[
			"ended",
			{ status: "dead" },
			[],
			[...OPEN, CONFIGURE, WELCOME, ["Restart", "restart c1"], ["Delete", "delete c1"]],
		],
		[
			"kept as its output alone",
			{ status: "dead", endReason: "ssh_daemon_detached" },
			[],
			[...OPEN, WELCOME, ["Delete", "delete c1"]],
		],
	])("has its entries for a terminal %s, each said once", async (_, over, groups, all) => {
		const said = mountItem(over, groups);
		for (const [text, answer] of all) {
			await openMenu(item("c1"));
			expect(texts()).toEqual(all.map(([entry]) => entry));
			expect(onEntry()).toBe("Open in New Tab");
			await choose(text);
			expect(said.splice(0)).toEqual([answer]);
			expect(menuEntries()).toEqual([]);
		}
	});

	it("closes when its terminal goes", async () => {
		const { channelsStore } = mountSidebar();
		await openMenu(item("g1"));
		expect(onEntry()).toBe("Open in New Tab");
		channelsStore.channels = channelsStore.channels.filter(({ id }) => id !== "g1");
		await nextTick();
		expect(menuEntries()).toEqual([]);
	});

	it("deletes a group once with Enter, and asks nothing", async () => {
		const remove = vi.spyOn(useChannelsStore(), "removeGroup").mockResolvedValue();
		mountSidebar();
		await openMenu(header("ops"));
		expect(texts()).toEqual(["Rename", "Delete group"]);
		expect(onEntry()).toBe("Rename");
		await press("End");
		await press("Enter");
		expect(remove).toHaveBeenCalledExactlyOnceWith("ops");
		expect(menuEntries()).toEqual([]);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("asks to clear a group's ended terminals, and renames in place", async () => {
		const rename = vi
			.spyOn(useChannelsStore(), "renameGroup")
			.mockResolvedValue(undefined as never);
		const { channelsStore, purgeDead } = mountSidebar();
		channelsStore.channels = channelsStore.channels.map((c) =>
			c.id === "o1" || c.id === "g1" ? { ...c, status: "dead" as const } : c,
		);
		await nextTick();
		await openMenu(header("ops"));
		expect(texts()).toEqual(["Rename", "Clean Up Dead Terminals", "Delete group"]);
		expect(
			[...document.querySelectorAll(".app-menu-item--danger")].map((el) => el.textContent?.trim()),
		).toEqual(["Clean Up Dead Terminals", "Delete group"]);
		await choose("Clean Up Dead Terminals");
		expect(purgeDead).toHaveBeenCalledExactlyOnceWith(["o1"]);
		await openMenu(header("ops"));
		await choose("Rename");
		const field = root.querySelector<HTMLInputElement>(".group-header__input");
		expect(field?.value).toBe("ops");
		if (field === null) throw new Error("no field");
		field.value = "web";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await nextTick();
		expect(rename).toHaveBeenCalledExactlyOnceWith("ops", "web");
	});

	it("offers on General only to clear its ended terminals (#1435)", async () => {
		const { channelsStore, purgeDead } = mountSidebar();
		await openMenu(header("General"));
		expect(texts()).toEqual(["Clean Up Dead Terminals"]);
		expect(menuEntries()[0]?.disabled).toBe(true);
		await press("Escape");
		channelsStore.channels = channelsStore.channels.map((c) =>
			c.id === "o1" || c.id === "g1" ? { ...c, status: "dead" as const } : c,
		);
		await nextTick();
		await openMenu(header("General"));
		await choose("Clean Up Dead Terminals");
		expect(purgeDead).toHaveBeenCalledExactlyOnceWith(["g1"]);
		const name = header("General")?.querySelector(".group-header__name");
		expect(name?.textContent).toBe("General");
		name?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		await nextTick();
		expect(root.querySelector(".group-header__input")).toBeNull();
	});

	it("closes a group's menu when the group goes", async () => {
		const { channelsStore } = mountSidebar();
		await openMenu(header("ops"));
		expect(onEntry()).toBe("Rename");
		channelsStore.groups = [];
		await nextTick();
		expect(menuEntries()).toEqual([]);
	});
});

describe("ChannelSidebar's bin", () => {
	it("is a drawing, with a name, and no emoji", async () => {
		const { channelsStore } = mountSidebar();
		channelsStore.channels = channelsStore.channels.map((c) =>
			c.id === "g1" ? { ...c, status: "dead" as const } : c,
		);
		await nextTick();
		const bin = root.querySelector(".sidebar-header__clear-btn");
		expect(bin?.querySelector("svg.app-icon path")).not.toBeNull();
		expect(bin?.textContent?.trim()).toBe("");
		expect(bin?.getAttribute("aria-label")).not.toBe("");
		// Drawn as what destroys (#1479).
		expect(bin?.classList.contains("app-button--danger")).toBe(true);
	});
});
