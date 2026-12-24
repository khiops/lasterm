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
	fieldContrasts,
	inEachState,
	inView,
	textContrast,
	textsIn,
	themeColour,
	washOf,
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
	channel = "",
}: {
	category?: string;
	scope?: Scope;
	placement?: "right" | "centre";
	language?: string;
	/** What the selected terminal is called. */
	channel?: string;
} = {}): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	const themes = useThemeStore();
	themes.appearance = { ...themes.appearance, settingsPlacement: placement };
	themes.availableThemes = Object.values(BUNDLED_THEMES);
	const hosts = useHostsStore();
	hosts.hosts = [{ id: "h1", type: "ssh", label: "build-box" }] as typeof hosts.hosts;
	hosts.selectedHostId = "h1";
	const channels = useChannelsStore();
	channels.selectedChannelId = "c1";
	if (channel !== "")
		channels.channels = [
			{ id: "c1", hostId: "h1", displayTitle: channel },
		] as unknown as typeof channels.channels;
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

	it.each(["right", "centre"] as const)(
		"edits a theme of the user's from its card: %s",
		async (placement) => {
			await page.viewport(width, height);
			await open({ category: "appearance", placement });
			useThemeStore().availableThemes = [{ ...BUNDLED_THEMES.nord!, name: "mine" }];
			await nextTick();
			const pencil = one(".theme-card-edit");
			pencil.scrollIntoView({ block: "center" });
			await userEvent.hover(one(".theme-card"));
			inView(pencil, "the pencil");
			// Refused if something covers it.
			await userEvent.click(pencil, { timeout: 2000 });
			expect((one("#te-name") as HTMLInputElement).value).toBe("mine");
		},
	);
});

