/**
 * A theme card's edit button (#637, #936): it showed only under the mouse. It shows with the card
 * under the mouse and whenever the keyboard is on the card or on it. And the card's own colours, in
 * a panel of the other mode (#1378). happy-dom draws neither `:hover` nor `:focus-within`, so this runs in a browser: the card
 * mounted with its own rules.
 */
import { BUNDLED_THEMES } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { type App, createApp, h, type VNode } from "vue";
import "../../styles/base.css";
import { useThemeStore } from "../../stores/theme.js";
import {
	EVERY_THEME,
	inEachState,
	textContrast,
	washOf,
	withoutTransitions,
} from "../calm-look.fixture.js";
import ThemeCard from "./ThemeCard.vue";

const THEME = BUNDLED_THEMES["one-half-dark"]!;

let app: App | null = null;
let root: HTMLElement;

function mount(render: () => VNode): void {
	root = document.createElement("div");
	root.style.cssText = "width: 200px; margin: 80px";
	document.body.appendChild(root);
	const pinia = createPinia();
	setActivePinia(pinia);
	app = createApp({ render });
	app.use(pinia);
	app.mount(root);
}

beforeEach(async () => {
	// The pointer away from where the card will be.
	await userEvent.unhover(document.body);
	mount(() => h(ThemeCard, { theme: THEME, isActive: false, isCustom: true }));
});

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	document.documentElement.removeAttribute("class");
});

const wrapper = (): HTMLElement => root.querySelector(".theme-card-wrapper") as HTMLElement;
const card = (): HTMLButtonElement => root.querySelector(".theme-card") as HTMLButtonElement;
const edit = (): HTMLButtonElement => root.querySelector(".theme-card-edit") as HTMLButtonElement;

const one = (selector: string): HTMLElement => root.querySelector(selector) as HTMLElement;

/** How much of the edit button shows, once its fade is over. */
const shown = () => expect.poll(() => getComputedStyle(edit()).opacity);

it("hides its edit button while neither the mouse nor the keyboard is on the card", async () => {
	expect(wrapper().matches(":hover")).toBe(false);
	await shown().toBe("0");
});

it("shows its edit button with the card under the mouse", async () => {
	await userEvent.hover(card());
	await shown().toBe("1");
});

it("shows its edit button with the keyboard on the card", async () => {
	expect(wrapper().matches(":hover")).toBe(false);
	card().focus();
	await shown().toBe("1");
});

it("shows its edit button with the keyboard on it", async () => {
	expect(wrapper().matches(":hover")).toBe(false);
	await userEvent.keyboard("{Tab}");
	await userEvent.keyboard("{Tab}");
	expect(document.activeElement).toBe(edit());
	await shown().toBe("1");
});

// A theme can give colours its text is not read in, or a ground that lets the panel through.
it.each(
	Object.keys(EVERY_THEME).flatMap((name) => [[name, true] as const, [name, false] as const]),
)(
	"reads the name of %s on its card, in a panel of the other mode, in every state, in use: %s",
	async (name, isActive) => {
		const theme = EVERY_THEME[name]!;
		app?.unmount();
		root.remove();
		mount(() =>
			h("div", { class: "surface-card", style: "background: var(--s-ground)" }, [
				h(ThemeCard, { theme, isActive, isCustom: true }),
			]),
		);
		useThemeStore().applyTheme(
			BUNDLED_THEMES[theme.type === "dark" ? "lasterm-light" : "lasterm-dark"]!,
		);
		const still = withoutTransitions();
		try {
			// Nothing of the panel shows through.
			expect(getComputedStyle(one(".theme-card-face")).backgroundColor).toMatch(/^rgb\(/);
			expect(one(".theme-card-name").textContent?.trim()).toBe(theme.name);
			const washes: string[] = [];
			await inEachState(card(), (state) => {
				expect(
					one(".theme-card-name").checkVisibility({
						opacityProperty: true,
						visibilityProperty: true,
					}),
				).toBe(true);
				expect(textContrast(one(".theme-card-name")), state).toBeGreaterThanOrEqual(4.5);
				washes.push(getComputedStyle(card()).backgroundColor);
			});
			const [hover, pressed] = ["--s-hover", "--s-pressed"].map((wash) => washOf(wash, card()));
			expect(washes).toEqual(["rgba(0, 0, 0, 0)", isActive ? pressed : hover, pressed]);
			// Its pencil and its tick are drawn in the same colours.
			await userEvent.hover(card());
			for (const icon of [".theme-card-edit", ...(isActive ? [".theme-card-check"] : [])])
				expect(textContrast(one(icon)), icon).toBeGreaterThanOrEqual(3);
		} finally {
			still.remove();
		}
	},
);

it("draws the card on its own theme's ground, and rings it in its accent", async () => {
	useThemeStore().applyTheme(BUNDLED_THEMES["lasterm-light"]!);
	// one-half-dark's background.
	expect(getComputedStyle(one(".theme-card-face")).backgroundColor).toBe("rgb(40, 44, 52)");
	await userEvent.keyboard("{Tab}");
	expect(document.activeElement).toBe(card());
	const style = getComputedStyle(card());
	expect(`${style.outlineWidth} ${style.outlineStyle}`).toBe("2px solid");
	// Its accent.
	expect(style.outlineColor).toBe("rgb(97, 175, 239)");
});
