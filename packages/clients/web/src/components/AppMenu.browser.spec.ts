/**
 * The shared menu in a real browser (#1378): what has the keyboard while it is open and after, and
 * where it and its submenu are drawn.
 */
import { createPinia } from "pinia";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, type Component, createApp, h, nextTick, reactive, type VNode } from "vue";
import "../styles/base.css";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";
import AppSubmenu from "./AppSubmenu.vue";
import GroupContextMenu from "./GroupContextMenu.vue";
import RailContextMenu from "./RailContextMenu.vue";
import SidebarContextMenu from "./SidebarContextMenu.vue";

const apps: App[] = [];
afterEach(() => {
	for (const app of apps.splice(0)) app.unmount();
	document.body.innerHTML = "";
});

function mount(render: () => VNode | VNode[]): void {
	const root = document.createElement("div");
	document.body.appendChild(root);
	const app = createApp({ render });
	app.use(createPinia());
	app.mount(root);
	apps.push(app);
}

async function drawn(): Promise<void> {
	await nextTick();
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

/** A button outside of the menu, which has the keyboard before it opens. */
function before(id = "before"): HTMLButtonElement {
	const button = document.createElement("button");
	button.id = id;
	button.textContent = id;
	button.style.cssText = "position:fixed;right:0;bottom:0";
	document.body.appendChild(button);
	button.focus();
	return button;
}

const focused = () => document.activeElement?.textContent?.trim();
const menus = () => document.querySelectorAll("[data-app-menu]").length;

interface Entry {
	text: string;
	disabled?: boolean;
	/** With `v-show`. */
	hidden?: boolean;
}

/** A menu of `entries` whose owner closes it when told, and what it was told, in order. */
function open(entries: Entry[], more: Record<string, unknown> = {}) {
	const state = reactive({ open: false, entries, x: 20, y: 20 });
	const told: string[] = [];
	mount(() =>
		h(
			AppMenu,
			{
				open: state.open,
				x: state.x,
				y: state.y,
				label: "Things",
				onClose: () => {
					told.push("close");
					state.open = false;
				},
				...more,
			},
			() =>
				state.entries.map(({ text, disabled, hidden }) =>
					h(
						AppMenuItem,
						{
							key: text,
							disabled: disabled === true,
							style: hidden === true ? "display: none" : "",
							onChoose: () => told.push(text),
						},
						() => text,
					),
				),
		),
	);
	state.open = true;
	return { state, told };
}

const LETTERS: Entry[] = [
	{ text: "Hidden", hidden: true },
	{ text: "A", disabled: true },
	{ text: "B" },
	{ text: "C", disabled: true },
	{ text: "D" },
	{ text: "E" },
	{ text: "F", disabled: true },
];

describe("the keyboard in a menu", () => {
	it("goes to the first entry that can be used, and round them, past the disabled ones", async () => {
		open(LETTERS);
		await drawn();
		const seen = [focused()];
		const down = "ArrowDown";
		const up = "ArrowUp";
		for (const key of [down, down, down, up, up, up, "End", "Home"]) {
			await userEvent.keyboard(`{${key}}`);
			seen.push(focused());
		}
		expect(seen).toEqual(["B", "D", "E", "B", "E", "D", "B", "E", "B"]);
	});

	it.each(["{Enter}", " "])("chooses once with %j, after closing", async (key) => {
		const was = before();
		const { told } = open(LETTERS);
		await drawn();
		await userEvent.keyboard(key);
		await drawn();
		expect(told).toEqual(["close", "B"]);
		expect(document.activeElement).toBe(was);
	});

	it.each(["{Escape}", "{Tab}"])("goes back where it was with %s", async (key) => {
		const was = before();
		const { told } = open(LETTERS);
		await drawn();
		await userEvent.keyboard(key);
		await drawn();
		expect(told).toEqual(["close"]);
		expect(menus()).toBe(0);
		expect(document.activeElement).toBe(was);
	});

	it("goes to what the owner names rather than to what had it", async () => {
		before();
		const other = before("other");
		document.getElementById("before")?.focus();
		open(LETTERS, { returnTo: () => other });
		await drawn();
		await userEvent.keyboard("{Escape}");
		expect(document.activeElement).toBe(other);
	});

	it("stays where a press beside the menu put it", async () => {
		before();
		const { told } = open(LETTERS);
		const other = before("other");
		other.style.right = "120px";
		document.getElementById("before")?.focus();
		await drawn();
		await userEvent.click(other);
		await drawn();
		expect(told).toEqual(["close"]);
		expect(document.activeElement).toBe(other);
	});

	it("is not given back by a press on what takes none", async () => {
		before();
		const plain = document.createElement("p");
		plain.textContent = "plain";
		plain.style.cssText = "position:fixed;right:120px;bottom:0";
		plain.addEventListener("mousedown", (event) => event.preventDefault());
		document.body.appendChild(plain);
		// As a separator does, which is dragged: no `mousedown` follows.
		plain.addEventListener("pointerdown", (event) => event.preventDefault());
		const { told } = open(LETTERS);
		await drawn();
		await userEvent.click(plain);
		await drawn();
		expect(told).toEqual(["close"]);
		expect(document.activeElement).toBe(document.body);
	});

	it("stays where the page moved it, the menu closing", async () => {
		before();
		const other = before("other");
		document.getElementById("before")?.focus();
		const { told } = open(LETTERS);
		await drawn();
		other.focus();
		await drawn();
		expect(told).toEqual(["close"]);
		expect(document.activeElement).toBe(other);
	});

	it("closes the menu when the page takes it off its entry", async () => {
		before();
		const { told } = open(LETTERS);
		await drawn();
		(document.activeElement as HTMLElement).blur();
		await drawn();
		expect(told).toEqual(["close"]);
		expect(document.activeElement).toBe(document.body);
	});

	it("closes the menu when the page moves it to the menu's own button, not when that is pressed", async () => {
		const opener = before();
		const { state, told } = open(LETTERS, { opener: () => opener });
		opener.addEventListener("click", () => {
			state.open = !state.open;
		});
		await drawn();
		await userEvent.click(opener);
		await drawn();
		expect(menus()).toBe(0);
		await userEvent.click(opener);
		await drawn();
		expect(menus()).toBe(1);
		told.length = 0;
		opener.focus();
		await drawn();
		expect(told).toEqual(["close"]);
	});

	it.each([
		["{Escape}", [{ text: "Loading", disabled: true }]],
		["{Tab}", [{ text: "Loading", disabled: true }]],
		["{Escape}", []],
		["{Tab}", []],
	])(
		"is held by the menu itself while no entry can be used, and %s closes it, among %j",
		async (key, entries) => {
			const was = before();
			const reached: string[] = [];
			const listen = (event: KeyboardEvent) => reached.push(event.key);
			document.addEventListener("keydown", listen);
			onTestFinished(() => document.removeEventListener("keydown", listen));
			const { told } = open(entries);
			await drawn();
			expect(document.activeElement?.getAttribute("role")).toBe("menu");
			await userEvent.keyboard("x");
			await userEvent.keyboard(key);
			await drawn();
			expect(reached).toEqual([]);
			expect(told).toEqual(["close"]);
			expect(document.activeElement).toBe(was);
		},
	);

	it("goes round the entries of a menu inside it when it is itself a group", async () => {
		const was = before();
		const state = reactive({ open: true });
		mount(() =>
			h(
				AppMenu,
				{
					role: "group",
					open: state.open,
					x: 20,
					y: 20,
					label: "Things",
					onClose: () => {
						state.open = false;
					},
				},
				() =>
					h("div", { role: "menu", "aria-label": "Letters" }, [
						...["A", "B", "C"].map((text) => h(AppMenuItem, { key: text }, () => text)),
					]),
			),
		);
		await drawn();
		expect(focused()).toBe("A");
		for (const [key, at] of [
			["ArrowDown", "B"],
			["End", "C"],
			["ArrowDown", "A"],
			["ArrowUp", "C"],
			["Home", "A"],
		]) {
			await userEvent.keyboard(`{${key}}`);
			expect(focused(), key).toBe(at);
		}
		const box = document.querySelector<HTMLElement>("[data-app-menu]") as HTMLElement;
		expect(box.getAttribute("role")).toBe("group");
		box.focus();
		await userEvent.keyboard("{End}");
		expect(focused()).toBe("C");
		await userEvent.keyboard("{Escape}");
		await drawn();
		expect(menus()).toBe(0);
		expect(document.activeElement).toBe(was);
	});

	it("goes to the first entry when the one it was on goes, or to the menu", async () => {
		const { state, told } = open(LETTERS);
		await drawn();
		await userEvent.keyboard("{End}");
		state.entries = state.entries.filter(({ text }) => text !== "E");
		await drawn();
		expect(focused()).toBe("B");
		state.entries = state.entries.map((e) => (e.text === "B" ? { ...e, hidden: true } : e));
		await drawn();
		expect(focused()).toBe("D");
		state.entries = [];
		await drawn();
		expect(document.activeElement?.getAttribute("role")).toBe("menu");
		expect(told).toEqual([]);
	});

	it("goes to the first entry when the one it was on is disabled, or to the menu", async () => {
		const { state } = open(LETTERS);
		await drawn();
		await userEvent.keyboard("{End}");
		state.entries = LETTERS.map((e) => ({ ...e, disabled: e.text !== "D" }));
		await drawn();
		expect(focused()).toBe("D");
		state.entries = LETTERS.map((e) => ({ ...e, disabled: true }));
		await drawn();
		expect(document.activeElement?.getAttribute("role")).toBe("menu");
	});

	it("goes back past a second menu opened over the first, which closes", async () => {
		const was = before();
		const first = open([{ text: "First" }]);
		await drawn();
		const second = open([{ text: "Second" }]);
		await drawn();
		expect(first.told).toEqual(["close"]);
		expect(focused()).toBe("Second");
		await userEvent.keyboard("{Escape}");
		await drawn();
		expect(second.told).toEqual(["close"]);
		expect(document.activeElement).toBe(was);
	});

	it("is not taken back from what an owner opened in the menu's place", async () => {
		before();
		const other = before("other");
		document.getElementById("before")?.focus();
		const { state } = open(LETTERS);
		await drawn();
		state.open = false;
		other.focus();
		await drawn();
		expect(document.activeElement).toBe(other);
	});
});

/** A menu with a submenu of `count` groups, the third one being the present one. */
async function openGroups(count: number, x: number, y: number): Promise<string[]> {
	const told: string[] = [];
	mount(() =>
		h(AppMenu, { open: true, x, y, label: "Things", onClose: () => told.push("close") }, () => [
			h(AppMenuItem, () => "Rename"),
			h(AppSubmenu, { label: "Move to group" }, () =>
				Array.from({ length: count }, (_, i) =>
					h(
						AppMenuItem,
						{ key: i, checked: i === 2, onChoose: () => told.push(`g${i}`) },
						() => `Group ${i} with a rather long name, longer than its menu is wide`,
					),
				),
			),
		]),
	);
	await drawn();
	return told;
}
const submenu = () => document.querySelector<HTMLElement>('[role="menu"] [role="menu"]');

describe("a submenu", () => {
	it("opens with Right and comes back with Left and Escape, its menu still open", async () => {
		await openGroups(4, 20, 20);
		for (const key of ["{ArrowLeft}", "{Escape}"]) {
			await userEvent.keyboard("{End}{ArrowRight}");
			await drawn();
			expect(focused()).toMatch(/^Group 0/);
			await userEvent.keyboard(key);
			await drawn();
			expect(submenu()).toBeNull();
			expect(focused()).toBe("Move to group");
			expect(menus()).toBe(1);
		}
	});

	it("leaves its menu open while the Escape that closed it is held", async () => {
		const told = await openGroups(4, 20, 20);
		await userEvent.keyboard("{End}{ArrowRight}");
		await drawn();
		await userEvent.keyboard("{Escape>4/}");
		await drawn();
		expect(told).toEqual([]);
		expect(submenu()).toBeNull();
		expect(focused()).toBe("Move to group");
	});

	it.each([
		["right", 20],
		["left", 780],
	])("is reached by the pointer without leaving its entry, at the %s", async (side, x) => {
		await page.viewport(800, 600);
		await openGroups(4, x, 20);
		const entry = document.querySelector('[aria-haspopup="menu"]') as Element;
		await userEvent.hover(entry);
		await drawn();
		const from = entry.getBoundingClientRect();
		const to = (submenu() as Element).getBoundingClientRect();
		const own = entry.parentElement as Element;
		const [start, end] = side === "right" ? [from.right, to.left] : [to.right, from.left];
		for (let at = start - 1; at <= end + 1; at += 0.5)
			expect(own.contains(document.elementFromPoint(at, from.top + 10)), `at ${at}`).toBe(true);
		expect(side === "right" ? to.left > from.left : to.left < from.left).toBe(true);
	});

	it("stays open with the keyboard in it when the pointer leaves", async () => {
		await openGroups(4, 20, 20);
		const entry = document.querySelector('[aria-haspopup="menu"]') as Element;
		await userEvent.hover(entry);
		await drawn();
		await userEvent.keyboard("{End}{ArrowRight}");
		await userEvent.unhover(entry);
		await drawn();
		expect(focused()).toMatch(/^Group 0/);
	});

	it("chooses an entry once, the menu closing with it", async () => {
		const told = await openGroups(4, 20, 20);
		await userEvent.keyboard("{End}{ArrowRight}");
		await drawn();
		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(told).toEqual(["close", "g1"]);
	});

	it("announces the present choice as checked, and ticks it alone", async () => {
		await openGroups(4, 20, 20);
		await userEvent.keyboard("{End}{ArrowRight}");
		await drawn();
		const choices = [...(submenu()?.querySelectorAll('[role="menuitemradio"]') ?? [])];
		expect(choices.map((e) => e.getAttribute("aria-checked"))).toEqual([
			"false",
			"false",
			"true",
			"false",
		]);
		const ticked = choices.map((e) =>
			[...e.querySelectorAll("svg")].some((svg) => svg.getBoundingClientRect().width > 0),
		);
		expect(ticked).toEqual([false, false, true, false]);
	});
});

const SIZES = [
	[800, 600],
	[480, 700],
	[360, 640],
] as const;

function insideWindow(el: Element | null): void {
	const box = (el as Element).getBoundingClientRect();
	expect(box.left).toBeGreaterThanOrEqual(0);
	expect(box.top).toBeGreaterThanOrEqual(0);
	expect(box.right).toBeLessThanOrEqual(window.innerWidth);
	expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
}

const GROUP = {
	groupId: "g1",
	groupName: "A group",
	hasDeadChannels: true,
};
const OWNERS: [string, Component, Record<string, unknown>][] = [
	["rail", RailContextMenu, {}],
	["terminal list", SidebarContextMenu, {}],
	["host group", GroupContextMenu, GROUP],
];

/** Each menu's entries, in order, and what choosing each one says to its owner. */
const ENTRIES: [string, Component, Record<string, unknown>, [string, string][]][] = [
	[
		"rail",
		RailContextMenu,
		{},
		[
			["Add new host", "add-host"],
			["Add new group", "add-group"],
			["Recordings…", "open-recordings"],
		],
	],
	["terminal list", SidebarContextMenu, {}, [["Add new group", "add-group"]]],
	[
		"host group",
		GroupContextMenu,
		GROUP,
		[
			["Rename Group", "rename g1"],
			["Clean Up Dead Terminals", "purge-dead g1"],
			["Delete Group", "delete-group g1"],
		],
	],
	[
		"host group without an ended terminal",
		GroupContextMenu,
		{ ...GROUP, hasDeadChannels: false },
		[
			["Rename Group", "rename g1"],
			["Delete Group", "delete-group g1"],
		],
	],
	[
		"general group",
		GroupContextMenu,
		{ ...GROUP, groupId: "__general__" },
		[["Clean Up Dead Terminals", "purge-dead __general__"]],
	],
];

it.each(ENTRIES)("the %s menu has its entries, each one said once", async (_, menu, props, all) => {
	const said: string[] = [];
	const say =
		(what: string) =>
		(...args: string[]) =>
			said.push([what, ...args].join(" "));
	for (const [i, [, answer]] of all.entries()) {
		mount(() =>
			h(menu, {
				visible: true,
				x: 20,
				y: 20,
				...props,
				onAddHost: say("add-host"),
				onAddGroup: say("add-group"),
				onOpenRecordings: say("open-recordings"),
				onRename: say("rename"),
				onPurgeDead: say("purge-dead"),
				onDeleteGroup: say("delete-group"),
			}),
		);
		await drawn();
		const entries = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
		expect(entries.map((entry) => entry.textContent?.trim())).toEqual(all.map(([text]) => text));
		await userEvent.click(entries[i] as HTMLElement);
		expect(said.splice(0)).toEqual([answer]);
		apps.pop()?.unmount();
	}
});

describe.each(SIZES)("in a window of %i by %i", (width, height) => {
	it.each(OWNERS)("the %s menu ends inside it from each corner", async (_, menu, props) => {
		await page.viewport(width, height);
		for (const [x, y] of [
			[0, 0],
			[width - 1, 0],
			[0, height - 1],
			[width - 1, height - 1],
		] as const) {
			mount(() => h(menu, { visible: true, x, y, ...props }));
			await drawn();
			insideWindow(document.querySelector("[data-app-menu]"));
			expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
			apps.pop()?.unmount();
		}
	});

	it("a submenu of 40 groups ends inside it, End reaching the last one, in view", async () => {
		await page.viewport(width, height);
		for (const [x, y] of [
			[0, 0],
			[width - 1, 0],
			[0, height - 1],
			[width - 1, height - 1],
		] as const) {
			await openGroups(40, x, y);
			await userEvent.keyboard("{End}{ArrowRight}");
			await drawn();
			// Drawn in the menu's own flow, it is the menu that ends inside and scrolls.
			if (getComputedStyle(submenu() as Element).position !== "static") insideWindow(submenu());
			await userEvent.keyboard("{End}");
			await drawn();
			expect(focused()).toMatch(/^Group 39/);
			insideWindow(document.querySelector("[data-app-menu]"));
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

it("keeps the entry with the keyboard in view when the window gets shorter", async () => {
	await page.viewport(800, 600);
	open(Array.from({ length: 15 }, (_, i) => ({ text: `Entry ${i}` })));
	await drawn();
	await userEvent.keyboard("{End}");
	await page.viewport(800, 300);
	await drawn();
	expect(focused()).toBe("Entry 14");
	insideWindow(document.activeElement);
});
