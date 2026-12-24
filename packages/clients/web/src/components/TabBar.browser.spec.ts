/**
 * The tab bar's fit (#1194): tabs share the bar's width before anything
 * overflows, and no scrollbar ever shows. Real layout, which happy-dom does not
 * give (TabBar.spec.ts covers the behaviour).
 */
/// <reference types="@vitest/browser-playwright" />
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useConfigStore } from "../stores/config.js";
import "../styles/base.css";
import { inEachState, pixels, withoutTransitions } from "./calm-look.fixture.js";
import TabBar from "./TabBar.vue";

let app: App | null = null;
let host: HTMLElement | null = null;
const active = ref(0);
const ids = ref<string[]>([]);
/** Where a drop put a tab (from, to) or a pane (its terminal, to). */
const dropped: Array<[number | string, number]> = [];
/** The tabs whose close was asked for. */
const closed: number[] = [];

afterEach(() => {
	app?.unmount();
	app = null;
	host?.remove();
	host = null;
});

async function mountBar(count: number, widthPx: number): Promise<HTMLElement> {
	await page.viewport(1000, 600);
	ids.value = Array.from({ length: count }, (_, i) => `t${i}`);
	active.value = 0;
	dropped.length = 0;
	closed.length = 0;
	const pinia = createPinia();
	setActivePinia(pinia);
	host = document.createElement("div");
	host.style.cssText = `width:${widthPx}px;display:flex;flex-direction:column`;
	document.body.appendChild(host);
	app = createApp({
		render: () =>
			h(TabBar, {
				tabs: ids.value.map((id) => ({ id })),
				activeTabIndex: active.value,
				getTabLabel: (id: string) => `A fairly long terminal title ${id}`,
				getActiveChannelId: (id: string) => `ch-${id}`,
				getTabChannelIds: (id: string) => [`ch-${id}`],
				visibleTabIds: null,
				onSelectTab: (i: number) => {
					active.value = i;
				},
				onCloseTab: (i: number) => closed.push(i),
				onReorderTab: (from: number, to: number) => dropped.push([from, to]),
				onMoveToNewTab: (channelId: string, to: number) => dropped.push([channelId, to]),
			}),
	});
	app.use(pinia);
	app.mount(host);
	await nextTick();
	const bar = host.querySelector<HTMLElement>(".tab-bar");
	if (bar === null) throw new Error("no tab bar");
	return bar;
}

/** The tabs, each with its close button. */
const tabs = (bar: HTMLElement) => [...bar.querySelectorAll<HTMLElement>(".tab")];
/** The button that selects a tab: the one the keyboard reaches. */
const nameOf = (tab: HTMLElement | undefined) => tab?.querySelector('[role="tab"]');

describe("TabBar fit (#1194)", () => {
	it("shrinks the tabs, without overflow, when they exceed the width at full size", async () => {
		const bar = await mountBar(6, 600); // 6 x 180 = 1080 > 600
		const widths = tabs(bar).map((t) => t.getBoundingClientRect().width);
		expect(Math.max(...widths)).toBeLessThan(120);
		expect(Math.min(...widths)).toBeGreaterThanOrEqual(80);
		expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
	});

	it("ellipsizes a shrunken tab's title", async () => {
		const bar = await mountBar(6, 600);
		const label = bar.querySelector<HTMLElement>(".tab__label");
		expect(label?.scrollWidth).toBeGreaterThan(label?.clientWidth ?? 0);
		expect(getComputedStyle(label as HTMLElement).textOverflow).toBe("ellipsis");
	});

	it("shows no scrollbar, and still scrolls, when the tabs do not fit at their smallest", async () => {
		const bar = await mountBar(20, 600); // 20 x 80 = 1600 > 600
		const border = Number.parseFloat(getComputedStyle(bar).borderBottomWidth);
		expect(bar.offsetHeight - bar.clientHeight).toBe(border); // nothing else: no scrollbar track
		expect(bar.scrollWidth).toBeGreaterThan(bar.clientWidth);
		bar.scrollLeft = 200;
		expect(bar.scrollLeft).toBe(200);
	});

	it("brings the active tab into view when it changes", async () => {
		const bar = await mountBar(20, 600);
		active.value = 19;
		await nextTick();
		await new Promise((r) => setTimeout(r, 600)); // smooth scroll
		const last = tabs(bar)[19]?.getBoundingClientRect();
		const box = bar.getBoundingClientRect();
		expect(last?.right).toBeLessThanOrEqual(box.right + 1);
		expect(last?.left).toBeGreaterThanOrEqual(box.left);
	});
});

