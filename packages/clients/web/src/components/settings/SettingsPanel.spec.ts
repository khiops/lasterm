/**
 * Settings from the keyboard (#637): the keyboard lands on the current category when the panel
 * opens and goes back where it was when it closes; ↑ and ↓ walk the menu, → or Enter go into the
 * detail, Esc comes back, Esc in the menu closes; F6 moves between the menu, the detail and the
 * close button; Tab stays inside; the scope tabs are a tablist. What Tab goes through between
 * those is the browser's: SettingsPanel.browser.spec.ts.
 *
 * The panel is mounted with its real stores. Each category but Keybindings and Confirmations
 * is stood in for by what Settings › Tabs begins with — a row whose control is a switch — then a
 * button and a text field, so that the detail has controls without the hub's data.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useChannelsStore } from "../../stores/channels.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useSettingsStore } from "../../stores/settings.js";
import { useThemeStore } from "../../stores/theme.js";
import { useToastStore } from "../../stores/toast.js";
import SettingsPanel from "./SettingsPanel.vue";

/** A category: a row with a real switch, as Settings › Tabs begins, then a button and a text field. */
const stubCategory = vi.hoisted(() => async () => {
	const { defineComponent, h: render } = await import("vue");
	const SettingRow = (await import("./SettingRow.vue")).default;
	const SettingControl = (await import("./SettingControl.vue")).default;
	return {
		default: defineComponent({
			inheritAttrs: false,
			setup: () => () =>
				render("div", { class: "stub-detail" }, [
					render(SettingRow, { label: "Close Button", scope: "global", isOverridden: true }, () =>
						render(SettingControl, { type: "toggle", modelValue: true }),
					),
					render("button", { class: "stub-button", type: "button" }, "A button"),
					render("input", { class: "stub-input", type: "text" }),
				]),
		}),
	};
});

vi.mock("./categories/SchemaCategory.vue", stubCategory);
vi.mock("./categories/AppearanceCategory.vue", stubCategory);
vi.mock("./categories/WallpaperCategory.vue", stubCategory);
vi.mock("./categories/EnvironmentCategory.vue", stubCategory);
vi.mock("./categories/FileTransferCategory.vue", stubCategory);
vi.mock("./categories/ElevationCategory.vue", stubCategory);
vi.mock("./categories/AgentManagerCategory.vue", stubCategory);
vi.mock("./categories/DesktopCategory.vue", stubCategory);
vi.mock("./categories/LogsCategory.vue", async () => {
	const { h: render } = await import("vue");
	return { default: () => render("p", { class: "stub-logs" }, "The Logs page") };
});
vi.mock("./ProfilesSettings.vue", stubCategory);

let app: App | null = null;
let root: HTMLElement;
let opener: HTMLButtonElement;
const visible = ref(false);

function mountPanel(options: { category?: string; hostAndChannel?: boolean } = {}) {
	const settingsStore = useSettingsStore();
	vi.spyOn(settingsStore, "loadCascade").mockResolvedValue();
	settingsStore.activeCategory = options.category ?? "terminal";
	settingsStore.activeScope = "global";
	if (options.hostAndChannel === true) {
		useHostsStore().selectedHostId = "h1";
		useChannelsStore().selectedChannelId = "c1";
	}
	const close = vi.fn(() => {
		visible.value = false;
	});
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(SettingsPanel, { visible: visible.value, onClose: close }) });
	app.use(pinia);
	app.mount(root);
	return { settingsStore, close };
}

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
	localStorage.clear();
	pinia = createPinia();
	setActivePinia(pinia);
	visible.value = false;
	// Where the keyboard was before Settings opened: a terminal, say.
	opener = document.createElement("button");
	opener.className = "opener";
	document.body.appendChild(opener);
	opener.focus();
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.documentElement.removeAttribute("style");
	document.documentElement.lang = "en";
});

async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) await nextTick();
}

async function open(): Promise<void> {
	visible.value = true;
	await settle();
}

