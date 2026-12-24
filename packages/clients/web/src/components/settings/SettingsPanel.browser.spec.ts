/**
 * Settings as a browser draws it (#1378): the frame's places and sizes, what Tab reaches in it,
 * the keyboard's ring, and the contrast of its texts in every theme, on the pages with no list.
 */
import {
	BUNDLED_THEMES,
	type CascadeResponse,
	DEFAULT_APPEARANCE,
	DEFAULT_ELEVATION_CONFIG,
	DEFAULT_PROFILE,
	DEFAULT_SSH_CONFIG,
	DEFAULT_TRANSFER_CONFIG,
	deepMerge,
	type TerminalProfile,
	type UiConfig,
} from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, createApp, nextTick } from "vue";
import "../../styles/base.css";
import { useChannelsStore } from "../../stores/channels.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useHostsStore } from "../../stores/hosts.js";
import { type Scope, useSettingsStore } from "../../stores/settings.js";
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
import SettingsPanel from "./SettingsPanel.vue";

const mocks = vi.hoisted(() => ({ hubFetch: vi.fn() }));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

let app: App | null = null;
let still: HTMLStyleElement;

beforeEach(() => {
	still = withoutTransitions();
	mocks.hubFetch.mockImplementation(async (url: string) =>
		url.includes("wallpapers")
			? Response.json({ wallpapers: ["dunes.jpg"] })
			: new Response("[]", { status: 404 }),
	);
});

afterEach(async () => {
	app?.unmount();
	app = null;
	still.remove();
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	document.documentElement.removeAttribute("class");
	localStorage.clear();
	mocks.hubFetch.mockReset();
	await page.viewport(414, 896);
});

/** A cascade where the host sets the cursor's shape and its lines of scrollback. */
function cascade(): CascadeResponse {
	const host: Partial<TerminalProfile> = { cursorStyle: "underline", scrollback: 1200 };
	const ui = { transfer: { ...DEFAULT_TRANSFER_CONFIG } } as unknown as UiConfig;
	return {
		terminal: {
			defaults: DEFAULT_PROFILE,
			global: {},
			host,
			channel: {},
			resolved: deepMerge<TerminalProfile>(DEFAULT_PROFILE, host),
		},
		ui: { defaults: ui, global: {}, resolved: ui },
		appearance: DEFAULT_APPEARANCE,
		elevation: DEFAULT_ELEVATION_CONFIG,
		ssh: DEFAULT_SSH_CONFIG,
	};
}

async function open({
	category = "terminal",
	scope = "global",
	placement = "right",
	language = "en-US",
}: {
	category?: string;
	scope?: Scope;
	placement?: "right" | "centre";
	language?: string;
} = {}): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	const themes = useThemeStore();
	themes.appearance = { ...themes.appearance, settingsPlacement: placement };
	themes.availableThemes = Object.values(BUNDLED_THEMES);
	const hosts = useHostsStore();
	hosts.hosts = [{ id: "h1", type: "ssh", label: "build-box" }] as typeof hosts.hosts;
	hosts.selectedHostId = "h1";
	useChannelsStore().selectedChannelId = "c1";
	const settings = useSettingsStore();
	vi.spyOn(settings, "loadCascade").mockResolvedValue();
	settings.cascade = cascade();
	settings.activeCategory = category;
	settings.activeScope = scope;
	await useDisplayLanguageStore().choose(language);
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(SettingsPanel, { visible: true, onClose: () => {} });
	app.use(pinia);
	app.mount(root);
	await nextTick();
	await nextTick();
}

const one = (selector: string): HTMLElement => {
	const found = document.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`nothing matches ${selector}`);
	return found;
};
const panel = () => one(".settings-panel");
const detail = () => one(".settings-content");
const menuItem = (id: string) => one(`.category-nav [data-category-id="${id}"]`);
/** The first of the page's controls that Tab reaches. */
const firstControl = () => one(".settings-content :is(input, select, button)");

type Box = [left: number, top: number, width: number, height: number];