it("draws an overridden row's reset under its name, and says to the control that it is set here", async () => {
	await page.viewport(1280, 800);
	await open({ scope: "host" });
	const reset = one(".reset-button");
	const row = reset.closest(".setting-row")!;
	const dot = row.querySelector(".override-dot")!;
	expect(dot.getBoundingClientRect().width).toBe(7);
	expect(dot.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
	expect(getComputedStyle(dot).backgroundColor).toBe(
		`rgb(${themeColour("--s-mark", row).join(", ")})`,
	);
	expect(one('.setting-row:has(input[type="number"])').querySelector(".override-dot")).toBeNull();
	const name = row.querySelector(".setting-label")!.getBoundingClientRect();
	const control = row.querySelector("select")!;
	expect(row.querySelector(".setting-label")?.textContent?.trim()).toBe("Cursor Style");
	expect(reset.getBoundingClientRect().top).toBeGreaterThanOrEqual(name.bottom);
	expect(reset.getBoundingClientRect().left).toBeLessThan(name.left + 20);
	const described = document.getElementById(control.getAttribute("aria-describedby") ?? "");
	expect(described?.textContent?.trim()).toBe("Set here");
	expect(described?.closest("[aria-hidden]")).toBeNull();
	// The control first for the keyboard: Enter on what → reaches must not undo the setting.
	expect(control.compareDocumentPosition(reset)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	// The size of the font, inherited, says nothing of it.
	expect(one('.setting-row input[type="number"]').hasAttribute("aria-describedby")).toBe(false);
});

it("names on the page Wallpaper the host a value comes from", async () => {
	await open({ category: "wallpaper", scope: "channel" });
	useSettingsStore().cascade!.terminal.host = { wallpaperBlur: 3 };
	await nextTick();
	const sources = [...document.querySelectorAll(".setting-inherited")].map((el) => el.textContent);
	expect(sources.filter((source) => source?.includes("from Host: build-box"))).toHaveLength(1);
});

it("cuts a terminal's long name before the scopes' other tabs", async () => {
	await page.viewport(1280, 800);
	await open({
		language: "fr",
		channel: "Administrator: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
	});
	const whole = (scope: string) => {
		// To a fraction of a pixel: a tab short of that much cuts its name.
		const tab = one(`.scope-tab[data-scope="${scope}"]`);
		const drawn = tab.getBoundingClientRect().width;
		tab.style.flexShrink = "0";
		const needed = tab.getBoundingClientRect().width;
		tab.style.flexShrink = "";
		return drawn === needed;
	};
	expect([whole("global"), whole("host"), whole("channel")]).toEqual([true, true, false]);
	inView(one(".settings-close"), "the close button");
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
		// And from there Tab stays in the panel.
		await userEvent.keyboard("{Tab}");
		expect(document.activeElement).toBe(one(".settings-close"));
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
		const fields = fieldContrasts(detail());
		if (category === "appearance")
			expect(fields.map(([what]) => what)).toEqual(
				expect.arrayContaining(["placeholder Search themes...", "typed en-US"]),
			);
		if (category === "terminal")
			expect(fields.map(([what]) => what)).toEqual(
				expect.arrayContaining(["typed 1200", "typed underline"]),
			);
		for (const [what, contrast] of fields) expect(contrast, what).toBeGreaterThanOrEqual(4.5);
		if (category === "confirmations") {
			const row = one(".confirmation-row");
			await inEachState(row, (state) => {
				for (const text of textsIn(row))
					expect(textContrast(text), `${text.className} ${state}`).toBeGreaterThanOrEqual(4.5);
			});
		}
		if (category === "wallpaper") {
			// A picture the page refuses.
			const input = one('input[type="file"]') as HTMLInputElement;
			const picked = new DataTransfer();
			picked.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
			input.files = picked.files;
			input.dispatchEvent(new Event("change"));
			await vi.waitFor(() => one(".wallpaper-upload-error .text-error"));
			const refusal = one(".wallpaper-upload-error .text-error");
			expect(refusal.textContent).toContain("Unsupported format");
			expect(textContrast(refusal)).toBeGreaterThanOrEqual(4.5);
		}
		if (category !== "terminal") return;
		const scopes = '.scope-tab[aria-selected="';
		for (const control of [
			menuItem("terminal"),
			menuItem("search"),
			one(`${scopes}true"]`),
			one(`${scopes}false"]`),
			one(".settings-about-btn"),
			one(".reset-button"),
			one("select.control-select"),
			one("input.control-number"),
		])
			await inEachState(control, (state) => {
				expect(textContrast(control), `${control.className} ${state}`).toBeGreaterThanOrEqual(4.5);
			});
	});

	it("reads every text of the theme editor, a refused name and a refused save too", async () => {
		await page.viewport(1280, 800);
		await open({ category: "appearance" });
		useThemeStore().applyTheme(EVERY_THEME[name]!);
		await nextTick();
		one(".theme-picker-btn").click();
		await nextTick();
		const type = async (name: string) => {
			const field = one("#te-name") as HTMLInputElement;
			field.value = name;
			field.dispatchEvent(new Event("input"));
			await nextTick();
		};
		const reads = () => {
			for (const text of textsIn(one(".theme-editor")))
				expect(
					textContrast(text),
					`${text.className} ${text.textContent?.trim()}`,
				).toBeGreaterThanOrEqual(text.closest(":disabled") === null ? 4.5 : 3);
			for (const [what, contrast] of fieldContrasts(one(".theme-editor")))
				expect(contrast, what).toBeGreaterThanOrEqual(4.5);
		};
		await type("mine");
		one(".theme-editor-btn--primary").click();
		await expect
			.poll(() => document.querySelector(".theme-editor-save-error")?.textContent)
			.toContain("404");
		reads();
		await type("a/b");
		expect(one("#te-name-error").textContent).not.toBe("");
		reads();
	});

	it("draws the current page's row and the current scope's tab in one wash, whatever their state", async () => {
		await page.viewport(1280, 800);
		await open();
		useThemeStore().applyTheme(EVERY_THEME[name]!);
		await nextTick();
		for (const row of [menuItem("terminal"), one('.scope-tab[aria-selected="true"]')]) {
			const washes: Record<string, string> = {};
			await inEachState(row, (state) => {
				const style = getComputedStyle(row);
				expect(style.backgroundImage, state).toBe("none");
				washes[state] = style.backgroundColor;
			});
			expect(washes).toEqual({
				"at rest": washOf("--s-selected", row),
				hovered: washOf("--s-pressed", row),
				pressed: washOf("--s-pressed", row),
			});
		}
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

// A button that goes away once pressed leaves the keyboard at the place it was about (#1441).
describe("the keyboard, once the button pressed is gone", () => {
	const use = async (el: HTMLElement) => {
		el.focus();
		expect(document.activeElement).toBe(el);
		await userEvent.keyboard("{Enter}");
		await nextTick();
		await nextTick();
	};

	it.each(["host", "channel"] as const)(
		"is on the row's own control after its reset: %s",
		async (scope) => {
			await open({ scope });
			useSettingsStore().cascade!.terminal[scope] = { cursorStyle: "underline" };
			await nextTick();
			const reset = one(".reset-button");
			const row = reset.closest(".setting-row") as HTMLElement;
			await use(reset);
			expect(row.querySelector(".reset-button")).toBeNull();
			expect(document.activeElement).toBe(row.querySelector("select"));
		},
	);

	it.each(["host", "channel"] as const)(
		"is on the search of the themes after the reset of Appearance: %s",
		async (scope) => {
			await open({ category: "appearance", scope });
			const [current, hosts, own] = Object.values(BUNDLED_THEMES);
			useThemeStore().currentTheme = current!;
			const { terminal } = useSettingsStore().cascade!;
			terminal.host = { theme: hosts!.name };
			terminal[scope] = { theme: own!.name };
			await nextTick();
			await use(one(".scope-override-reset"));
			expect(document.querySelector(".scope-override-reset")).toBeNull();
			// A card with the keyboard shows its theme over the window's.
			expect(document.activeElement).toBe(one(".theme-picker-input"));
			await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
			expect(useThemeStore().previewTheme).toBeNull();
		},
	);

	it("is on the row whose own control is disabled, after its reset", async () => {
		await open({ category: "wallpaper", scope: "host" });
		useSettingsStore().cascade!.terminal.host = { backgroundMode: "solid", wallpaperBlur: 3 };
		await nextTick();
		const row = [...document.querySelectorAll(".setting-row")].find(
			(el) => el.querySelector('input[type="range"]:disabled') && el.querySelector(".reset-button"),
		) as HTMLElement;
		await use(row.querySelector(".reset-button") as HTMLElement);
		expect(row.querySelector(".reset-button")).toBeNull();
		expect(document.activeElement).toBe(row);
	});

	it.each([
		["New for a new one", ".theme-picker-new", ".theme-picker-new"],
		[
			"its pencil for one renamed",
			".theme-card-edit",
			'.theme-card[title="ours"] ~ .theme-card-edit',
		],
	])("is, after a theme is saved, on %s", async (_, opener, back) => {
		await open({ category: "appearance" });
		const themes = useThemeStore();
		const mine = { ...Object.values(BUNDLED_THEMES)[0]!, name: "mine" };
		themes.availableThemes = [...themes.availableThemes, mine];
		vi.spyOn(themes, "setTheme").mockResolvedValue();
		vi.spyOn(themes, "loadThemes").mockImplementation(async () => {
			themes.availableThemes = [...Object.values(BUNDLED_THEMES), { ...mine, name: "ours" }];
		});
		await nextTick();
		await use(one(opener));
		await userEvent.fill(one("#te-name"), "ours");
		// The new name of a theme edited is looked up first: it is free.
		if (opener === ".theme-card-edit")
			mocks.hubFetch.mockResolvedValueOnce(Response.json({}, { status: 404 }));
		mocks.hubFetch.mockResolvedValueOnce(Response.json({}));
		const save = [...document.querySelectorAll<HTMLElement>(".theme-editor button")].find(
			(el) => el.textContent?.trim() === "Save",
		) as HTMLElement;
		await use(save);
		await vi.waitFor(() => expect(document.querySelector(".theme-editor")).toBeNull());
		await nextTick();
		expect(document.activeElement).toBe(one(back));
	});

	it("is on Save again once the hub has refused a theme", async () => {
		await open({ category: "appearance" });
		await use(one(".theme-picker-new"));
		await userEvent.keyboard("mine");
		let refuse = (_: Response) => {};
		mocks.hubFetch.mockReturnValueOnce(
			new Promise<Response>((done) => {
				refuse = done;
			}),
		);
		const save = [...document.querySelectorAll<HTMLElement>(".theme-editor button")].find(
			(el) => el.textContent?.trim() === "Save",
		) as HTMLButtonElement;
		await use(save);
		expect(save.disabled).toBe(true);
		await vi.waitFor(() => expect(document.activeElement).toBe(document.body));
		refuse(Response.json({ message: "refused" }, { status: 400 }));
		await vi.waitFor(() => expect(save.disabled).toBe(false));
		await nextTick();
		expect(document.activeElement).toBe(save);
	});

	it.each(["host", "channel"] as const)(
		"is on the first setting of Wallpaper after its reset: %s",
		async (scope) => {
			await open({ category: "wallpaper", scope });
			useSettingsStore().cascade!.terminal[scope] = { wallpaperBlur: 3 };
			await nextTick();
			await use(one(".scope-override-banner button"));
			await vi.waitFor(() => expect(document.querySelector(".scope-override-banner")).toBeNull());
			await nextTick();
			expect(document.activeElement).toBe(one(".settings-content select"));
		},
	);

	it("is on the upload of Wallpaper after a picture is deleted", async () => {
		await open({ category: "wallpaper" });
		await vi.waitFor(() => one(".wallpaper-delete"));
		mocks.hubFetch.mockImplementation(async () => Response.json({ wallpapers: [] }));
		await use(one(".wallpaper-delete"));
		await vi.waitFor(() => expect(document.querySelector(".wallpaper-delete")).toBeNull());
		await vi.waitFor(() => expect(document.activeElement).toBe(one(".wallpaper-upload-btn")));
	});

	it("is on the name of a theme's editor, then on the button that opened it", async () => {
		await open({ category: "appearance" });
		const themes = useThemeStore();
		const mine = { ...Object.values(BUNDLED_THEMES)[0]!, name: "mine" };
		themes.availableThemes = [...themes.availableThemes, mine];
		await nextTick();
		for (const opener of [".theme-picker-new", ".theme-card-edit"]) {
			await use(one(opener));
			expect(document.activeElement?.id, opener).toBe("te-name");
			await use(one(".theme-editor-close"));
			expect(document.activeElement, opener).toBe(one(opener));
		}
	});
});
