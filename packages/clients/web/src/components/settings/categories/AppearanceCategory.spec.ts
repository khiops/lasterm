/**
 * Appearance › Host rail › Badge size (#623): one rail for every host, so the
 * setting is global and offered nowhere else.
 */
import { BUNDLED_THEMES, type LastermTheme } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, nextTick } from "vue";
import { useConfigStore } from "../../../stores/config.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { type Scope, useSettingsStore } from "../../../stores/settings.js";
import { useThemeStore } from "../../../stores/theme.js";
import { hubFetch } from "../../../utils/hub-fetch.js";
import SettingsPanel from "../SettingsPanel.vue";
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
		expect(radio("Medium").checked).toBe(false);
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
	// A chosen language stays in the storage.
	afterEach(() => localStorage.clear());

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
		const row = placement("On the right")?.closest(".setting-row");
		expect(row?.querySelector(".setting-label")?.textContent).toBe("Settings open");
	});

	it.each(["host", "channel"] as const)("is not offered at %s scope", (scope) => {
		mount(scope);
		expect(root.querySelector('input[name="settings-placement"]')).toBeNull();
	});

	it("applies the choice at once and saves it with the appearance", async () => {
		mount("global");
		placement("In the centre")?.click();
		expect(useThemeStore().appearance.settingsPlacement).toBe("centre");
		await nextTick();
		expect(placement("In the centre")?.checked).toBe(true);
		placement("On the right")?.click();
		await vi.waitFor(() =>
			expect(
				mocks.hubFetch.mock.calls
					.filter(([, init]) => init?.method === "PUT")
					.map(([url, init]) => [new URL(url, "http://x").pathname, init?.body]),
			).toEqual([
				["/api/config/appearance", '{"settingsPlacement":"centre"}'],
				["/api/config/appearance", '{"settingsPlacement":"right"}'],
			]),
		);
	});

	it.each([
		["fr", "Ouverture des paramètres", "À droite", "Au centre"],
		["es", "Apertura de la configuración", "A la derecha", "En el centro"],
		["de", "Einstellungen öffnen sich", "Rechts", "In der Mitte"],
		["pt-BR", "Abertura das configurações", "À direita", "No centro"],
		["zh-Hans", "设置打开位置", "右侧", "居中"],
		["ja", "設定を開く位置", "右側", "中央"],
	] as const)("names the choice in %s", async (locale, group, right, centre) => {
		localStorage.clear();
		mount("global");
		await useDisplayLanguageStore().choose(locale);
		await nextTick();
		const choice = root
			.querySelector('input[name="settings-placement"]')
			?.closest('[role="radiogroup"]');
		expect(choice?.getAttribute("aria-label")).toBe(group);
		expect(choice?.closest(".setting-row")?.querySelector(".setting-label")?.textContent).toBe(
			group,
		);
		expect(
			[...(choice?.querySelectorAll("label") ?? [])].map((l) => l.textContent?.trim()),
		).toEqual([right, centre]);
	});
});

// The draft of the theme editor is a preview: leaving the editor brings back the theme in force,
// the own theme of the terminal in front included (#1382).
describe("Appearance › Theme editor", () => {
	const ground = () => document.documentElement.style.getPropertyValue("--nt-bg");

	/** The editor open on a new theme, over a terminal in Nord and the global Mocha. */
	async function openEditor() {
		mount("global");
		const theme = useThemeStore();
		theme.availableThemes = Object.values(BUNDLED_THEMES);
		theme.initialize();
		theme.setScopeOverride(BUNDLED_THEMES.nord!);
		await nextTick();
		root.querySelector<HTMLElement>(".theme-picker-btn")?.click();
		await vi.waitFor(() => expect(root.querySelector(".theme-editor")).not.toBeNull());
		const base = root.querySelector<HTMLSelectElement>("#te-based-on")!;
		base.value = "dracula";
		base.dispatchEvent(new Event("change"));
		await vi.waitFor(() => expect(ground()).toBe("#282a36"));
		return theme;
	}

	it("shows its draft, and the terminal's own theme again once closed", async () => {
		await openEditor();

		root.querySelector<HTMLElement>(".theme-editor-close")?.click();

		await vi.waitFor(() => expect(ground()).toBe("#2e3440"));
	});

	it("keeps its draft on screen when the global theme changes meanwhile", async () => {
		const theme = await openEditor();

		theme.setGlobalTheme(BUNDLED_THEMES["one-half-light"]!);

		expect(ground()).toBe("#282a36");
	});
});