describe.each<[width: number, height: number, right: Box, centre: Box]>([
	[1280, 800, [514, 6, 760, 788], [260, 80, 760, 640]],
	[800, 600, [58, 6, 736, 588], [32, 32, 736, 536]],
	[480, 700, [0, 0, 480, 700], [0, 0, 480, 700]],
	[360, 640, [0, 0, 360, 640], [0, 0, 360, 640]],
])("in a window of %i by %i", (width, height, right, centre) => {
	it.each(["right", "centre"] as const)(
		"is all in the window, its close button in view: %s",
		async (placement) => {
			await page.viewport(width, height);
			await open({ placement, language: "de" });
			const box = panel().getBoundingClientRect();
			expect([box.left, box.top, box.width, box.height]).toEqual(
				placement === "right" ? right : centre,
			);
			inView(one(".settings-close"), "the close button");
			// Where a window's is: at the top, on the right.
			const close = one(".settings-close").getBoundingClientRect();
			expect(close.top - box.top).toBeLessThan(16);
			expect(box.right - close.right).toBeLessThan(16);
			inView(one(".settings-title"), "the title");
			inView(one(".settings-about-btn"), "About");
			const list = one(".settings-side").getBoundingClientRect();
			if (width < 640) {
				// The pages' list above the page, on a third of the height at most.
				expect(list.width).toBe(width);
				expect(list.height).toBeLessThanOrEqual(height / 3);
				expect(list.bottom).toBeLessThanOrEqual(detail().getBoundingClientRect().top);
			} else {
				expect(list.height).toBeGreaterThanOrEqual(box.height - 2);
				expect(list.right).toBeLessThanOrEqual(detail().getBoundingClientRect().left);
			}
			const last = menuItem("logs");
			last.scrollIntoView({ block: "nearest" });
			inView(last, "the last page of the list");
		},
	);

	it.each([
		["appearance", "right", "global"],
		["appearance", "centre", "global"],
		["terminal", "right", "host"],
		["terminal", "centre", "host"],
		["confirmations", "right", "global"],
		["confirmations", "centre", "global"],
	] as const)("reaches every control of %s, open on the %s", async (category, placement, scope) => {
		await page.viewport(width, height);
		await open({ category, placement, scope, language: "de" });
		const controls = [...detail().querySelectorAll("input, select, button")].filter(
			(control) => !control.matches('[type="file"], .theme-card-edit'),
		);
		expect(controls.length).toBeGreaterThanOrEqual(3);
		for (const control of controls) {
			control.scrollIntoView({ block: "center", inline: "nearest" });
			const place = control.getBoundingClientRect();
			const room = detail().getBoundingClientRect();
			const what = `${control.tagName} ${control.className} ${control.textContent?.trim()}`;
			expect(place.width * place.height, `${what} is drawn`).toBeGreaterThan(0);
			expect(place.left, `${what}, left`).toBeGreaterThanOrEqual(room.left);
			expect(place.right, `${what}, right`).toBeLessThanOrEqual(room.left + detail().clientWidth);
			const shown = document.elementFromPoint(
				place.x + place.width / 2,
				place.y + place.height / 2,
			);
			const whole = control.closest("label") ?? control;
			expect(whole.contains(shown), `${what} is not covered`).toBe(true);
		}
		expect(detail().scrollWidth, "nothing to scroll sideways").toBe(detail().clientWidth);
	});
});

describe("Tab", () => {
	it.each(["right", "centre"] as const)(
		"goes from the pages to About, then into the page, and back: %s",
		async (placement) => {
			await page.viewport(1280, 800);
			await open({ placement });
			menuItem("terminal").focus();
			await userEvent.keyboard("{Tab}");
			expect(document.activeElement).toBe(one(".settings-about-btn"));
			await userEvent.keyboard("{Tab}");
			expect(document.activeElement).toBe(firstControl());
			await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
			expect(document.activeElement).toBe(one(".settings-about-btn"));
			await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
			expect(document.activeElement).toBe(menuItem("terminal"));
		},
	);

	it("goes round inside the panel, in both directions, with controls around it", async () => {
		await page.viewport(1280, 800);
		await open({ category: "confirmations" });
		for (const place of ["afterbegin", "beforeend"] as const)
			document.body.insertAdjacentHTML(place, "<button>outside</button>");
		menuItem("confirmations").focus();
		for (const key of ["{Tab}", "{Shift>}{Tab}{/Shift}"]) {
			const seen = new Set<Element | null>();
			// The page's own three, the scope's tab, the close button, the list's item and About.
			for (let i = 0; i < 8; i++) {
				await userEvent.keyboard(key);
				expect(panel().contains(document.activeElement), `${key} ${i}`).toBe(true);
				seen.add(document.activeElement);
			}
			expect(seen.size, key).toBe(7);
		}
	});

	it("passes a page without a control, which → reaches", async () => {
		// Too small for the page, whose text scrolls.
		await page.viewport(360, 640);
		await open();
		useSettingsStore().loading = true;
		await nextTick();
		const text = document.createElement("p");
		text.style.height = "2000px";
		detail().append(text);
		one(".settings-about-btn").focus();
		await userEvent.keyboard("{Tab}");
		expect(document.activeElement).toBe(one(".settings-close"));
		menuItem("terminal").focus();
		await userEvent.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(detail());
	});
});

