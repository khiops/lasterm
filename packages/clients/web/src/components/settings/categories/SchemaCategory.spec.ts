/**
 * Settings › File transfer (#835), mounted with the real settings store and
 * the real schema rows: the upload keys at each scope they apply to, with the
 * override's mark and the inheritance of other categories, and the files panel's
 * keys globally.
 */
import {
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, nextTick } from "vue";
import { useConfigStore } from "../../../stores/config.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { type Scope, useSettingsStore } from "../../../stores/settings.js";
import SchemaCategory from "./SchemaCategory.vue";

let app: App | null = null;
let root: HTMLElement;

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.documentElement.removeAttribute("lang");
	localStorage.removeItem("lasterm:display-language");
});

/** A cascade where the host overrides one upload key. */
function cascade(): CascadeResponse {
	const host: Partial<TerminalProfile> = { transferOnConflict: "replace" };
	const ui = {
		transfer: { ...DEFAULT_TRANSFER_CONFIG },
	} as unknown as UiConfig;
	return {
		terminal: {
			defaults: DEFAULT_PROFILE,
			global: {},
			host,
			channel: {},
			resolved: deepMerge<TerminalProfile>(DEFAULT_PROFILE, host),
		},
		ui: {
			defaults: ui,
			global: {},
			resolved: ui,
		},
		appearance: DEFAULT_APPEARANCE,
		elevation: DEFAULT_ELEVATION_CONFIG,
		ssh: DEFAULT_SSH_CONFIG,
	};
}

/** With `real`, the store applies an update itself, as it does before the hub answers. */
function mount(
	scope: Scope,
	{
		real = false,
		category = "transfer",
		host = {} as Partial<TerminalProfile>,
		global = {} as Partial<TerminalProfile>,
	} = {},
) {
	const pinia = createPinia();
	setActivePinia(pinia);
	const settingsStore = useSettingsStore();
	const shown = cascade();
	Object.assign(shown.terminal.host ?? {}, host);
	Object.assign(shown.terminal.global, global);
	settingsStore.cascade = shown;
	const update = vi.spyOn(settingsStore, "updateSetting");
	// The real one saves after a delay, which can end after the file and its page.
	if (real) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	else update.mockResolvedValue();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(SchemaCategory, { category, scope, hostName: "build-box" });
	app.use(pinia);
	app.mount(root);
	return { settingsStore, update };
}

function labels(): string[] {
	return [...root.querySelectorAll(".setting-label")].map((el) => el.textContent?.trim() ?? "");
}

function headings(): string[] {
	return [...root.querySelectorAll("h3")].map((el) => el.firstChild?.textContent?.trim() ?? "");
}

function row(label: string): HTMLElement {
	const found = [...root.querySelectorAll<HTMLElement>(".setting-row")].find(
		(el) => el.querySelector(".setting-label")?.textContent?.trim() === label,
	);
	if (found === undefined) throw new Error(`no row ${label}`);
	return found;
}

const UPLOADS = [
	"Files dropped on a terminal",
	"Confirm before uploading",
	"When a file already exists",
	"Upload to the shell's folder",
];
const HOST_ONLY = ["Upload folder", "Verify uploads without SFTP"];
const PANEL = [
	"Panel side",
	"Open when files are dragged in",
	"Transfers at once",
	"Show hidden files",
	"Keep unfinished downloads (days, 0 for no limit)",
];