// An edit is saved under the name typed: another theme that bears it is only replaced on a yes (#1452).
describe("Appearance › Theme editor › the name of another theme", () => {
	const own = (name: string, author: string): LastermTheme => ({
		...BUNDLED_THEMES.nord!,
		name,
		author,
	});
	const question = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
	const field = (id: string) => root.querySelector<HTMLInputElement>(id)!;
	const saveButton = () => root.querySelector<HTMLButtonElement>(".theme-editor-btn--primary")!;
	/** Each theme sent to the hub: where, its name, its author and its red. */
	const sent = () =>
		mocks.hubFetch.mock.calls
			.filter(([, init]) => init?.method !== "GET" && init?.method !== undefined)
			.map(([url, init]) => {
				const { name, author, colors } = JSON.parse(String(init?.body)) as LastermTheme;
				return [init?.method, new URL(url, "https://hub.test").pathname, name, author, colors.red];
			});
	const red = () => field('[aria-label="Red hex color"]');

	function type(id: string, text: string) {
		field(id).value = text;
		field(id).dispatchEvent(new Event("input"));
		field(id).dispatchEvent(new Event("change"));
	}

	/**
	 * The theme "mine" open in the editor beside "model", with a new author, a new red and `name`
	 * typed. The window's list of themes lacks "model": it was read before that one was made.
	 */
	async function editMineAs(name: string, show: () => void = () => void mount("global")) {
		const themes = [...Object.values(BUNDLED_THEMES), own("mine", "me"), own("model", "someone")];
		mocks.hubFetch.mockImplementation(async (url, init) => {
			if (init?.body !== undefined) return Response.json({ name });
			const path = new URL(url, "https://hub.test").pathname;
			if (path === "/api/themes") return Response.json(themes.filter((t) => t.name !== "model"));
			const theme = themes.find((t) => path === `/api/themes/${t.name}`);
			return theme ? Response.json(theme) : new Response("{}", { status: 404 });
		});
		show();
		vi.spyOn(useThemeStore(), "setTheme").mockResolvedValue();
		await vi.waitFor(() => expect(root.querySelector('[aria-label="Edit mine"]')).not.toBeNull());
		root.querySelector<HTMLElement>('[aria-label="Edit mine"]')?.click();
		await vi.waitFor(() => expect(root.querySelector(".theme-editor")).not.toBeNull());
		type("#te-author", "edited");
		type('[aria-label="Red hex color"]', "#aa0000");
		type("#te-name", name);
		await nextTick();
	}

	afterEach(() => {
		mocks.hubFetch.mockReset();
		mocks.hubFetch.mockImplementation(async () => new Response("[]", { status: 404 }));
	});

	it("asks before replacing it, and goes back to the draft as it was on Cancel", async () => {
		await editMineAs("model");
		saveButton().click();
		await vi.waitFor(() => expect(question()).not.toBeNull());
		expect(question()?.querySelector(".confirm-message")?.textContent).toBe(
			'A theme named "model" already exists. Replace it?',
		);
		expect(
			[...question()!.querySelectorAll("button")].map((button) => button.textContent?.trim()),
		).toEqual(["Cancel", "Replace"]);

		question()?.querySelector<HTMLElement>(".confirm-cancel")?.click();
		await vi.waitFor(() => expect(question()).toBeNull());
		expect(field("#te-name").value).toBe("model");
		expect(field("#te-author").value).toBe("edited");
		expect(red().value).toBe("#aa0000");
		expect(sent()).toEqual([]);
	});

	it("replaces it once told to", async () => {
		await editMineAs("model");
		saveButton().click();
		await vi.waitFor(() => expect(question()).not.toBeNull());
		question()?.querySelector<HTMLElement>(".btn-danger")?.click();

		await vi.waitFor(() => expect(root.querySelector(".theme-editor")).toBeNull());
		expect(question()).toBeNull();
		expect(sent()).toEqual([["PUT", "/api/themes/model", "model", "edited", "#aa0000"]]);
	});

	it.each(["mine", "brand-new"])("asks nothing to save it as %s", async (name) => {
		await editMineAs(name);
		saveButton().click();

		await vi.waitFor(() => expect(root.querySelector(".theme-editor")).toBeNull());
		expect(sent()).toEqual([["PUT", `/api/themes/${name}`, name, "edited", "#aa0000"]]);
	});

	it("refuses the name of a theme that comes with Lasterm", async () => {
		await editMineAs("dracula");

		expect(root.querySelector("#te-name-error")?.textContent).toBe(
			"This name belongs to a theme that comes with Lasterm. Choose another one.",
		);
		expect(saveButton().disabled).toBe(true);
	});

	it("leaves a new theme as it was: no name refused, nothing asked, and the hub answers", async () => {
		await editMineAs("mine");
		root.querySelector<HTMLElement>(".theme-editor-close")?.click();
		await vi.waitFor(() => expect(root.querySelector(".theme-picker-btn")).not.toBeNull());
		root.querySelector<HTMLElement>(".theme-picker-btn")?.click();
		await vi.waitFor(() => expect(root.querySelector(".theme-editor")).not.toBeNull());
		expect(field("#te-name").value).toBe("lasterm-dark");
		type("#te-name", "dracula");
		await nextTick();
		expect(root.querySelector("#te-name-error")).toBeNull();

		type("#te-name", "model");
		await nextTick();
		saveButton().click();
		await vi.waitFor(() =>
			expect(sent().map((call) => call.slice(0, 3))).toEqual([["POST", "/api/themes", "model"]]),
		);
		expect(question()).toBeNull();
	});

	it.each([
		["answers 500", async () => new Response("{}", { status: 500 }), "Save failed (500)"],
		["cannot be reached", () => Promise.reject(new Error("unreachable")), "unreachable"],
	])("saves nothing when the hub, asked about the name, %s", async (_how, answer, shown) => {
		await editMineAs("model");
		mocks.hubFetch.mockImplementation(answer);
		saveButton().click();

		await vi.waitFor(() =>
			expect(root.querySelector(".theme-editor-save-error")?.textContent).toBe(shown),
		);
		expect(question()).toBeNull();
		expect(sent()).toEqual([]);
		expect(saveButton().disabled).toBe(false);
	});

	// An answer left unread holds one of the desktop's few connections to the hub.
	it.each([
		["brand-new", 404],
		["model", 200],
	])("lets go of the hub's answer about %s, a %i", async (name, status) => {
		await editMineAs(name);
		const cancel = vi.fn();
		mocks.hubFetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status }));
		saveButton().click();

		await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
	});

	/** Save pressed for `name`, the hub's answer about it held back until the function returned. */
	async function saveHeld(name: string, status?: number) {
		await editMineAs(name);
		const hub = mocks.hubFetch.getMockImplementation()!;
		let release = () => {};
		mocks.hubFetch.mockImplementation(async (url, init) => {
			if (init?.method === "GET") await new Promise<void>((resolve) => (release = resolve));
			return status === undefined ? hub(url, init) : new Response("{}", { status });
		});
		saveButton().click();
		await nextTick();
		return async () => {
			release();
			await new Promise((resolve) => setTimeout(resolve, 20));
		};
	}

	it("saves nothing when the editor is closed before the hub answers about the name", async () => {
		const release = await saveHeld("brand-new");
		root.querySelector<HTMLElement>(".theme-editor-close")?.click();
		await release();

		expect(sent()).toEqual([]);
	});

	it.each([
		["is free", "brand-new", undefined],
		["is taken", "model", undefined],
		["cannot be told", "model", 500],
	])(
		"does nothing once another name is typed, whether the first %s",
		async (_what, name, status) => {
			const release = await saveHeld(name, status);
			type("#te-name", "other");
			await release();

			expect(saveButton().textContent?.trim()).toBe("Save");
			expect(question()).toBeNull();
			expect(root.querySelector(".theme-editor-save-error")).toBeNull();
			expect(sent()).toEqual([]);
		},
	);

	it("saves the colour chosen before the hub answers about the name", async () => {
		const release = await saveHeld("brand-new");
		type('[aria-label="Red hex color"]', "#bb0000");
		await release();
		await vi.waitFor(() =>
			expect(sent()).toEqual([["PUT", "/api/themes/brand-new", "brand-new", "edited", "#bb0000"]]),
		);
	});

	it.each([
		[
			"fr",
			"Remplacer le thème",
			"Un thème nommé « model » existe déjà. Le remplacer ?",
			"Annuler",
			"Remplacer",
		],
		[
			"es",
			"Reemplazar tema",
			"Ya existe un tema llamado «model». ¿Reemplazarlo?",
			"Cancelar",
			"Reemplazar",
		],
		[
			"de",
			"Farbschema ersetzen",
			"Ein Farbschema namens „model“ gibt es bereits. Ersetzen?",
			"Abbrechen",
			"Ersetzen",
		],
		[
			"pt-BR",
			"Substituir tema",
			"Já existe um tema chamado “model”. Substituir?",
			"Cancelar",
			"Substituir",
		],
		["zh-Hans", "替换主题", "已存在名为“model”的主题。要替换它吗？", "取消", "替换"],
		[
			"ja",
			"テーマを置き換える",
			"「model」という名前のテーマは既にあります。置き換えますか？",
			"キャンセル",
			"置き換える",
		],
	] as const)("asks in %s", async (locale, title, text, cancel, replace) => {
		await editMineAs("model");
		const language = useDisplayLanguageStore();
		try {
			await language.choose(locale);
			saveButton().click();
			await vi.waitFor(() =>
				expect(question()?.querySelector(".confirm-message")?.textContent).toBe(text),
			);
			expect(question()?.textContent).toContain(title);
			expect(
				[...question()!.querySelectorAll("button")].map((button) => button.textContent?.trim()),
			).toEqual([cancel, replace]);
		} finally {
			await language.choose("system");
		}
	});

	it("keeps the keyboard in the editor, in Settings, whatever the answer", async () => {
		await editMineAs("model", () => {
			const pinia = createPinia();
			setActivePinia(pinia);
			const settings = useSettingsStore();
			vi.spyOn(settings, "loadCascade").mockResolvedValue();
			settings.activeCategory = "appearance";
			root = document.createElement("div");
			document.body.appendChild(root);
			app = createApp(SettingsPanel, { visible: true });
			app.use(pinia);
			app.mount(root);
			root.remove();
			root = document.querySelector<HTMLElement>(".settings-panel")!;
		});
		const pressed = async (key: string) => {
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
			);
			await nextTick();
		};
		saveButton().focus();
		saveButton().click();
		await vi.waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe("Cancel"));
		await pressed("Escape");
		await vi.waitFor(() => expect(document.activeElement).toBe(saveButton()));
		expect(question()).toBeNull();
		expect(sent()).toEqual([]);

		saveButton().click();
		await vi.waitFor(() => expect(question()).not.toBeNull());
		let answer = (_response: Response) => {};
		mocks.hubFetch.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
		question()?.querySelector<HTMLElement>(".btn-danger")?.click();
		await vi.waitFor(() => expect(saveButton().disabled).toBe(true));
		await vi.waitFor(() => expect(question()).toBeNull());
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.activeElement).toBe(field("#te-name"));

		answer(new Response("{}", { status: 500 }));
		await vi.waitFor(() =>
			expect(root.querySelector(".theme-editor-save-error")?.textContent).toBe("Save failed (500)"),
		);
		expect(document.activeElement).toBe(field("#te-name"));
		expect(field("#te-name").value).toBe("model");
	});
});

