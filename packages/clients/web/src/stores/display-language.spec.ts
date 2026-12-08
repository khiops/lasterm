import { createPinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { message } from "../i18n/messages.js";
import { resolveDisplayLanguage, useDisplayLanguageStore } from "./display-language.js";

const mock = vi.hoisted(() => ({ desktop: false, invoke: vi.fn() }));
vi.mock("../utils/tauri-runtime.js", () => ({ isTauriRuntime: () => mock.desktop }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));

const original = {
	document: 1,
	revision: 0,
	preference: "system",
	locale: "ja",
	formatLocale: "ja-JP",
};
const french = {
	document: 1,
	revision: 1,
	preference: "fr",
	locale: "fr",
	formatLocale: "fr-FR",
};

beforeEach(() => {
	window.localStorage.clear();
	document.documentElement.lang = "en";
	mock.desktop = false;
	mock.invoke.mockReset();
});

afterEach(() => {
	document.documentElement.lang = "en";
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("display language", () => {
	it("uses English for a missing translation and shows readable text when English is missing", () => {
		expect(message("fr", ["Open {file}", "", "", "", "", "", ""], { file: "{name}.txt" })).toBe(
			"Open {name}.txt",
		);
		expect(message("ja", ["", "", "", "", "", "", ""])).toBe("Message unavailable");
	});

	it("matches an ordered browser preference list while retaining regional formatting", () => {
		expect(resolveDisplayLanguage("system", ["it-IT", "es-MX"])).toEqual({
			locale: "es",
			formatLocale: "es-MX",
		});
		expect(resolveDisplayLanguage("system", ["zh-TW", "ja-JP"])).toEqual({
			locale: "ja",
			formatLocale: "ja-JP",
		});
		expect(resolveDisplayLanguage("system", ["zh-Hans-TW"])).toEqual({
			locale: "zh-Hans",
			formatLocale: "zh-Hans-TW",
		});
		expect(resolveDisplayLanguage("system", ["zh-Hant-CN", "zh-MY"])).toEqual({
			locale: "en-US",
			formatLocale: "en-US",
		});
		expect(resolveDisplayLanguage("system", ["pt-PT"])).toEqual({
			locale: "pt-BR",
			formatLocale: "pt-PT",
		});
		expect(resolveDisplayLanguage("fr", ["en-GB"])).toMatchObject({
			locale: "fr",
			formatLocale: "fr-FR",
		});
	});

	it("keeps the previous browser language when saving the local preference fails", async () => {
		const language = useDisplayLanguageStore(createPinia());
		await language.initialize();
		await language.choose("fr");
		vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
			throw new Error("unavailable");
		});
		await language.choose("ja");
		expect(language.preference).toBe("fr");
		expect(document.documentElement.lang).toBe("fr");
		expect(language.feedback).toBe("saveFailed");
	});

	it("reconciles an interrupted desktop reply without reissuing a write", async () => {
		mock.desktop = true;
		mock.invoke
			.mockResolvedValueOnce(original)
			.mockRejectedValueOnce(new Error("reply lost"))
			.mockResolvedValueOnce({ state: french, status: "saved" });
		const language = useDisplayLanguageStore(createPinia());
		await language.initialize();
		await language.choose("fr");
		const selection = { document: 1, revision: 0, preference: "fr" };
		expect(mock.invoke.mock.calls).toEqual([
			["get_display_language", undefined],
			["save_display_language", { selection }],
			["reconcile_display_language", { selection }],
		]);
		expect(document.documentElement.lang).toBe("fr");
		expect(language.feedback).toBeNull();
		expect(window.localStorage.length).toBe(0);

		mock.invoke.mockResolvedValueOnce({ ...french, document: 2 });
		const reloaded = useDisplayLanguageStore(createPinia());
		await reloaded.initialize();
		expect(reloaded.preference).toBe("fr");
	});

	it("retries a rejected read without repeating an outstanding one or saving early", async () => {
		vi.useFakeTimers();
		mock.desktop = true;
		let finishRead: (state: typeof french) => void = () => {};
		mock.invoke
			.mockRejectedValueOnce(new Error("desktop bridge is starting"))
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finishRead = resolve;
				}),
			)
			.mockResolvedValueOnce({ state: { ...original, revision: 2 }, status: "saved" });
		const language = useDisplayLanguageStore(createPinia());
		const mounted = vi.fn();
		const startup = language.initialize().then(mounted);
		await vi.dynamicImportSettled();
		await vi.advanceTimersByTimeAsync(20_000);
		await language.choose("ja");
		expect(mock.invoke.mock.calls.map(([command]) => command)).toEqual([
			"get_display_language",
			"get_display_language",
		]);
		expect(mounted).not.toHaveBeenCalled();
		finishRead(french);
		await startup;
		expect(language.preference).toBe("fr");
		await language.choose("system");
		expect(language.preference).toBe("system");
		expect(document.documentElement.lang).toBe("ja");
		expect(mock.invoke.mock.calls).toEqual([
			["get_display_language", undefined],
			["get_display_language", undefined],
			["save_display_language", { selection: { document: 1, revision: 1, preference: "system" } }],
		]);
	});

	it("shows only the confirmed language when a desktop write is pending or refused", async () => {
		mock.desktop = true;
		let finish: (reply: { state: typeof original; status: string }) => void = () => {};
		mock.invoke.mockResolvedValueOnce(original).mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		const language = useDisplayLanguageStore(createPinia());
		await language.initialize();
		const pending = language.choose("fr");
		await language.choose("de");
		expect(language.pending).toBe(true);
		expect(document.documentElement.lang).toBe("ja");
		finish({ state: { ...original, revision: 1 }, status: "refused" });
		await pending;
		expect(mock.invoke.mock.calls.map(([command]) => command)).toEqual([
			"get_display_language",
			"save_display_language",
		]);
		expect(language.pending).toBe(false);
		expect(language.feedback).toBe("saveFailed");
		expect(document.documentElement.lang).toBe("ja");
	});
});