function el(selector: string): HTMLElement {
	const found = document.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`nothing matches ${selector}`);
	return found;
}

const menuItem = (id: string): HTMLElement => el(`.category-nav [data-category-id="${id}"]`);

/** The switch that begins the stand-in category, as Close Button begins Settings › Tabs. */
const SWITCH = '.stub-detail input[role="switch"]';

/** Press a key where the keyboard is, as the browser would send it. */
async function press(key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
	(document.activeElement ?? document.body).dispatchEvent(event);
	await settle();
	return event;
}

describe("Settings: opening and closing", () => {
	it("puts the keyboard on the current category when it opens, and gives it back when it closes", async () => {
		const { close } = mountPanel({ category: "terminal" });
		expect(document.activeElement).toBe(opener);
		await open();
		expect(document.activeElement).toBe(menuItem("terminal"));
		await press("Escape");
		expect(close).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(opener);
	});
});

describe("Settings: the Logs page (#1339)", () => {
	it("opens from its place in the menu, after Confirmations", async () => {
		mountPanel({ category: "confirmations" });
		await open();
		await press("ArrowDown");
		expect(document.activeElement).toBe(menuItem("logs"));
		expect(menuItem("logs").textContent?.trim()).toBe("Logs");
		expect(el(".settings-content").textContent?.trim()).toBe("The Logs page");
	});
});

describe("Settings: the display language", () => {
	it("waits for the saved desktop language before mounting when the first reply is slow", async () => {
		vi.useFakeTimers();
		const saved = {
			document: 2,
			revision: 1,
			preference: "fr",
			locale: "fr",
			formatLocale: "fr-FR",
		};
		const invoke = vi
			.fn()
			.mockImplementationOnce(
				() => new Promise((resolve) => setTimeout(() => resolve(saved), 2501)),
			);
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		let mountedLocale: string | null = null;
		const startup = useDisplayLanguageStore(pinia)
			.initialize()
			.then(() => {
				mountedLocale = document.documentElement.lang;
				mountPanel({ category: "appearance" });
			});
		await vi.dynamicImportSettled();
		await vi.advanceTimersByTimeAsync(2500);
		expect(mountedLocale).toBeNull();

		await vi.advanceTimersByTimeAsync(1);
		await startup;
		expect(mountedLocale).toBe("fr");
		await open();
		const selector = el("#display-language") as HTMLSelectElement;
		expect(selector.disabled).toBe(false);
		expect(selector.value).toBe("fr");
		expect(el(".settings-panel").getAttribute("aria-label")).toBe("Paramètres");
		expect(document.documentElement.lang).toBe("fr");
		expect(invoke.mock.calls.map(([command]) => command)).toEqual(["get_display_language"]);
	});

	it("changes the existing settings content while the local preference is available during hub loading", async () => {
		const { settingsStore } = mountPanel({ category: "appearance" });
		settingsStore.loading = true;
		await open();
		const selector = el("#display-language") as HTMLSelectElement;
		const panel = el(".settings-panel");
		expect([...selector.options].map((option) => option.value)).toEqual([
			"system",
			"en-US",
			"fr",
			"es",
			"de",
			"pt-BR",
			"zh-Hans",
			"ja",
		]);
		expect(selector.querySelector('option[value="ja"]')?.getAttribute("lang")).toBe("ja");
		selector.value = "fr";
		selector.dispatchEvent(new Event("change", { bubbles: true }));
		await settle();
		expect(el(".settings-panel")).toBe(panel);
		expect(el("#display-language")).toBe(selector);
		expect(panel.getAttribute("aria-label")).toBe("Paramètres");
		expect(document.documentElement.lang).toBe("fr");
		expect(selector.value).toBe("fr");

		const reloaded = useDisplayLanguageStore(createPinia());
		await reloaded.initialize();
		expect(reloaded.preference).toBe("fr");
		expect(reloaded.locale).toBe("fr");
	});
});