describe("Settings › File transfer", () => {
	it("shows localized host settings and keeps the configured path and conflict value verbatim", async () => {
		const { update } = mount("host");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();

		expect(headings()).toEqual(["Envois"]);
		const conflict = row("Lorsqu’un fichier existe déjà").querySelector("select");
		expect(conflict?.selectedOptions[0]?.textContent?.trim()).toBe("Le remplacer");
		expect(conflict?.value).toBe("replace");
		const upload = row("Dossier d’envoi");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal shell expansion described by the UI
		expect(upload.querySelector(".setting-description")?.textContent).toContain("${VAR}");
		const path = upload.querySelector("input");
		if (!path) throw new Error("no upload folder");
		expect(path.placeholder).toBe("Dossier personnel");
		expect(update).not.toHaveBeenCalled();
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the user's upload path is transmitted verbatim
		const rawPath = "/srv/${VAR}";
		path.value = rawPath;
		path.dispatchEvent(new Event("input"));
		await nextTick();
		expect(update).toHaveBeenCalledExactlyOnceWith(
			"host",
			"terminal",
			"transferFallbackDir",
			rawPath,
		);
	});

	it("shows the upload keys and the panel's at global scope", () => {
		mount("global");
		expect(labels()).toEqual([...UPLOADS, ...HOST_ONLY, ...PANEL]);
		expect(headings()).toEqual(["Uploads", "Panel"]);
	});

	it("shows every upload key at host scope, with the override and what is inherited", () => {
		mount("host");
		expect(labels()).toEqual([...UPLOADS, ...HOST_ONLY]);
		expect(headings()).toEqual(["Uploads"]);

		const overridden = row("When a file already exists");
		expect(overridden.querySelector(".override-dot")).not.toBeNull();
		expect(overridden.querySelector(".visually-hidden")?.textContent?.trim()).toBe("Set here");
		expect(overridden.querySelector(".reset-button")?.textContent?.trim()).toBe("reset to global");
		expect(overridden.querySelector("select")?.value).toBe("replace");

		const inherited = row("Files dropped on a terminal");
		expect(inherited.querySelector(".override-dot")).toBeNull();
		expect(inherited.querySelector(".visually-hidden")).toBeNull();
		expect(inherited.querySelector(".setting-inherited")?.textContent).toMatch(
			/\(inherited: upload\s+— default\s*\)/,
		);
	});

	it("gives back the inherited value, and where it comes from, on reset (#1378)", async () => {
		mount("host", { real: true });
		const conflict = row("When a file already exists");
		// The control keeps its name alone: "Set here" is beside it.
		expect(conflict.querySelector(".setting-label")?.textContent?.trim()).toBe(
			"When a file already exists",
		);
		conflict.querySelector<HTMLButtonElement>(".reset-button")?.click();
		await nextTick();
		expect(conflict.querySelector("select")?.value).toBe("ask");
		expect(conflict.querySelector(".override-dot")).toBeNull();
		expect(conflict.querySelector(".reset-button")).toBeNull();
		expect(conflict.querySelector(".setting-inherited")?.textContent).toMatch(
			/\(inherited: ask .*— default\s*\)/,
		);
	});

	it.each([
		["leaves a host that inherits a deleted font as it is", {}, []],
		[
			"takes back the choice of a host whose font is deleted",
			{ fontFamily: "Hack" },
			[["host", "terminal", "fontFamily", ""]],
		],
	] as const)("%s (#1378)", async (_, host, written) => {
		const { update } = mount("host", {
			category: "terminal",
			host,
			global: { fontFamily: "Hack" },
		});
		const config = useConfigStore();
		config.fonts = [
			{
				family: "Hack",
				files: [{ url: "/public/fonts/Hack.ttf", weight: 400, style: "normal" }],
			},
		];
		vi.spyOn(config, "loadFonts").mockImplementation(async () => {
			config.fonts = [];
		});
		vi.spyOn(config, "loadSystemFonts").mockResolvedValue();
		const fetch = vi.fn(
			async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }),
		);
		vi.stubGlobal("fetch", fetch);
		const press = async (selector: string) => {
			document.querySelector<HTMLElement>(selector)?.click();
			await nextTick();
		};
		await press(".control-font-trigger");
		await press('[data-tab="imported"]');
		await press(".font-card-delete");
		await press(".font-card-confirm-btn--danger");
		await vi.waitFor(() => expect(config.loadFonts).toHaveBeenCalled());
		await nextTick();
		expect(
			fetch.mock.calls.map(
				([url, init]) => `${init?.method} ${new URL(url, "http://hub").pathname}`,
			),
		).toEqual(["DELETE /api/fonts/Hack"]);
		expect(update.mock.calls).toEqual(written);
		// The picker closes in both cases.
		expect(document.querySelector(".font-picker-dialog")).toBeNull();
	});

	it.each(["global", "host"] as const)(
		"shows what the %s scope has, not what the selected terminal sets for itself (#1378)",
		async (scope) => {
			const { settingsStore } = mount(scope);
			const next = cascade();
			next.terminal.host = {};
			next.terminal.channel = { transferOnConflict: "skip" };
			next.terminal.resolved = deepMerge<TerminalProfile>(DEFAULT_PROFILE, next.terminal.channel);
			settingsStore.cascade = next;
			await nextTick();
			expect(row("When a file already exists").querySelector("select")?.value).toBe("ask");
		},
	);

	it("leaves the host's keys out at a terminal's scope", () => {
		mount("channel");
		expect(labels()).toEqual([...UPLOADS]);
		expect(
			row("When a file already exists").querySelector(".setting-inherited")?.textContent,
		).toMatch(/\(inherited: replace\s+— from Host: build-box\s*\)/);
	});

	it("writes an upload key at the scope shown, and a panel key globally", async () => {
		const { update } = mount("host");
		const select = row("When a file already exists").querySelector("select");
		if (select === null) throw new Error("no select");
		select.value = "skip";
		select.dispatchEvent(new Event("change"));
		await nextTick();
		expect(update).toHaveBeenLastCalledWith("host", "terminal", "transferOnConflict", "skip");

		app?.unmount();
		root.remove();
		const global = mount("global");
		const side = row("Panel side").querySelector("select");
		if (side === null) throw new Error("no select");
		side.value = "left";
		side.dispatchEvent(new Event("change"));
		await nextTick();
		expect(global.update).toHaveBeenLastCalledWith("global", "ui", "transfer.panelSide", "left");
	});

	it("keep unfinished downloads: 0 days is saved and read back as 0", async () => {
		const { settingsStore, update } = mount("global");
		const days = () =>
			row("Keep unfinished downloads (days, 0 for no limit)").querySelector(
				"input",
			) as HTMLInputElement;
		expect(days().value).toBe("7");
		days().value = "0";
		days().dispatchEvent(new Event("change"));
		expect(update).toHaveBeenLastCalledWith(
			"global",
			"ui",
			"transfer.keepUnfinishedDownloadsDays",
			0,
		);
		const saved = cascade();
		const kept = {
			transfer: { ...DEFAULT_TRANSFER_CONFIG, keepUnfinishedDownloadsDays: 0 },
		} as unknown as UiConfig;
		settingsStore.cascade = { ...saved, ui: { ...saved.ui, global: kept, resolved: kept } };
		await nextTick();
		expect(days().value).toBe("0");
	});

	it("keep unfinished downloads: a number being typed, an empty or a refused one is not saved", async () => {
		const { update } = mount("global");
		const days = row("Keep unfinished downloads (days, 0 for no limit)").querySelector(
			"input",
		) as HTMLInputElement;
		// On the way to 30.
		days.value = "3";
		days.dispatchEvent(new Event("input"));
		expect(update).not.toHaveBeenCalled();
		for (const refused of ["", "366", "1.5"]) {
			days.value = refused;
			days.dispatchEvent(new Event("change"));
			expect(update).not.toHaveBeenCalled();
			expect(days.value).toBe("7");
		}
	});
});