describe.each(Object.keys(EVERY_THEME))("in %s", (name) => {
	it.each([
		["appearance", "global"],
		["terminal", "host"],
		["confirmations", "global"],
		["wallpaper", "global"],
	] as const)("reads every text of the page %s", async (category, scope) => {
		await page.viewport(1280, 800);
		await open({ category, scope });
		useThemeStore().applyTheme(EVERY_THEME[name]!);
		await nextTick();
		const texts = textsIn(panel());
		expect(texts.length).toBeGreaterThan(20);
		for (const text of texts)
			expect(
				textContrast(text),
				`${text.className} ${text.textContent?.trim()}`,
			).toBeGreaterThanOrEqual(text.closest(":disabled") === null ? 4.5 : 3);
		if (category !== "terminal") return;
		const scopes = '.scope-tab[aria-selected="';
		for (const control of [
			menuItem("terminal"),
			menuItem("search"),
			one(`${scopes}true"]`),
			one(`${scopes}false"]`),
			one(".settings-about-btn"),
			one(".reset-button"),
		])
			await inEachState(control, (state) => {
				expect(textContrast(control), `${control.className} ${state}`).toBeGreaterThanOrEqual(4.5);
			});
	});

	it("reads every text of the theme editor, a refused name's too", async () => {
		await page.viewport(1280, 800);
		await open({ category: "appearance" });
		useThemeStore().applyTheme(EVERY_THEME[name]!);
		await nextTick();
		one(".theme-picker-btn").click();
		await nextTick();
		const field = one("#te-name") as HTMLInputElement;
		field.value = "a/b";
		field.dispatchEvent(new Event("input"));
		await nextTick();
		expect(one("#te-name-error").textContent).not.toBe("");
		for (const text of textsIn(one(".theme-editor")))
			expect(
				textContrast(text),
				`${text.className} ${text.textContent?.trim()}`,
			).toBeGreaterThanOrEqual(text.closest(":disabled") === null ? 4.5 : 3);
	});

	it("draws the current page's row in one wash, whatever its state", async () => {
		await page.viewport(1280, 800);
		await open();
		useThemeStore().applyTheme(EVERY_THEME[name]!);
		await nextTick();
		const row = menuItem("terminal");
		const washes: Record<string, string> = {};
		await inEachState(row, (state) => {
			const style = getComputedStyle(row);
			expect(style.backgroundImage, state).toBe("none");
			washes[state] = style.backgroundColor;
		});
		const wash = (variable: string) => {
			const probe = document.createElement("i");
			probe.style.background = `var(${variable})`;
			row.append(probe);
			const colour = getComputedStyle(probe).backgroundColor;
			probe.remove();
			return colour;
		};
		expect(washes).toEqual({
			"at rest": wash("--s-selected"),
			hovered: wash("--s-pressed"),
			pressed: wash("--s-pressed"),
		});
	});
});

it.each(["one-half-dark", "solarized-light"])(
	"rings each control the keyboard is on in its surface's accent, in %s",
	async (theme) => {
		await page.viewport(1280, 800);
		await open({ category: "appearance" });
		useThemeStore().applyTheme(BUNDLED_THEMES[theme]!);
		await nextTick();
		await userEvent.keyboard("{Tab}");
		const outline = (el: Element) => {
			const { outlineWidth, outlineStyle, outlineColor } = getComputedStyle(el);
			return `${outlineWidth} ${outlineStyle} ${outlineColor}`;
		};
		const ring = (el: Element) =>
			`2px solid rgb(${themeColour("--s-mark", el.parentElement!).join(", ")})`;
		for (const selector of [
			".settings-close",
			".scope-tab",
			'.category-nav [aria-current="page"]',
			".settings-about-btn",
			"#display-language",
			".theme-picker-input",
			".theme-picker-btn",
		]) {
			one(selector).focus();
			expect(outline(one(selector)), selector).toBe(ring(one(selector)));
		}
		expect(outline(one(".settings-close"))).not.toBe(ring(one(".settings-close")));
		// The chosen place is ringed on its whole segment, apart from its fill.
		const choice = one('input[name="settings-placement"]:checked');
		choice.focus();
		const segment = choice.closest("label")!;
		expect(outline(segment)).toBe(ring(segment));
	},
);