describe("Settings: the menu", () => {
	it("gives Tab to the current category only", async () => {
		mountPanel({ category: "tabs" });
		await open();
		const stops = [...document.querySelectorAll('.category-nav [tabindex="0"]')];
		expect(stops.map((item) => item.getAttribute("data-category-id"))).toEqual(["tabs"]);
		expect(menuItem("tabs").getAttribute("aria-current")).toBe("page");
	});

	it.each(["right", "centre"] as const)(
		"moves with ↑ and ↓ over the headings, showing each category, and goes to its ends with Home and End: %s",
		async (placement) => {
			const { settingsStore } = mountPanel({ category: "terminal", hostAndChannel: true });
			const themes = useThemeStore();
			themes.appearance = { ...themes.appearance, settingsPlacement: placement };
			await open();
			await press("ArrowDown");
			expect(settingsStore.activeCategory).toBe("profiles");
			expect(document.activeElement).toBe(menuItem("profiles"));
			await press("ArrowUp");
			await press("ArrowUp");
			expect(settingsStore.activeCategory).toBe("panes");
			expect(document.activeElement).toBe(menuItem("panes"));
			await press("ArrowDown");
			expect(document.activeElement).toBe(menuItem("terminal"));
			await press("End");
			expect(settingsStore.activeCategory).toBe("logs");
			expect(document.activeElement).toBe(menuItem("logs"));
			await press("Home");
			expect(settingsStore.activeCategory).toBe("appearance");
			expect(document.activeElement).toBe(menuItem("appearance"));
			// A host has no Logs page: File transfer is its last.
			settingsStore.activeScope = "host";
			await settle();
			await press("End");
			expect(document.activeElement).toBe(menuItem("transfer"));
		},
	);

	it("lists the desktop application's eighteen pages, in their order (#1378)", async () => {
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn(async () => null) });
		mountPanel({ category: "terminal" });
		await open();
		await vi.waitFor(() => expect(document.querySelector(".category-nav")).not.toBeNull());
		expect(
			[...document.querySelectorAll('.category-nav [role="group"]')].map((group) =>
				[...group.querySelectorAll("button")].map((page) => page.dataset.categoryId),
			),
		).toEqual([
			["appearance", "wallpaper", "tabs", "panes"],
			["terminal", "profiles", "environment", "channels", "search", "keybindings"],
			["transfer", "agents", "elevation"],
			["startup", "desktop", "devices", "confirmations", "logs"],
		]);
		expect(
			[...document.querySelectorAll(".category-nav button")].map((page) =>
				page.textContent?.trim(),
			),
		).toEqual([
			"Appearance",
			"Wallpaper",
			"Tabs",
			"Panes",
			"Terminal",
			"Profiles",
			"Environment",
			"Channels",
			"Search",
			"Keybindings",
			"File transfer",
			"Agents",
			"Elevation",
			"Startup",
			"Desktop",
			"Devices",
			"Confirmations",
			"Logs",
		]);
	});

	it("opens the Devices page from the menu, in a browser too (#96)", async () => {
		mountPanel({ category: "terminal" });
		await open();
		document.querySelector<HTMLElement>('[data-category-id="devices"]')?.click();
		await vi.waitFor(() =>
			expect(document.querySelector(".devices-category h3")?.textContent).toBe("Devices"),
		);
	});

	/** The names of the groups a screen reader gives, with how many pages each holds. */
	const named = () =>
		[...document.querySelectorAll('.category-nav [role="group"]')].map((group) => [
			document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent?.trim(),
			group.querySelectorAll("button").length,
		]);

	it("names each group of pages by its heading, and has none without a page (#1378)", async () => {
		const { settingsStore } = mountPanel({ category: "terminal", hostAndChannel: true });
		await open();
		// The Desktop page is the app's only: sixteen here.
		expect(named()).toEqual([
			["Display", 4],
			["Terminal", 6],
			["Hosts", 3],
			["Application", 4],
		]);
		settingsStore.activeScope = "host";
		await settle();
		expect(named()).toEqual([
			["Display", 2],
			["Terminal", 3],
			["Hosts", 1],
		]);
		expect(document.querySelectorAll(".category-nav h3")).toHaveLength(3);
		await useDisplayLanguageStore().choose("fr");
		await settle();
		expect(named().map(([name]) => name)).toEqual(["Affichage", "Terminal", "Hôtes"]);
	});
});

