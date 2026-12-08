import { DISPLAY_LANGUAGES } from "@lasterm/shared";
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { isTauriRuntime } from "../utils/tauri-runtime.js";

export const SYSTEM_LANGUAGE = "system";
const ENGLISH = "en-US";
const PREFERENCE_KEY = "lasterm:display-language";
const IPC_TIMEOUT_MS = 2500;
const RETRY_DELAY_MS = 1000;

interface Language {
	locale: string;
	formatLocale: string;
}

interface NativeState extends Language {
	document: number;
	revision: number;
	preference: string;
}

interface Selection {
	document: number;
	revision: number;
	preference: string;
}

interface SaveReply {
	state: NativeState;
	status: "saved" | "refused" | "superseded";
}

const catalogues = new Map(DISPLAY_LANGUAGES.map((language) => [language.locale, language]));

function isPreference(value: unknown): value is string {
	return typeof value === "string" && (value === SYSTEM_LANGUAGE || catalogues.has(value));
}

function systemCatalogue(tag: Intl.Locale): string {
	switch (tag.language) {
		case "en":
			return ENGLISH;
		case "pt":
			return "pt-BR";
		case "zh":
			if (tag.script) return tag.script === "Hans" ? "zh-Hans" : "";
			return !tag.region || tag.region === "CN" || tag.region === "SG" ? "zh-Hans" : "";
		default:
			return tag.language;
	}
}

export function resolveDisplayLanguage(preference: string, preferred: readonly string[]): Language {
	const explicit = catalogues.get(preference);
	if (explicit) return explicit;
	for (const candidate of preferred) {
		try {
			const tag = new Intl.Locale(candidate);
			const catalogue = systemCatalogue(tag);
			if (catalogues.has(catalogue)) return { locale: catalogue, formatLocale: tag.baseName };
		} catch {
			// An invalid browser language is not a match. Try the next preference.
		}
	}
	return { locale: ENGLISH, formatLocale: ENGLISH };
}

async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	const { invoke } = await import("@tauri-apps/api/core");
	return invoke<T>(command, args);
}

async function withIpcTimeout<T>(request: Promise<T>): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			request,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error("Display language IPC timed out")),
					IPC_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timeout);
	}
}

function readBrowserChoice(): string {
	try {
		const choice = window.localStorage.getItem(PREFERENCE_KEY);
		return isPreference(choice) ? choice : SYSTEM_LANGUAGE;
	} catch {
		return SYSTEM_LANGUAGE;
	}
}

function isNativeState(state: NativeState): boolean {
	return (
		Number.isSafeInteger(state.document) &&
		Number.isSafeInteger(state.revision) &&
		isPreference(state.preference) &&
		catalogues.has(state.locale) &&
		typeof state.formatLocale === "string"
	);
}

export const useDisplayLanguageStore = defineStore("display-language", () => {
	const preference = ref<string | null>(isTauriRuntime() ? null : SYSTEM_LANGUAGE);
	const active = ref<Language>({ locale: ENGLISH, formatLocale: ENGLISH });
	const pending = ref(false);
	const feedback = ref<"saveFailed" | "connectionLost" | null>(null);
	let lastNativeState: NativeState | undefined;

	const locale = computed(() => active.value.locale);
	const formatLocale = computed(() => active.value.formatLocale);

	function apply(nextPreference: string, language: Language): void {
		preference.value = nextPreference;
		active.value = language;
		document.documentElement.lang = language.locale;
	}

	function applyNative(state: NativeState): void {
		if (!isNativeState(state)) throw new Error("Invalid display language reply");
		if (
			lastNativeState &&
			(state.document < lastNativeState.document ||
				(state.document === lastNativeState.document && state.revision < lastNativeState.revision))
		) {
			return;
		}
		lastNativeState = state;
		apply(state.preference, { locale: state.locale, formatLocale: state.formatLocale });
	}

	function readNative(): Promise<void> {
		// The deadline bounds the wait, while a late reply can still confirm the language.
		return withIpcTimeout(invokeNative<NativeState>("get_display_language").then(applyNative));
	}

	async function retryNativeRead(): Promise<void> {
		for (;;) {
			await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
			if (lastNativeState) return;
			try {
				await readNative();
				return;
			} catch {
				// Keep the selector unavailable until a read confirms the native preference.
			}
		}
	}

	async function initialize(): Promise<void> {
		if (!isTauriRuntime()) {
			const choice = readBrowserChoice();
			apply(choice, resolveDisplayLanguage(choice, navigator.languages));
			return;
		}
		try {
			await readNative();
		} catch {
			void retryNativeRead();
		}
	}

	async function chooseNative(choice: string): Promise<void> {
		if (!lastNativeState) throw new Error("No native display language state");
		const { document, revision } = lastNativeState;
		const selection: Selection = { document, revision, preference: choice };
		let result: SaveReply;
		try {
			result = await withIpcTimeout(
				invokeNative<SaveReply>("save_display_language", { selection }),
			);
		} catch {
			feedback.value = "connectionLost";
			// Reconciliation observes or retires this operation. It never saves it again.
			for (;;) {
				try {
					result = await withIpcTimeout(
						invokeNative<SaveReply>("reconcile_display_language", { selection }),
					);
					break;
				} catch {
					await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
				}
			}
		}
		applyNative(result.state);
		feedback.value = result.status === "refused" ? "saveFailed" : null;
	}

	async function choose(choice: string): Promise<void> {
		if (
			!isPreference(choice) ||
			preference.value === null ||
			pending.value ||
			choice === preference.value
		)
			return;
		pending.value = true;
		feedback.value = null;
		try {
			if (isTauriRuntime()) {
				await chooseNative(choice);
			} else {
				window.localStorage.setItem(PREFERENCE_KEY, choice);
				apply(choice, resolveDisplayLanguage(choice, navigator.languages));
			}
		} catch {
			feedback.value = "saveFailed";
		} finally {
			pending.value = false;
		}
	}

	return { locale, formatLocale, preference, pending, feedback, initialize, choose };
});