const counter = (bar: HTMLElement, side: "left" | "right") =>
	bar.querySelector<HTMLButtonElement>(`.tab-bar__more--${side}`);
const settle = () => new Promise((r) => setTimeout(r, 650)); // smooth scroll + observers

describe("TabBar hidden-tab counters (#1200)", () => {
	it("shows only the right counter at the start, counting the tabs not wholly in view", async () => {
		const bar = await mountBar(20, 600);
		await settle();
		const hidden = tabs(bar).filter(
			(t) => t.getBoundingClientRect().right > bar.getBoundingClientRect().right - 56,
		);
		expect(counter(bar, "left")).toBeNull();
		expect(counter(bar, "right")?.textContent?.trim()).toBe(String(hidden.length));
		expect(counter(bar, "right")?.getAttribute("aria-label")).toBe(
			`${hidden.length} more tabs to the right`,
		);
	});

	it("shows nothing while every tab is in view", async () => {
		const bar = await mountBar(3, 600);
		await settle();
		expect(counter(bar, "left")).toBeNull();
		expect(counter(bar, "right")).toBeNull();
	});

	it("shows the left counter and drops the right one at the end", async () => {
		const bar = await mountBar(20, 600);
		bar.scrollLeft = bar.scrollWidth;
		await settle();
		expect(counter(bar, "right")).toBeNull();
		const box = bar.getBoundingClientRect();
		const hidden = tabs(bar).filter((t) => t.getBoundingClientRect().left < box.left + 56).length;
		expect(hidden).toBeGreaterThan(1);
		expect(counter(bar, "left")?.textContent?.trim()).toBe(String(hidden));
		expect(counter(bar, "left")?.getAttribute("aria-label")).toBe(
			`${hidden} more tabs to the left`,
		);
	});

	it("costs the tabs no height", async () => {
		const overflowing = await mountBar(20, 600);
		await settle();
		const withCue = tabs(overflowing)[0]?.getBoundingClientRect().height;
		app?.unmount();
		host?.remove();
		const fitting = await mountBar(2, 600);
		await settle();
		expect(counter(fitting, "right")).toBeNull();
		expect(withCue).toBe(tabs(fitting)[0]?.getBoundingClientRect().height);
	});

	it("scrolls the next hidden tab into view when the right counter is clicked", async () => {
		const bar = await mountBar(20, 380);
		await settle();
		const box = bar.getBoundingClientRect();
		const next = tabs(bar).find((t) => t.getBoundingClientRect().right > box.right - 56);
		counter(bar, "right")?.click();
		await settle();
		// Clear of the counter that remains over the bar's end, not just inside the bar.
		const more = counter(bar, "right")?.getBoundingClientRect() as DOMRect;
		expect(next?.getBoundingClientRect().right).toBeLessThanOrEqual(more.left + 1);
		expect(counter(bar, "left")).not.toBeNull();
	});

	it("scrolls back with the left counter, and hands the keyboard to the tab when it was the last", async () => {
		const bar = await mountBar(20, 600);
		bar.scrollLeft = 20; // one tab partly out on the left
		await settle();
		expect(counter(bar, "left")?.textContent?.trim()).toBe("1");
		expect(counter(bar, "left")?.getAttribute("aria-label")).toBe("1 more tab to the left");
		expect(counter(bar, "left")?.title).toBe("1 more tab to the left");
		counter(bar, "left")?.click();
		await settle();
		expect(bar.scrollLeft).toBe(0);
		expect(counter(bar, "left")).toBeNull();
		expect(document.activeElement).toBe(nameOf(tabs(bar)[0]));
	});

	it("hands the keyboard to the tab when the right counter was the last one, and only then", async () => {
		const bar = await mountBar(20, 600);
		await settle();
		counter(bar, "right")?.click(); // many hidden: more remain
		await settle();
		expect(tabs(bar).map(nameOf)).not.toContain(document.activeElement);
		const addGroup = bar.querySelector<HTMLElement>(".tab-bar__add-group") as HTMLElement;
		// Leave the last tab 20 px out on the right: one tab hidden.
		bar.scrollLeft =
			bar.scrollWidth - bar.clientWidth - addGroup.getBoundingClientRect().width - 20;
		await settle();
		expect(counter(bar, "right")?.getAttribute("aria-label")).toBe("1 more tab to the right");
		counter(bar, "right")?.click();
		await settle();
		expect(counter(bar, "right")).toBeNull();
		expect(document.activeElement).toBe(nameOf(tabs(bar)[19]));
	});

	it("brings the active tab fully into view while the left counter shows", async () => {
		const bar = await mountBar(20, 600);
		bar.scrollLeft = 300;
		await settle();
		expect(counter(bar, "left")).not.toBeNull();
		active.value = 15;
		await settle();
		const tab = tabs(bar)[15]?.getBoundingClientRect() as DOMRect;
		const box = bar.getBoundingClientRect();
		expect(tab.right).toBeLessThanOrEqual(box.right + 1);
		expect(tab.left).toBeGreaterThanOrEqual(box.left - 1);
	});

	it("updates when the bar is resized", async () => {
		const bar = await mountBar(20, 600);
		await settle();
		const before = Number(counter(bar, "right")?.textContent);
		(host as HTMLElement).style.width = "1000px";
		await settle();
		expect(Number(counter(bar, "right")?.textContent)).toBeLessThan(before);
	});

	it("updates when a tab is added", async () => {
		const bar = await mountBar(20, 600);
		await settle();
		const before = Number(counter(bar, "right")?.textContent);
		ids.value = [...ids.value, "extra"];
		await settle();
		expect(Number(counter(bar, "right")?.textContent)).toBe(before + 1);
	});

	it("shows on its count that it is hovered, then pressed", async () => {
		const bar = await mountBar(20, 600);
		bar.style.cssText +=
			"; --s-hover: rgb(1, 1, 1); --s-selected: rgb(1, 1, 1); --s-pressed: rgb(2, 2, 2)";
		await settle();
		const more = counter(bar, "right") as HTMLElement;
		const still = withoutTransitions();
		const grounds: string[] = [];
		await inEachState(more, () => {
			grounds.push(getComputedStyle(more).backgroundColor);
			expect(getComputedStyle(more).backgroundImage).toBe("none");
		});
		still.remove();
		expect(grounds).toEqual(["rgba(0, 0, 0, 0)", "rgb(1, 1, 1)", "rgb(2, 2, 2)"]);
	});

	it("is not the profile menu's chevron, and takes no layout width", async () => {
		const bar = await mountBar(20, 600);
		await settle();
		const more = counter(bar, "right") as HTMLElement;
		expect(more.textContent).not.toContain("▾");
		expect(more.closest(".tab-bar__add-group")).toBeNull();
		expect(more.parentElement?.getBoundingClientRect().width).toBe(0);
	});
});