describe("Settings: Confirmations", () => {
	it("show, when opened again, what was chosen before (#1378)", async () => {
		localStorage.setItem("lasterm:skipConfirmCloseAll", "true");
		mountPanel({ category: "confirmations" });
		await open();
		const switches = [
			...document.querySelectorAll<HTMLInputElement>('.settings-content input[role="switch"]'),
		];
		expect(switches.map((input) => input.checked)).toEqual([true, false, true]);
		// Named by their label alone.
		for (const input of switches)
			expect([
				input.labels?.length,
				input.getAttribute("aria-label"),
				input.getAttribute("aria-labelledby"),
			]).toEqual([1, null, null]);
	});

	it("are switches named by their label, which keep what is chosen (#1378)", async () => {
		mountPanel({ category: "confirmations" });
		await open();
		const switches = () => [
			...document.querySelectorAll<HTMLInputElement>('.settings-content input[role="switch"]'),
		];
		const label = (input: HTMLInputElement) => input.closest("label") as HTMLLabelElement;
		expect(switches().map((input) => input.checked)).toEqual([true, true, true]);
		expect(
			switches().map((input) =>
				label(input).querySelector(".confirmation-label")?.textContent?.trim(),
			),
		).toEqual([
			"Ask before killing a terminal",
			"Ask before closing every tab",
			"Ask before closing the other tabs",
		]);
		const stored = () =>
			["ConfirmKill", "ConfirmCloseAll", "ConfirmCloseOthers"].map((key) =>
				localStorage.getItem(`lasterm:skip${key}`),
			);
		for (const i of [0, 1, 2]) {
			// The whole row turns it, as before, and it alone.
			label(switches()[i] as HTMLInputElement).click();
			await settle();
			expect(switches().map((input) => input.checked)).toEqual([0, 1, 2].map((at) => at !== i));
			expect(stored()).toEqual([0, 1, 2].map((at) => (at === i ? "true" : null)));
			label(switches()[i] as HTMLInputElement).click();
			await settle();
			expect(switches()[i]?.checked).toBe(true);
			expect(stored()).toEqual([null, null, null]);
		}
	});
});

