/**
 * Appearance › Host rail › Badge size (#623): one rail for every host, so the
 * setting is global and offered nowhere else.
 */
import { BUNDLED_THEMES } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, nextTick } from "vue";
import { useConfigStore } from "../../../stores/config.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import type { Scope } from "../../../stores/settings.js";
import { useThemeStore } from "../../../stores/theme.js";
import AppearanceCategory from "./AppearanceCategory.vue";

// No hub: the theme picker's requests get nothing.
const mocks = vi.hoisted(() => ({
	hubFetch: vi.fn(async (_url: string, _init?: RequestInit) => new Response("[]", { status: 404 })),
}));
vi.mock("../../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

let app: App | null = null;
let root: HTMLElement;

function mount(scope: Scope) {
	const pinia = createPinia();
	setActivePinia(pinia);
	const configStore = useConfigStore();
	const save = vi.spyOn(configStore, "saveUiSettings").mockResolvedValue(true);
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(AppearanceCategory, { scope });
	app.use(pinia);
	app.mount(root);
	return { configStore, save };
}

function badgeSizeGroup(): HTMLElement | null {
	return root.querySelector('[role="radiogroup"][aria-label="Badge size"]');
}

function radio(label: string): HTMLInputElement {
	const option = [...(badgeSizeGroup()?.querySelectorAll("label") ?? [])].find(
		(l) => l.textContent?.trim() === label,
	);
	const input = option?.querySelector("input");
	if (!input) throw new Error(`no ${label} option`);
	return input;
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
	mocks.hubFetch.mockClear();
});

describe("Appearance › Host rail › Badge size", () => {
	it("offers Small, Medium and Large at global scope, Medium by default", () => {
		mount("global");
		const group = badgeSizeGroup();
		expect(group).not.toBeNull();
		const options = [...(group?.querySelectorAll("label") ?? [])].map((l) => l.textContent?.trim());
		expect(options).toEqual(["Small", "Medium", "Large"]);
		expect(radio("Medium").checked).toBe(true);
		expect(radio("Small").type).toBe("radio");
	});

	it("is not offered for a host or a terminal", () => {
		mount("host");
		expect(badgeSizeGroup()).toBeNull();
		app?.unmount();
		root.remove();
		mount("channel");
		expect(badgeSizeGroup()).toBeNull();
	});

	it("writes the size chosen to [layout], and shows the one the config holds", async () => {
		const { configStore, save } = mount("global");
		radio("Large").click();
		expect(save).toHaveBeenCalledExactlyOnceWith("layout", { hostRailBadgeSize: "large" });

		configStore.uiConfig = {
			onChannelDead: "readonly",
			layout: {
				hostRailColumns: 2,
				hostRailBadgeSize: "small",
				sidebarWidth: 200,
				transferPanelWidth: 300,
				filesColumns: "size,modified,mode,owner",
				filesSizeWidth: 52,
				filesModifiedWidth: 64,
				filesModeWidth: 70,
				filesOwnerWidth: 80,
			},
		};
		await nextTick();
		expect(radio("Small").checked).toBe(true);
		expect(radio("Small").closest("label")?.classList.contains("segmented-option--on")).toBe(true);
	});

	it("updates the radio group's accessible label and option names without changing stored values", async () => {
		const { save } = mount("global");
		const language = useDisplayLanguageStore();
		expect(badgeSizeGroup()).not.toBeNull();
		try {
			await language.choose("de");
			await nextTick();
			const group = root.querySelector('[role="radiogroup"][aria-label="Größe der Host-Symbole"]');
			const radioOptions = [...(group?.querySelectorAll("label") ?? [])];
			expect(radioOptions.map((option) => option.textContent?.trim())).toEqual([
				"Klein",
				"Mittel",
				"Groß",
			]);
			expect(radioOptions[1]?.querySelector("input")?.checked).toBe(true);
			expect(save).not.toHaveBeenCalled();
			radioOptions[2]?.querySelector("input")?.click();
			expect(save).toHaveBeenCalledExactlyOnceWith("layout", { hostRailBadgeSize: "large" });
		} finally {
			await language.choose("system");
		}
	});
});