// A tab is the button that selects it and, beside it, the one that closes it (#1378): whatever
// measures a tab measures the two.
describe("a tab and its close button", () => {
	it("counts as hidden when only its close button does not fit", async () => {
		const bar = await mountBar(6, 600);
		for (const tab of tabs(bar)) tab.style.flex = "none";
		const last = tabs(bar)[5] as HTMLElement;
		const close = last.querySelector(".tab__close") as HTMLElement;
		// The bar ends between the name and the end of the tab.
		const inside = close.getBoundingClientRect().left + 2 - bar.getBoundingClientRect().left;
		(host as HTMLElement).style.width = `${inside}px`;
		await settle();
		const right = bar.getBoundingClientRect().right;
		expect(nameOf(last)?.getBoundingClientRect().right).toBeLessThanOrEqual(right + 1);
		expect(last.getBoundingClientRect().right).toBeGreaterThan(right + 1);
		expect(counter(bar, "right")).not.toBeNull();
	});

	it("counts the name alone when the setting shows no close button", async () => {
		const bar = await mountBar(6, 600);
		useConfigStore().uiConfig.tabs = { closeButton: false } as never;
		await settle();
		expect(counter(bar, "right")).toBeNull();
		for (const tab of tabs(bar)) tab.style.flex = "none";
		const last = tabs(bar)[5] as HTMLElement;
		(host as HTMLElement).style.width =
			`${last.getBoundingClientRect().right - 6 - bar.getBoundingClientRect().left}px`;
		await settle();
		expect(counter(bar, "right")).not.toBeNull();
	});

	it.each(["tab", "pane"])(
		"takes a %s dropped left of the middle of the two before it",
		async (kind) => {
			const bar = await mountBar(4, 720);
			const third = tabs(bar)[2] as HTMLElement;
			const whole = third.getBoundingClientRect();
			const name = nameOf(third)?.getBoundingClientRect() as DOMRect;
			const [nameMiddle, middle] = [name.left + name.width / 2, whole.left + whole.width / 2];
			expect(middle - nameMiddle).toBeGreaterThan(6);
			const data = new DataTransfer();
			if (kind === "tab") data.setData("text/x-lasterm-tab", "t0");
			else data.setData("text/x-lasterm-pane", JSON.stringify({ channelId: "T9", paneId: "P9" }));
			const send = (type: string, clientX: number) =>
				third.dispatchEvent(
					new DragEvent(type, { bubbles: true, cancelable: true, clientX, dataTransfer: data }),
				);

			// The colours over the third tab's left edge, where the mark is drawn.
			bar.style.setProperty("--s-mark", "rgb(255, 0, 0)");
			const edge = async () => {
				const at = await pixels();
				const y = whole.top + whole.height / 2;
				return [-1, 0, 1].map((by) => at(Math.floor(whole.left) + by, y).join());
			};
			expect(await edge()).not.toContain("255,0,0");
			send("dragover", (nameMiddle + middle) / 2);
			await nextTick();
			expect(third.classList.contains("tab--drop-before")).toBe(true);
			expect(await edge()).toContain("255,0,0");
			send("drop", (nameMiddle + middle) / 2);
			send("dragover", middle + 2);
			await nextTick();
			expect(third.classList.contains("tab--drop-before")).toBe(false);
			send("drop", middle + 2);
			// The first tab leaves its place, so what is before the third is then the second place.
			expect(dropped).toEqual(
				kind === "tab"
					? [
							[0, 1],
							[0, 2],
						]
					: [
							["T9", 2],
							["T9", 3],
						],
			);
		},
	);

	it.each([true, false])(
		"is selected by a click on its very end, its close button shown: %s",
		async (closeButton) => {
			const bar = await mountBar(3, 720);
			useConfigStore().uiConfig.tabs = { closeButton } as never;
			await settle();
			const second = tabs(bar)[1] as HTMLElement;
			expect(second.querySelector(".tab__close")?.getClientRects()).toHaveLength(
				closeButton ? 1 : 0,
			);
			const box = second.getBoundingClientRect();
			for (const inset of [1, 5]) {
				active.value = 0;
				await nextTick();
				const position = { x: box.width - inset, y: box.height / 2 };
				await userEvent.click(second, { position });
				expect(active.value, `${inset} px from the end`).toBe(1);
			}
		},
	);

	it("closes under a real click on its cross, and does not become the one selected", async () => {
		const third = tabs(await mountBar(3, 600))[2] as HTMLElement;
		await userEvent.hover(third);
		await userEvent.click(third.querySelector(".tab__close") as Element);
		expect(closed).toEqual([2]);
		expect(active.value).toBe(0);
	});

	it("is one stop of the Tab key, never its close button", async () => {
		const bar = await mountBar(3, 720);
		const stops: Element[] = [];
		for (let i = 0; i < 8; i++) {
			await userEvent.tab();
			if (bar.contains(document.activeElement)) stops.push(document.activeElement as Element);
		}
		expect(stops).toContain(nameOf(tabs(bar)[0]));
		expect(stops.filter((el) => el.closest(".tab__close"))).toEqual([]);
	});
});