describe("Settings: the menu and the detail", () => {
	// Settings › Tabs: Enter from the menu passed over its first row's switch (#637).
	it("goes onto a switch that begins the detail, on Enter from the menu", async () => {
		mountPanel({ category: "tabs" });
		await open();
		await press("Enter");
		expect(document.activeElement).toBe(el(SWITCH));
		expect(el(SWITCH).getAttribute("role")).toBe("switch");
	});

	it("goes into the detail with → or Enter, onto its first control, and back with Esc", async () => {
		const { close } = mountPanel({ category: "terminal" });
		await open();
		await press("ArrowRight");
		expect(document.activeElement).toBe(el(SWITCH));
		// Esc in the detail comes back to the category, and does not close.
		await press("Escape");
		expect(document.activeElement).toBe(menuItem("terminal"));
		await press("Enter");
		expect(document.activeElement).toBe(el(SWITCH));
		el(".stub-input").focus();
		await press("Escape");
		expect(document.activeElement).toBe(menuItem("terminal"));
		expect(close).not.toHaveBeenCalled();
	});

	it("leaves Shift+Tab to the browser, from the detail's first control too (#1378)", async () => {
		mountPanel({ category: "terminal" });
		await open();
		await press("ArrowRight");
		expect(document.activeElement).toBe(el(SWITCH));
		expect((await press("Tab", { shiftKey: true })).defaultPrevented).toBe(false);
		// From a later control too.
		el(".stub-input").focus();
		expect((await press("Tab", { shiftKey: true })).defaultPrevented).toBe(false);
	});

	it("goes into a detail with no control, onto the detail itself", async () => {
		const { settingsStore } = mountPanel({ category: "terminal" });
		await open();
		// While the settings load, the detail says so and has no control.
		settingsStore.loading = true;
		await settle();
		await press("ArrowRight");
		expect(document.activeElement).toBe(el(".settings-content"));
		await press("Escape");
		expect(document.activeElement).toBe(menuItem("terminal"));
	});

	// Keybindings had no control; its link to the shortcuts overlay is one now (#639).
	it("goes onto Keybindings' link to the shortcuts overlay", async () => {
		mountPanel({ category: "keybindings" });
		await open();
		await press("ArrowRight");
		expect(document.activeElement).toBe(el(".keybindings-overlay-link"));
	});

	it("leaves an Esc that a control used to the control", async () => {
		const { close } = mountPanel({ category: "terminal" });
		await open();
		el(".stub-input").addEventListener("keydown", (event) => event.preventDefault());
		el(".stub-input").focus();
		await press("Escape");
		expect(document.activeElement).toBe(el(".stub-input"));
		expect(close).not.toHaveBeenCalled();
	});

	it.each([
		["the menu", ".category-nav [tabindex='0']"],
		["the scope tabs", ".scope-tab"],
		["the close button", ".settings-close"],
	])("closes on Esc from %s", async (_where, selector) => {
		const { close } = mountPanel({ category: "terminal" });
		await open();
		el(selector).focus();
		await press("Escape");
		expect(close).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(opener);
	});
});

describe("Settings: F6", () => {
	it("moves between the menu, the detail and the close button, both ways", async () => {
		mountPanel({ category: "terminal" });
		await open();
		await press("F6", { code: "F6" });
		expect(document.activeElement).toBe(el(SWITCH));
		await press("F6", { code: "F6" });
		expect(document.activeElement).toBe(el(".settings-close"));
		await press("F6", { code: "F6" });
		expect(document.activeElement).toBe(menuItem("terminal"));
		await press("F6", { code: "F6", shiftKey: true });
		expect(document.activeElement).toBe(el(".settings-close"));
		// Ctrl+F6 too, the zones' chord from anywhere.
		await press("F6", { code: "F6", ctrlKey: true });
		expect(document.activeElement).toBe(menuItem("terminal"));
	});

	it.each(["right", "centre"] as const)(
		"goes from About, at the menu's foot, to the page (#1378): %s",
		async (placement) => {
			mountPanel({ category: "terminal" });
			const themes = useThemeStore();
			themes.appearance = { ...themes.appearance, settingsPlacement: placement };
			await open();
			el(".settings-about-btn").focus();
			await press("F6", { code: "F6" });
			expect(document.activeElement).toBe(el(SWITCH));
		},
	);

	it("starts from the menu when the keyboard is elsewhere in the panel", async () => {
		mountPanel({ category: "terminal" });
		await open();
		el(".scope-tab").focus();
		await press("F6", { code: "F6" });
		expect(document.activeElement).toBe(menuItem("terminal"));
	});
});

describe("Settings: Tab", () => {
	it("stays inside the panel, which is modal", async () => {
		mountPanel({ category: "terminal" });
		await open();
		expect(el(".settings-panel").getAttribute("aria-modal")).toBe("true");
		el(".stub-input").focus();
		await press("Tab");
		expect(document.activeElement).toBe(el(".settings-close"));
		await press("Tab", { shiftKey: true });
		expect(document.activeElement).toBe(el(".stub-input"));
	});
});

