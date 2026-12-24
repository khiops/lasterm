/**
 * The font picker as a browser draws it (#1378): inside a small window with long lists, in every
 * language, its title and buttons in view; its texts read in every theme; the keyboard's ring.
 */
import { DISPLAY_LANGUAGES, type FontFamily, type SystemFontFamily } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, createApp, nextTick } from "vue";
import "../../styles/base.css";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useThemeStore } from "../../stores/theme.js";
import {
	EVERY_THEME,
	inEachState,
	inView,
	textContrast,
	textsIn,
	themeColour,
	withoutTransitions,
} from "../calm-look.fixture.js";
import FontPicker from "./FontPicker.vue";

const LONG = "A Font With A Rather Long Name For A Narrow Window Mono";
const SYSTEM = Array.from({ length: 60 }, (_, i) => ({
	family: i === 3 ? LONG : `Installed ${i}`,
	monospace: true,
})) as SystemFontFamily[];
const IMPORTED = Array.from({ length: 20 }, (_, i) => ({
	family: i === 0 ? LONG : `Imported ${i}`,
	files: [],
})) as unknown as FontFamily[];

let app: App | null = null;
let still: HTMLStyleElement;

beforeEach(() => {
	still = withoutTransitions();
});

afterEach(async () => {
	app?.unmount();
	app = null;
	still.remove();
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	document.documentElement.removeAttribute("class");
	localStorage.clear();
	vi.restoreAllMocks();
	await page.viewport(414, 896);
});

async function mount(locale = "en-US"): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	const config = useConfigStore();
	config.systemFonts = SYSTEM;
	config.fonts = IMPORTED;
	vi.spyOn(config, "loadSystemFonts").mockResolvedValue();
	vi.spyOn(config, "loadFonts").mockResolvedValue();
	await useDisplayLanguageStore().choose(locale as never);
	const root = document.createElement("div");
	document.body.append(root);
	app = createApp(FontPicker, { show: true, modelValue: "Installed 1" });
	app.use(pinia);
	app.mount(root);
	await nextTick();
	await nextTick();
}

const one = (selector: string): HTMLElement => {
	const found = document.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};

async function showImported(): Promise<void> {
	one('.font-picker-tab[data-tab="imported"]').click();
	await nextTick();
}

describe.each([
	[800, 600],
	[360, 640],
])("in a window of %i by %i", (width, height) => {
	it.each(DISPLAY_LANGUAGES.map(({ locale }) => locale))(
		"keeps its title and buttons in view over long lists, in %s",
		async (locale) => {
			await page.viewport(width, height);
			await mount(locale);
			const buttons = () => [
				...document.querySelectorAll<HTMLElement>(".dialog-frame__buttons .app-button"),
			];
			const frame = () => {
				for (const part of [".font-picker-dialog", "h2", ".dialog-frame__close"])
					inView(one(part), part);
				for (const tab of document.querySelectorAll(".font-picker-tab")) inView(tab, "a tab");
				for (const button of buttons()) inView(button, "a button");
			};
			frame();
			expect(buttons()).toHaveLength(1);
			const before = one(".font-picker-dialog").getBoundingClientRect();
			one(".system-font-item[data-family='Installed 59']").scrollIntoView({ block: "nearest" });
			inView(one(".system-font-item[data-family='Installed 59']"), "the last font");
			// The search stays over the list it filters.
			inView(one(".system-font-search"), "the search");
			frame();

			await showImported();
			frame();
			// Cancel first, the action last, and no other in the main colour.
			expect(buttons()).toHaveLength(2);
			expect(buttons()[1]).toBe(one(".font-picker-add-btn"));
			expect([...document.querySelectorAll(".app-button--main")]).toEqual([buttons()[1]]);
			expect(one(".font-picker-dialog").getBoundingClientRect().height).toBe(before.height);

			// The question of a font with a long name has its two answers in view.
			one(".font-card-delete").click();
			await nextTick();
			for (const answer of document.querySelectorAll(".font-card-confirm-btn"))
				inView(answer, "an answer");
		},
	);
});

it("keeps the font the arrows reach out from under the search, on two lines", async () => {
	await page.viewport(360, 640);
	await mount("fr-FR");
	one(".system-font-item[data-family='Installed 1']").focus();
	await userEvent.keyboard("{End}");
	const controls = one(".system-font-controls");
	expect(controls.getBoundingClientRect().height).toBeGreaterThan(64);
	for (let i = 0; i < 30; i++) {
		await userEvent.keyboard("{ArrowUp}");
		const font = document.activeElement!;
		expect(font.classList).toContain("system-font-item");
		expect(font.getBoundingClientRect().top, font.textContent ?? "").toBeGreaterThanOrEqual(
			controls.getBoundingClientRect().bottom,
		);
	}
});

it.each(Object.keys(EVERY_THEME))("reads every text in %s", async (name) => {
	await page.viewport(800, 600);
	await mount();
	useThemeStore().applyTheme(EVERY_THEME[name]!);
	await nextTick();
	const reads = () => {
		for (const text of textsIn(one(".font-picker-dialog")))
			expect(textContrast(text), text.textContent ?? "").toBeGreaterThanOrEqual(4.5);
	};
	reads();
	for (const control of [
		one('.font-picker-tab[aria-selected="true"]'),
		one('.font-picker-tab[aria-selected="false"]'),
		one('.system-font-item[data-family="Installed 1"]'),
		one('.system-font-item[data-family="Installed 2"]'),
	])
		await inEachState(control, reads);
	await showImported();
	one(".font-card-delete").click();
	await nextTick();
	reads();
	// The buttons of the question stand on the card under the pointer.
	await inEachState(one(".font-card-confirm-btn--danger"), reads);
	await inEachState(one(".font-card-select"), reads, { press: false });
});

it.each(["one-half-dark", "solarized-light"])(
	"rings the control the keyboard is on, a font's card too, in %s",
	async (theme) => {
		await mount();
		useThemeStore().applyTheme(EVERY_THEME[theme]!);
		await userEvent.keyboard("{Tab}");
		const outline = (el: Element) => {
			const { outlineWidth, outlineStyle, outlineColor } = getComputedStyle(el);
			return `${outlineWidth} ${outlineStyle} ${outlineColor}`;
		};
		const ringed = (selectors: string[]) => {
			for (const selector of selectors) {
				const el = one(selector);
				el.focus();
				expect(outline(el), selector).toBe(
					`2px solid rgb(${themeColour("--s-mark", el.parentElement!).join(", ")})`,
				);
			}
		};
		ringed([
			".dialog-frame__close",
			'.font-picker-tab[data-tab="system"]',
			".system-font-search",
			'.system-font-item[data-family="Installed 1"]',
		]);
		await showImported();
		ringed([
			'.font-picker-tab[data-tab="imported"]',
			".font-card-select",
			".font-card-delete",
			".font-picker-add-btn",
		]);
	},
);