// Appearance › Keyboard › Show key hints (#639): the window's keys, so global only.
describe("Appearance › Keyboard › Show key hints", () => {
	function keyHintsSwitch(): HTMLInputElement | null {
		const row = [...root.querySelectorAll(".setting-row")].find(
			(r) => r.querySelector(".setting-label")?.textContent === "Show key hints",
		);
		return row?.querySelector<HTMLInputElement>('input[role="switch"]') ?? null;
	}

	it("is offered at global scope, on by default", () => {
		mount("global");
		expect(keyHintsSwitch()?.checked).toBe(true);
	});

	it("is not offered for a host or a terminal", () => {
		mount("host");
		expect(keyHintsSwitch()).toBeNull();
		app?.unmount();
		root.remove();
		mount("channel");
		expect(keyHintsSwitch()).toBeNull();
	});

	it("writes [keyboard] key_hints, and shows what the config holds", async () => {
		const { configStore, save } = mount("global");
		keyHintsSwitch()?.click();
		expect(save).toHaveBeenCalledExactlyOnceWith("keyboard", { keyHints: false });

		configStore.uiConfig = { onChannelDead: "readonly", keyboard: { keyHints: false } };
		await nextTick();
		expect(keyHintsSwitch()?.checked).toBe(false);
	});
});

// Appearance › Settings › Settings open (#1390): one window's dialog, so global only.
describe("Appearance › Settings open", () => {
	function placement(label: string): HTMLInputElement | null {
		const group = root.querySelector('[role="radiogroup"][aria-label="Settings open"]');
		const option = [...(group?.querySelectorAll("label") ?? [])].find(
			(l) => l.textContent?.trim() === label,
		);
		return option?.querySelector("input") ?? null;
	}

	it("is offered at global scope, on the right by default", () => {
		mount("global");
		expect(placement("On the right")?.checked).toBe(true);
		expect(placement("In the centre")?.checked).toBe(false);
	});

	it("is not offered for a host or a terminal", () => {
		mount("host");
		expect(placement("In the centre")).toBeNull();
	});

	it("applies the choice at once and saves it with the appearance", async () => {
		mount("global");
		placement("In the centre")?.click();
		expect(useThemeStore().appearance.settingsPlacement).toBe("centre");
		await nextTick();
		expect(placement("In the centre")?.checked).toBe(true);
		const writes = mocks.hubFetch.mock.calls.filter(([, init]) => init?.method === "PUT");
		expect(writes.map(([url, init]) => [new URL(url, "http://x").pathname, init?.body])).toEqual([
			["/api/config/appearance", '{"settingsPlacement":"centre"}'],
		]);
	});

	it("previews a hovered theme in the centre too, and restores the one in force", async () => {
		vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
			run(0);
			return 1;
		});
		mount("global");
		const themes = useThemeStore();
		themes.availableThemes = [BUNDLED_THEMES["one-half-dark"]!, BUNDLED_THEMES["solarized-light"]!];
		themes.initialize();
		themes.appearance = { ...themes.appearance, settingsPlacement: "centre" };
		await nextTick();
		const background = () => document.documentElement.style.getPropertyValue("--nt-bg");
		const before = background();
		const card = [...root.querySelectorAll<HTMLElement>(".theme-card")].find((c) =>
			c.textContent?.includes("solarized-light"),
		);
		card?.dispatchEvent(new MouseEvent("mouseenter"));
		expect(background()).toBe("#fdf6e3");
		card?.dispatchEvent(new MouseEvent("mouseleave"));
		expect(background()).toBe(before);
		vi.unstubAllGlobals();
		document.documentElement.removeAttribute("style");
	});
});