describe("Settings: About", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const about = async () => {
		// The version it asks for is not what is read here.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
		const { close } = mountPanel();
		await open();
		el(".settings-about-btn").focus();
		el(".settings-about-btn").click();
		await settle();
		expect(el(".about-modal").contains(document.activeElement)).toBe(true);
		return close;
	};

	it("takes the keyboard, and keeps Tab inside", async () => {
		await about();
		const [cross] = document.querySelectorAll(".about-modal button");
		const last = [...document.querySelectorAll<HTMLElement>(".about-modal button")].at(-1);
		expect(document.activeElement).toBe(cross);
		await press("Tab", { shiftKey: true });
		expect(document.activeElement).toBe(last);
		await press("Tab");
		expect(document.activeElement).toBe(cross);
	});

	it.each([
		["Escape", () => press("Escape")],
		["its cross", () => el(".about-modal .dialog-frame__close").click()],
		["its Close button", () => el(".about-modal .dialog-frame__buttons button").click()],
		[
			"a press beside it",
			() => {
				const beside = el(".about-modal").parentElement as HTMLElement;
				beside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
				beside.click();
			},
		],
	])("gives the keyboard back to its button by %s, the settings still open", async (_, leave) => {
		const close = await about();
		await leave();
		await settle();
		expect(document.querySelector(".about-modal")).toBeNull();
		expect(document.activeElement).toBe(el(".settings-about-btn"));
		expect(close).not.toHaveBeenCalled();
	});
});

