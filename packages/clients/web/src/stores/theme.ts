import type { AppearanceConfig, LastermTheme, LastermThemeColors } from "@lasterm/shared";
import { BUNDLED_THEMES, DEFAULT_APPEARANCE, DEFAULT_THEME_NAME } from "@lasterm/shared";
import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import { applyWindowTone } from "../composables/window-tone.js";
import {
	contrastRatio,
	dimHex,
	hexToRgb,
	hexToRgba,
	readableForeground,
	readableText,
	TEXT_CONTRAST_AA,
} from "../utils/colour.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import {
	activeLine,
	optionalHex,
	solid,
	surfaceVariables,
	hostTint as tintOf,
} from "../utils/surface-colours.js";
import { useAuthStore } from "./auth.js";

export { contrastRatio, hexToRgb, hexToRgba, readableForeground, readableText, TEXT_CONTRAST_AA };

/**
 * Theme store — manages available themes, current/preview theme,
 * and applies CSS custom properties to :root.
 */
export const useThemeStore = defineStore("theme", () => {
	const availableThemes = ref<LastermTheme[]>([]);
	const currentTheme = ref<LastermTheme | null>(null);
	const previewTheme = ref<LastermTheme | null>(null);

	/** The own theme of the terminal in front, its host's or its own; null when it has none. */
	const scopeOverride = ref<LastermTheme | null>(null);

	/** What the pairing screen wears, before any theme of the hub's is known; null once paired. */
	const pairingTheme = ref<LastermTheme | null>(null);

	/**
	 * The theme in force, the one the window shows: the pairing screen's while it shows, else a
	 * preview, else the own theme of the terminal in front, else the global one. Every change of
	 * one of them goes through `showActive`, so none covers one before it (#1382).
	 */
	const activeTheme = computed(
		() => pairingTheme.value ?? previewTheme.value ?? scopeOverride.value ?? currentTheme.value,
	);

	// ── Terminal theme callbacks ────────────────────────────────────────

	/** xterm.js instances register to receive theme color updates. */
	const terminalThemeCallbacks = new Set<(theme: Record<string, string>) => void>();

	/**
	 * Register a callback invoked whenever the active theme changes.
	 * Returns an unsubscribe function.
	 */
	function onTerminalThemeChange(cb: (theme: Record<string, string>) => void): () => void {
		terminalThemeCallbacks.add(cb);
		return () => terminalThemeCallbacks.delete(cb);
	}

	/**
	 * Convert LastermThemeColors to a plain object suitable for xterm.js ITheme.
	 * Strips undefined optional fields so xterm.js falls back to its own defaults.
	 */
	function toXtermTheme(colors: LastermThemeColors): Record<string, string> {
		const result: Record<string, string> = {};
		for (const [key, value] of Object.entries(colors)) {
			if (value !== undefined) {
				result[key] = value;
			}
		}
		// xterm.js 6 lays the overview ruler over its scrollbar and outlines it in
		// the foreground colour, which reads as a permanent line down the edge.
		result.overviewRulerBorder ??= "#00000000";
		// Apply terminal opacity to background so xterm.js renders with alpha
		const alpha = appearance.value.opacity.terminal / 100;
		if (alpha < 1 && result.background) {
			result.background = hexToRgba(result.background, alpha);
		}
		return result;
	}

	// ── Load themes from hub API ────────────────────────────────────────

	/**
	 * Read the hub's themes, and complete them with each bundled theme the hub does not list: an
	 * older hub, or one that could not write its files, lacks some, and a followed theme must be
	 * found. The hub's entry wins for a name both have. The list is assigned once, complete.
	 */
	async function loadThemes(): Promise<void> {
		const authStore = useAuthStore();
		let answer: LastermTheme[] | null = null;
		try {
			const response = await hubFetch(`${hubBaseUrl()}/api/themes`, {
				headers: {
					Authorization: `Bearer ${authStore.token ?? ""}`,
				},
			});
			if (response.ok) {
				answer = (await response.json()) as LastermTheme[];
			}
		} catch {
			// No answer from the hub: the themes read before stay, completed below
		}

		// Read here, not before the request: a reading made meanwhile may have changed the list.
		const listed = answer ?? availableThemes.value;
		const names = new Set(listed.map((theme) => theme.name));
		const missing = Object.values(BUNDLED_THEMES).filter((theme) => !names.has(theme.name));
		// After a failed reading, a complete list stays the same array: a new one makes the
		// window read the theme of the terminal in front again.
		if (answer !== null || missing.length > 0) availableThemes.value = [...listed, ...missing];
	}

	/** The theme the window's colours were last set from. */
	const paintedTheme = shallowRef<LastermTheme | null>(null);

	function windowTheme(): LastermTheme {
		const theme = paintedTheme.value ?? BUNDLED_THEMES[DEFAULT_THEME_NAME];
		if (theme === undefined) throw new Error("the default theme is missing");
		return theme;
	}

	/** A host's badge colours in the window's theme (#1378). */
	function hostTint(colour: string): ReturnType<typeof tintOf> {
		return tintOf(colour, windowTheme());
	}

	/** The active pane's line in the window's theme, where its host tints the terminal by `percent`. */
	function activeLineOver(color: string, percent: number): string {
		return activeLine(windowTheme(), { color, share: percent / 100 });
	}

	/** The scrollbars' colours: those chosen in the settings, but on the pairing screen, or the theme's. */
	function paintScrollbar(chosen: AppearanceConfig["scrollbar"]): void {
		const own = pairingTheme.value === null;
		const theme = paintedTheme.value?.ui;
		const thumb = (own && chosen.thumbColor) || theme?.scrollbarThumb;
		const track = (own && chosen.trackColor) || theme?.scrollbarTrack;
		const root = document.documentElement.style;
		if (thumb) root.setProperty("--nt-scrollbar-thumb", thumb);
		if (track) root.setProperty("--nt-scrollbar-track", track);
	}

	// ── Apply theme: set CSS variables on :root ─────────────────────────

	function applyTheme(theme: LastermTheme): void {
		const root = document.documentElement.style;

		// The window material is painted by DWM, which takes its light or dark
		// tint from the window and not from these variables.
		applyWindowTone(theme.type === "dark");

		paintedTheme.value = theme;
		root.setProperty("--nt-scheme", theme.type);
		for (const [name, value] of Object.entries(surfaceVariables(theme))) {
			root.setProperty(name, value);
		}

		// Tier 1: terminal colors
		root.setProperty("--nt-fg", theme.colors.foreground);
		root.setProperty("--nt-bg", theme.colors.background);
		root.setProperty("--nt-cursor", theme.colors.cursor);
		root.setProperty("--nt-cursor-accent", theme.colors.cursorAccent ?? "transparent");
		root.setProperty("--nt-selection-bg", theme.colors.selectionBackground);
		root.setProperty("--nt-selection-fg", theme.colors.selectionForeground ?? "transparent");

		// ANSI 16
		root.setProperty("--nt-black", theme.colors.black);
		root.setProperty("--nt-red", theme.colors.red);
		root.setProperty("--nt-green", theme.colors.green);
		root.setProperty("--nt-yellow", theme.colors.yellow);
		root.setProperty("--nt-blue", theme.colors.blue);
		root.setProperty("--nt-magenta", theme.colors.magenta);
		root.setProperty("--nt-cyan", theme.colors.cyan);
		root.setProperty("--nt-white", theme.colors.white);
		root.setProperty("--nt-bright-black", theme.colors.brightBlack);
		root.setProperty("--nt-bright-red", theme.colors.brightRed);
		root.setProperty("--nt-bright-green", theme.colors.brightGreen);
		root.setProperty("--nt-bright-yellow", theme.colors.brightYellow);
		root.setProperty("--nt-bright-blue", theme.colors.brightBlue);
		root.setProperty("--nt-bright-magenta", theme.colors.brightMagenta);
		root.setProperty("--nt-bright-cyan", theme.colors.brightCyan);
		root.setProperty("--nt-bright-white", theme.colors.brightWhite);

		// Tier 2: UI chrome
		root.setProperty("--nt-tab-bar", theme.ui.tabBar);
		root.setProperty("--nt-tab-active", theme.ui.tabActive);
		root.setProperty("--nt-tab-inactive", theme.ui.tabInactive);
		root.setProperty("--nt-tab-hover", theme.ui.tabHover);
		root.setProperty("--nt-sidebar", theme.ui.sidebar);
		root.setProperty("--nt-sidebar-text", readableText(theme.ui.sidebarText, theme.ui.sidebar));
		root.setProperty("--nt-sidebar-active", theme.ui.sidebarActive);
		root.setProperty("--nt-host-rail", theme.ui.hostRail);
		// Text on the host rail, which the tab bar's tabs and its overflow counters use: the theme's
		// foreground, darkened or lightened until it reads there.
		root.setProperty(
			"--nt-host-rail-text",
			readableText(theme.colors.foreground, theme.ui.hostRail),
		);
		root.setProperty("--nt-border", theme.ui.border);
		root.setProperty("--nt-accent", theme.ui.accent);
		// Opaque, as the text drawn on it is chosen for.
		root.setProperty("--nt-badge", solid(theme.ui.badge));
		paintScrollbar(appearance.value.scrollbar);
		root.setProperty("--nt-search-highlight", theme.ui.searchHighlight);
		root.setProperty("--nt-search-highlight-active", theme.ui.searchHighlightActive);
		// A theme's optional colours are not checked when it is read: one that is not a colour
		// counts as absent.
		const own = {
			info: optionalHex(theme.ui.badgeInfo),
			warning: optionalHex(theme.ui.badgeWarning),
			success: optionalHex(theme.ui.badgeSuccess),
			danger: optionalHex(theme.ui.badgeDanger),
		};
		const badgeDanger = own.danger ?? "#f38ba8";
		root.setProperty("--nt-badge-info", own.info ?? "#89b4fa");
		root.setProperty("--nt-badge-warning", own.warning ?? "#f9e2af");
		root.setProperty("--nt-badge-success", own.success ?? "#a6e3a1");
		root.setProperty("--nt-badge-danger", badgeDanger);
		root.setProperty("--nt-danger", badgeDanger);

		// Tier 3: computed
		// NOTE: --nt-text-secondary / --nt-text-muted are intentionally NOT set here.
		// They derive from --nt-fg/--nt-bg via color-mix in base.css so they stay legible
		// in BOTH light and dark themes. Setting them to brightBlack/brightWhite assumed a
		// dark background (brightWhite muted text is invisible on a light theme's light bg).
		root.setProperty("--nt-accent-fg", readableForeground(theme.ui.accent));
		root.setProperty("--nt-badge-fg", readableForeground(theme.ui.badge));
		root.setProperty("--nt-green-fg", readableForeground(theme.colors.green));
		root.setProperty("--nt-danger-fg", readableForeground(badgeDanger));
		// The theme's text, as readable as text has to be on the theme's own
		// background: most themes' pair already is, Solarized Light's is 4.1:1.
		root.setProperty(
			"--nt-text-strong",
			readableText(theme.colors.foreground, theme.colors.background),
		);
		// The pane lock dims the pane header's tab-bar ground by 20%; its action
		// buttons use the border as a solid fill. Both need fitted text.
		root.setProperty(
			"--nt-lock-fg",
			readableText(theme.colors.foreground, dimHex(theme.ui.tabBar, 0.8)),
		);
		root.setProperty("--nt-border-fg", readableText(theme.colors.foreground, theme.ui.border));
		root.setProperty("--nt-tab-hover-fg", readableText(theme.colors.foreground, theme.ui.tabHover));
		// What an error, a warning or a note is marked with, made to read on the
		// theme's background as text does (#830). Each comes from the theme's own
		// palette unless it names one: the badge fallbacks above are Catppuccin
		// Mocha's pastels, under 2.4:1 on every bundled light theme.
		const statusOn = (colour: string) => readableText(colour, theme.colors.background);
		root.setProperty("--nt-status-error", statusOn(own.danger ?? theme.ui.badge));
		root.setProperty("--nt-status-warning", statusOn(own.warning ?? theme.colors.yellow));
		root.setProperty("--nt-status-info", statusOn(own.info ?? theme.ui.accent));

		// RGB components for rgba() usage
		root.setProperty("--nt-accent-rgb", hexToRgb(theme.ui.accent));
		root.setProperty("--nt-badge-rgb", hexToRgb(theme.ui.badge));
		root.setProperty("--nt-danger-rgb", hexToRgb(badgeDanger));
		root.setProperty("--nt-green-rgb", hexToRgb(theme.colors.green));
		root.setProperty("--nt-yellow-rgb", hexToRgb(theme.colors.yellow));
		root.setProperty("--nt-fg-rgb", hexToRgb(theme.colors.foreground));
		root.setProperty("--nt-bg-rgb", hexToRgb(theme.colors.background));
		root.setProperty("--nt-sidebar-rgb", hexToRgb(theme.ui.sidebar));
		root.setProperty("--nt-host-rail-rgb", hexToRgb(theme.ui.hostRail));
		root.setProperty("--nt-tab-bar-rgb", hexToRgb(theme.ui.tabBar));

		// Overlays and hover (dark vs light)
		if (theme.type === "dark") {
			root.setProperty("--nt-overlay", "rgba(0, 0, 0, 0.5)");
			root.setProperty("--nt-overlay-heavy", "rgba(0, 0, 0, 0.7)");
			root.setProperty("--nt-shadow", "0 4px 24px rgba(0, 0, 0, 0.6)");
			root.setProperty("--nt-hover", "rgba(255, 255, 255, 0.06)");
		} else {
			root.setProperty("--nt-overlay", "rgba(0, 0, 0, 0.3)");
			root.setProperty("--nt-overlay-heavy", "rgba(0, 0, 0, 0.5)");
			root.setProperty("--nt-shadow", "0 4px 24px rgba(0, 0, 0, 0.15)");
			root.setProperty("--nt-hover", "rgba(0, 0, 0, 0.06)");
		}

		// Notify xterm.js terminals of the color change
		const xtermTheme = toXtermTheme(theme.colors);
		for (const cb of terminalThemeCallbacks) {
			cb(xtermTheme);
		}
	}

	function showActive(): void {
		if (activeTheme.value !== null) applyTheme(activeTheme.value);
	}

	// ── Set current theme and apply ─────────────────────────────────────

	/** Change the global theme, behind a preview or the own theme of the terminal in front. */
	function setGlobalTheme(theme: LastermTheme): void {
		currentTheme.value = theme;
		showActive();
	}

	async function setTheme(theme: LastermTheme): Promise<void> {
		setGlobalTheme(theme);

		// Disable auto-switch on manual selection (SC-14)
		const update: Partial<AppearanceConfig> = { theme: theme.name };
		if (appearance.value.autoSwitch.enabled) {
			update.autoSwitch = { ...appearance.value.autoSwitch, enabled: false };
			appearance.value = {
				...appearance.value,
				autoSwitch: { ...appearance.value.autoSwitch, enabled: false },
			};
		}

		const authStore = useAuthStore();
		try {
			await hubFetch(`${hubBaseUrl()}/api/config/appearance`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${authStore.token ?? ""}`,
				},
				body: JSON.stringify(update),
			});
		} catch {
			// API may not exist yet — theme is still applied locally
		}
	}

	// ── Preview on hover (debounced via rAF) ────────────────────────────

	let rafId: number | null = null;

	function previewHover(theme: LastermTheme): void {
		if (rafId !== null) cancelAnimationFrame(rafId);
		rafId = requestAnimationFrame(() => {
			previewTheme.value = theme;
			showActive();
			rafId = null;
		});
	}

	function clearPreview(): void {
		if (rafId !== null) cancelAnimationFrame(rafId);
		rafId = requestAnimationFrame(() => {
			previewTheme.value = null;
			showActive();
			rafId = null;
		});
	}

	function setScopeOverride(theme: LastermTheme | null): void {
		scopeOverride.value = theme;
		showActive();
	}

	/**
	 * Dress the window for the pairing screen (#1378), dark or light, or, with null, give it back
	 * the theme it would have shown. Display only: no choice changes and nothing is saved.
	 */
	function wearPairingTheme(mode: "dark" | "light" | null): void {
		pairingTheme.value = mode === null ? null : (BUNDLED_THEMES[`lasterm-${mode}`] ?? null);
		showActive();
	}

	// ── Appearance config (opacity, scrollbar, auto-switch) ─────────────

	const appearance = ref<AppearanceConfig>({ ...DEFAULT_APPEARANCE });

	async function loadAppearance(): Promise<void> {
		const authStore = useAuthStore();
		try {
			const response = await hubFetch(`${hubBaseUrl()}/api/config/cascade`, {
				headers: {
					Authorization: `Bearer ${authStore.token ?? ""}`,
				},
			});
			if (response.ok) {
				const cascade = (await response.json()) as { appearance: AppearanceConfig };
				appearance.value = cascade.appearance;
			}
		} catch {
			// API may not exist yet — use defaults
		}
	}

	/** Apply opacity settings to CSS custom properties. */
	/** Apply opacity settings to CSS custom properties. */
	function applyOpacity(opacity: AppearanceConfig["opacity"]): void {
		const root = document.documentElement.style;
		root.setProperty("--nt-terminal-alpha", String(opacity.terminal / 100));
		root.setProperty("--nt-sidebar-alpha", String(opacity.sidebar / 100));
		root.setProperty("--nt-host-rail-alpha", String(opacity.hostRail / 100));
		root.setProperty("--nt-tab-bar-alpha", String(opacity.tabBar / 100));

		// Re-broadcast xterm theme so terminals pick up the new background alpha
		if (activeTheme.value) {
			const xtermTheme = toXtermTheme(activeTheme.value.colors);
			for (const cb of terminalThemeCallbacks) {
				cb(xtermTheme);
			}
		}
	}

	/** Apply scrollbar settings to CSS custom properties. */
	function applyScrollbar(scrollbar: AppearanceConfig["scrollbar"]): void {
		const root = document.documentElement.style;
		const width =
			scrollbar.style === "hidden"
				? "0"
				: scrollbar.style === "thin"
					? `${scrollbar.widthThin}px`
					: `${scrollbar.widthWide}px`;
		root.setProperty("--nt-scrollbar-width", width);
		paintScrollbar(scrollbar);
		// The width above reaches only the -webkit- rules. Chromium 121+ ignores
		// them once an element has a standard scrollbar-color, as every element
		// has here, so the style reaches Chromium and Firefox through the standard
		// scrollbar-width, which this class sets in base.css (#853).
		document.documentElement.classList.toggle("nt-scrollbar-thin", scrollbar.style === "thin");
		document.documentElement.classList.toggle("nt-scrollbar-hidden", scrollbar.style === "hidden");
		window.dispatchEvent(new CustomEvent("nt:scrollbar-changed"));
	}

	/**
	 * Read the themes and the appearance again, and show them: the saved theme
	 * unless the auto-switch picks one, the opacities, the scrollbar.
	 *
	 * The steps a start takes, in one place: a start runs them, and so does a
	 * change announced from another window, which then lands as a restart would
	 * show it. Under the auto-switch the theme is left to it — it re-applies its
	 * pick from the list just read, which is how a theme edited elsewhere shows
	 * its new colours.
	 */
	async function reloadAppearance(): Promise<void> {
		await loadThemes();
		await loadAppearance();
		if (!appearance.value.autoSwitch.enabled) {
			const saved = availableThemes.value.find((t) => t.name === appearance.value.theme);
			if (saved) setGlobalTheme(saved);
		}
		applyOpacity(appearance.value.opacity);
		applyScrollbar(appearance.value.scrollbar);
	}

	/** Update appearance setting and persist via API. */
	async function updateAppearance(partial: Partial<AppearanceConfig>): Promise<void> {
		// Apply optimistic update locally
		appearance.value = { ...appearance.value, ...partial };

		const authStore = useAuthStore();
		try {
			await hubFetch(`${hubBaseUrl()}/api/config/appearance`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${authStore.token ?? ""}`,
				},
				body: JSON.stringify(partial),
			});
		} catch {
			// API may not exist yet
		}
		applyOpacity(appearance.value.opacity);
		applyScrollbar(appearance.value.scrollbar);
	}

	// ── Initialize: apply default theme ─────────────────────────────────

	function initialize(): void {
		const defaultTheme = BUNDLED_THEMES[DEFAULT_THEME_NAME];
		if (defaultTheme !== undefined) setGlobalTheme(defaultTheme);
		applyOpacity(appearance.value.opacity);
		applyScrollbar(appearance.value.scrollbar);
	}

	return {
		availableThemes,
		currentTheme,
		previewTheme,
		activeTheme,
		appearance,
		loadThemes,
		loadAppearance,
		reloadAppearance,
		applyTheme,
		hostTint,
		activeLineOver,
		applyOpacity,
		applyScrollbar,
		updateAppearance,
		setGlobalTheme,
		setTheme,
		previewHover,
		clearPreview,
		setScopeOverride,
		wearPairingTheme,
		initialize,
		onTerminalThemeChange,
		toXtermTheme,
	};
});