describe("Appearance › Theme cards", () => {
	it("keeps the preview of the card under the pointer while the search takes others away", async () => {
		mount("global");
		const theme = useThemeStore();
		theme.availableThemes = Object.values(BUNDLED_THEMES);
		theme.initialize();
		await nextTick();
		const ground = () => document.documentElement.style.getPropertyValue("--nt-bg");
		const cards = () => [...root.querySelectorAll<HTMLElement>(".theme-card")];
		cards()
			.find((card) => card.title === "dracula")
			?.dispatchEvent(new MouseEvent("mouseenter"));
		await vi.waitFor(() => expect(ground()).toBe("#282a36"));

		const search = root.querySelector<HTMLInputElement>(".theme-picker-input")!;
		search.value = "dracula";
		search.dispatchEvent(new Event("input"));
		await vi.waitFor(() => expect(cards().map((card) => card.title)).toEqual(["dracula"]));
		// A preview starts and ends in an animation frame.
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(ground()).toBe("#282a36");

		search.value = "nord";
		search.dispatchEvent(new Event("input"));
		await vi.waitFor(() => expect(ground()).toBe("#1e1e2e"));
	});
});

describe("Appearance › Follow the system", () => {
	const PAIR = { darkTheme: "nord", lightTheme: "solarized-light" };

	/** The settings with the switch as given, the system in one mode, and the switch then clicked. */
	async function clickedSwitch(enabled: boolean, dark: boolean, pair = PAIR) {
		vi.spyOn(window, "matchMedia").mockReturnValue({
			matches: dark,
			addEventListener: () => {},
			removeEventListener: () => {},
		} as unknown as MediaQueryList);
		mount("global");
		const theme = useThemeStore();
		theme.availableThemes = Object.values(BUNDLED_THEMES);
		theme.initialize();
		// The terminal in front has a theme of its own, which is not the global one.
		theme.setScopeOverride(BUNDLED_THEMES.dracula!);
		theme.appearance = {
			...theme.appearance,
			theme: "catppuccin-mocha",
			autoSwitch: { enabled, ...pair },
		};
		await nextTick();
		vi.mocked(hubFetch).mockClear();
		const row = [...root.querySelectorAll(".setting-row")].find((r) =>
			r.textContent?.includes("Follow"),
		);
		row?.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')?.click();
		await nextTick();
		const sent = vi
			.mocked(hubFetch)
			.mock.calls.filter(([url]) => String(url).endsWith("/api/config/appearance"))
			.map(([, init]) => [init?.method, JSON.parse(String(init?.body))]);
		return { theme, sent };
	}

	// The saved theme is the one chosen before following: left alone, the next start would bring it
	// back (#1383).
	it.each([
		["dark", true, "nord"],
		["light", false, "solarized-light"],
	])(
		"keeps the theme picked for the %s mode, saved with the switch, when switched off",
		async (_mode, dark, picked) => {
			const { theme, sent } = await clickedSwitch(true, dark);
			expect(sent).toEqual([["PUT", { theme: picked, autoSwitch: { enabled: false, ...PAIR } }]]);
			expect(theme.appearance.theme).toBe(picked);
			expect(theme.currentTheme?.name).toBe(picked);
		},
	);

	it("keeps the theme shown when the one to follow no longer exists, and is switched off", async () => {
		const pair = { ...PAIR, lightTheme: "deleted" };
		const { sent } = await clickedSwitch(true, false, pair);
		expect(sent).toEqual([
			["PUT", { theme: "catppuccin-mocha", autoSwitch: { enabled: false, ...pair } }],
		]);
	});

	it("leaves the saved theme alone when switched on", async () => {
		const { theme, sent } = await clickedSwitch(false, true);
		expect(sent).toEqual([["PUT", { autoSwitch: { enabled: true, ...PAIR } }]]);
		expect(theme.appearance.theme).toBe("catppuccin-mocha");
	});
});