describe("Settings: the scope tabs", () => {
	it("are a tablist whose selected tab takes Tab", async () => {
		mountPanel({ category: "terminal", hostAndChannel: true });
		await open();
		expect(el(".scope-tabs").getAttribute("role")).toBe("tablist");
		const tabs = [...document.querySelectorAll<HTMLElement>(".scope-tab")];
		expect(tabs.map((tab) => tab.getAttribute("role"))).toEqual(["tab", "tab", "tab"]);
		expect(tabs.map((tab) => tab.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
		expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual([
			"true",
			"false",
			"false",
		]);
	});

	it("move with ← and →, selecting the scope, and go to their ends with Home and End", async () => {
		const { settingsStore } = mountPanel({ category: "terminal", hostAndChannel: true });
		await open();
		el('.scope-tab[data-scope="global"]').focus();
		await press("ArrowRight");
		expect(settingsStore.activeScope).toBe("host");
		expect(document.activeElement).toBe(el('.scope-tab[data-scope="host"]'));
		await press("ArrowRight");
		await press("ArrowRight");
		expect(settingsStore.activeScope).toBe("channel");
		await press("ArrowLeft");
		expect(settingsStore.activeScope).toBe("host");
		await press("Home");
		expect(settingsStore.activeScope).toBe("global");
		expect(document.activeElement).toBe(el('.scope-tab[data-scope="global"]'));
	});

	it("say in the display language that a host or terminal changes nothing", async () => {
		const { settingsStore } = mountPanel({ category: "terminal", hostAndChannel: true });
		await open();
		await useDisplayLanguageStore().choose("fr");
		settingsStore.cascade = { terminal: { host: {}, channel: {} } } as never;
		const texts = () => useToastStore().messages.map((toast) => toast.text);
		el('.scope-tab[data-scope="global"]').focus();
		await press("ArrowRight");
		expect(texts()).toEqual(["Aucun réglage propre à cet hôte : valeurs héritées affichées"]);
		await press("ArrowRight");
		expect(texts()).toContain("Aucun réglage propre à ce terminal : valeurs héritées affichées");
		// A notice on screen follows a change of language.
		const shown = useToastStore().messages.map((toast) => toast.id);
		await useDisplayLanguageStore().choose("de");
		expect(useToastStore().messages.map((toast) => toast.id)).toEqual(shown);
		expect(texts().every((text) => text !== "" && !text.startsWith("Aucun"))).toBe(true);
	});
});

// The files panel's gear opens File transfer at its terminal's host (#835): Settings shows that
// host and that terminal, and the sidebar keeps the ones it selects.
describe("Settings: opened at a place of its own", () => {
	function mountFromStore() {
		const settingsStore = useSettingsStore();
		const load = vi.spyOn(settingsStore, "loadCascade").mockResolvedValue();
		const hostsStore = useHostsStore();
		hostsStore.hosts = [
			{ id: "h1", label: "laptop" },
			{ id: "h2", label: "build-box" },
		] as typeof hostsStore.hosts;
		hostsStore.selectedHostId = "h1";
		useChannelsStore().selectedChannelId = "c1";
		root = document.createElement("div");
		document.body.appendChild(root);
		app = createApp({
			render: () =>
				h(SettingsPanel, {
					visible: settingsStore.panelOpen,
					onClose: () => {
						settingsStore.panelOpen = false;
					},
				}),
		});
		app.use(pinia);
		app.mount(root);
		return { settingsStore, load, hostsStore };
	}

	it("shows the category, the scope, the host and the terminal given, and leaves the sidebar's", async () => {
		const { settingsStore, load, hostsStore } = mountFromStore();

		settingsStore.openAt({ category: "transfer", scope: "host", hostId: "h2", channelId: null });
		await settle();

		expect(load).toHaveBeenCalledExactlyOnceWith("h2", undefined);
		expect(settingsStore.activeCategory).toBe("transfer");
		expect(settingsStore.activeScope).toBe("host");
		expect(el(".category-nav [aria-current='page']").textContent?.trim()).toBe("File transfer");
		expect(el('.scope-tab[data-scope="host"]').textContent?.trim()).toBe("Host: build-box");
		expect(el('.scope-tab[data-scope="host"]').getAttribute("aria-selected")).toBe("true");
		expect(document.querySelector('.scope-tab[data-scope="channel"]')).toBeNull();
		// The sidebar's selection is untouched.
		expect(hostsStore.selectedHostId).toBe("h1");
		expect(useChannelsStore().selectedChannelId).toBe("c1");
	});

	it("forgets that place once closed: opened again, it shows the sidebar's", async () => {
		const { settingsStore, load } = mountFromStore();
		settingsStore.openAt({ category: "transfer", scope: "host", hostId: "h2", channelId: null });
		await settle();
		await press("Escape");
		expect(settingsStore.panelOpen).toBe(false);
		expect(settingsStore.target).toBeNull();

		load.mockClear();
		settingsStore.panelOpen = true;
		await settle();
		expect(load).toHaveBeenCalledExactlyOnceWith("h1", "c1");
		expect(el('.scope-tab[data-scope="host"]').textContent?.trim()).toBe("Host: laptop");
	});
});

// The strip at the bottom of the panel (#639): the keys that work where the keyboard is, for the
// keyboard only. Which keys each control gets is tested in utils/key-hints.spec.ts.
describe("Settings: the key hints", () => {
	/** The hints the strip shows, as they read, or null when it shows none. */
	function shownHints(): string | null {
		const strip = document.querySelector(".settings-panel .key-hint-strip");
		if (strip === null) return null;
		return [...strip.querySelectorAll(".key-hint")]
			.map((hint) => (hint.textContent ?? "").replace(/\s+/g, " ").trim())
			.join(" · ");
	}

	function click(target: HTMLElement): void {
		target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
		target.focus();
	}

	it("names the keys where the keyboard is, as it moves", async () => {
		mountPanel({ category: "terminal", hostAndChannel: true });
		// Opened from the keyboard, as Ctrl+, does.
		await press("Tab");
		await open();
		expect(shownHints()).toBe("↑↓ categories · → or Enter open · Esc close");
		await press("ArrowRight");
		expect(shownHints()).toBe("Space toggle · Esc back to the menu");
		el(".stub-input").focus();
		await settle();
		expect(shownHints()).toBe("Esc back to the menu");
		el(".scope-tab").focus();
		await settle();
		expect(shownHints()).toBe("←→ scope · Tab into the settings");
		el(".settings-close").focus();
		await settle();
		expect(shownHints()).toBe("Esc close");
	});

	it("is hidden from screen readers, which name each control themselves", async () => {
		mountPanel({ category: "terminal" });
		await press("Tab");
		await open();
		expect(el(".settings-panel .key-hint-strip").getAttribute("aria-hidden")).toBe("true");
	});

	it("shows nothing for a click, and comes back with a key", async () => {
		mountPanel({ category: "terminal" });
		// Opened with the mouse: the keyboard is on the menu, but nobody is using it.
		click(opener);
		await open();
		expect(document.activeElement).toBe(menuItem("terminal"));
		expect(shownHints()).toBeNull();
		await press("ArrowRight");
		expect(shownHints()).toBe("Space toggle · Esc back to the menu");
		click(el(".stub-button"));
		await settle();
		expect(shownHints()).toBeNull();
	});

	it("shows nothing when Appearance turns the key hints off", async () => {
		mountPanel({ category: "terminal" });
		const configStore = useConfigStore();
		configStore.uiConfig = { onChannelDead: "readonly", keyboard: { keyHints: false } };
		await press("Tab");
		await open();
		expect(document.activeElement).toBe(menuItem("terminal"));
		expect(shownHints()).toBeNull();
		configStore.uiConfig = { onChannelDead: "readonly", keyboard: { keyHints: true } };
		await settle();
		expect(shownHints()).toBe("↑↓ categories · → or Enter open · Esc close");
	});
});

// Settings open on the right or in the centre (#1390): a place only, so nothing is remounted and
// the keyboard behaves as on the right. The geometry is settingsPlacement.browser.spec.ts.
describe("Settings: in the centre", () => {
	function place(settingsPlacement: "right" | "centre"): void {
		const themes = useThemeStore();
		themes.appearance = { ...themes.appearance, settingsPlacement };
	}
	const centred = () => el(".settings-overlay").classList.contains("settings-overlay--centre");

	it("opens on the right without a stored choice", async () => {
		mountPanel();
		await open();
		expect(centred()).toBe(false);
	});

	it("moves the open settings at once, keeping the page, the focus and a typed value", async () => {
		const { settingsStore } = mountPanel({ category: "terminal" });
		await open();
		const panel = el(".settings-panel");
		const input = el(".stub-input") as HTMLInputElement;
		input.value = "half typed";
		input.focus();
		place("centre");
		await settle();
		expect(centred()).toBe(true);
		expect([...document.querySelectorAll(".settings-panel")]).toEqual([panel]);
		expect(document.activeElement).toBe(input);
		expect(input.value).toBe("half typed");
		expect(settingsStore.activeCategory).toBe("terminal");
	});

	it.each(["right", "centre"] as const)(
		"closes with Escape and with a click outside, and gives the keyboard back: %s",
		async (placement) => {
			place(placement);
			const { close } = mountPanel();
			await open();
			await press("Escape");
			expect(close).toHaveBeenCalledOnce();
			expect(document.activeElement).toBe(opener);
			await open();
			el(".settings-overlay").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			await settle();
			expect(close).toHaveBeenCalledTimes(2);
			expect(document.activeElement).toBe(opener);
		},
	);

	it("comes back from the detail to the menu with Escape", async () => {
		place("centre");
		const { close } = mountPanel({ category: "terminal" });
		await open();
		el(".stub-input").focus();
		await press("Escape");
		expect(document.activeElement).toBe(menuItem("terminal"));
		expect(close).not.toHaveBeenCalled();
	});

	it("goes round inside it with Tab and Shift+Tab", async () => {
		place("centre");
		mountPanel();
		await open();
		el(".stub-input").focus();
		await press("Tab");
		expect(document.activeElement).toBe(el(".settings-close"));
		await press("Tab", { shiftKey: true });
		expect(document.activeElement).toBe(el(".stub-input"));
	});
});
