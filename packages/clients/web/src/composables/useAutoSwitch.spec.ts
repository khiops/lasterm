import { BUNDLED_THEMES } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { effectScope, watch } from "vue";
import { useThemeStore } from "../stores/theme.js";
import { useAutoSwitch } from "./useAutoSwitch.js";

// ── matchMedia mock ─────────────────────────────────────────────────────

let changeListeners: Array<(e: MediaQueryListEvent) => void> = [];
let matchesDark = true;

function createMockMediaQueryList(): MediaQueryList {
	return {
		matches: matchesDark,
		media: "(prefers-color-scheme: dark)",
		addEventListener: vi.fn((_event: string, cb: (e: MediaQueryListEvent) => void) => {
			changeListeners.push(cb);
		}),
		removeEventListener: vi.fn((_event: string, cb: (e: MediaQueryListEvent) => void) => {
			changeListeners = changeListeners.filter((l) => l !== cb);
		}),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
		onchange: null,
	} as unknown as MediaQueryList;
}

function fireMediaChange(dark: boolean): void {
	matchesDark = dark;
	for (const cb of changeListeners) {
		cb({ matches: dark } as MediaQueryListEvent);
	}
}

// ── Setup ───────────────────────────────────────────────────────────────

const setPropertyMock = vi.fn();
const originalSetProperty = document.documentElement.style.setProperty;

beforeEach(() => {
	setActivePinia(createPinia());
	changeListeners = [];
	matchesDark = true;
	vi.spyOn(window, "matchMedia").mockImplementation(() => createMockMediaQueryList());
	document.documentElement.style.setProperty = setPropertyMock;
	setPropertyMock.mockClear();

	// Stock the store with bundled themes
	const store = useThemeStore();
	store.availableThemes = Object.values(BUNDLED_THEMES);
});

afterEach(() => {
	document.documentElement.style.setProperty = originalSetProperty;
});

/** The names of the global themes the store takes, in order. */
function trackGlobalTheme(store: ReturnType<typeof useThemeStore>): string[] {
	const names: string[] = [];
	watch(
		() => store.currentTheme,
		(theme) => {
			if (theme !== null) names.push(theme.name);
		},
		{ flush: "sync" },
	);
	return names;
}

/** The background the window was painted in last. */
function paintedGround(): string | undefined {
	return setPropertyMock.mock.calls.filter((call) => call[0] === "--nt-bg").at(-1)?.[1];
}

describe("useAutoSwitch", () => {
	it("applies dark theme when OS is dark and enabled", () => {
		matchesDark = true;
		const scope = effectScope();
		onTestFinished(() => scope.stop());
		scope.run(() => {
			const store = useThemeStore();
			const calls = trackGlobalTheme(store);
			const auto = useAutoSwitch();
			auto.darkThemeName.value = "catppuccin-mocha";
			auto.lightThemeName.value = "one-half-light";
			auto.enabled.value = true;

			expect(calls).toContain("catppuccin-mocha");
			expect(paintedGround()).toBe("#1e1e2e");
		});
	});

	it("applies light theme when OS is light and enabled", () => {
		matchesDark = false;
		const scope = effectScope();
		onTestFinished(() => scope.stop());
		scope.run(() => {
			const store = useThemeStore();
			const calls = trackGlobalTheme(store);
			const auto = useAutoSwitch();
			auto.darkThemeName.value = "catppuccin-mocha";
			auto.lightThemeName.value = "one-half-light";
			auto.enabled.value = true;

			expect(calls).toContain("one-half-light");
			expect(paintedGround()).toBe("#fafafa");
		});
	});

	it("does not change theme on OS change when disabled", () => {
		const scope = effectScope();
		onTestFinished(() => scope.stop());
		scope.run(() => {
			const store = useThemeStore();
			const calls = trackGlobalTheme(store);
			const _auto = useAutoSwitch();
			// enabled stays false

			fireMediaChange(false);
			fireMediaChange(true);

			expect(calls).toHaveLength(0);
		});
	});

	it("reacts to OS change when enabled", () => {
		matchesDark = true;
		const scope = effectScope();
		onTestFinished(() => scope.stop());
		scope.run(() => {
			const store = useThemeStore();
			const calls = trackGlobalTheme(store);
			const auto = useAutoSwitch();
			auto.darkThemeName.value = "catppuccin-mocha";
			auto.lightThemeName.value = "one-half-light";
			auto.enabled.value = true;

			// Clear the initial apply call
			calls.length = 0;

			fireMediaChange(false);
			expect(calls).toContain("one-half-light");

			fireMediaChange(true);
			expect(calls.at(-1)).toBe("catppuccin-mocha");
			expect(paintedGround()).toBe("#1e1e2e");
		});
	});

	it("removes listener on scope stop (unmount)", () => {
		const scope = effectScope();
		onTestFinished(() => scope.stop());
		scope.run(() => {
			const auto = useAutoSwitch();
			auto.enabled.value = true;
		});
		const listenerCountBefore = changeListeners.length;
		scope.stop();
		// After stop, listener should be removed via onScopeDispose
		expect(changeListeners.length).toBeLessThan(listenerCountBefore);
	});

	it("removes listener when disabled after being enabled", () => {
		const scope = effectScope();
		onTestFinished(() => scope.stop());
		scope.run(() => {
			const auto = useAutoSwitch();
			auto.enabled.value = true;
			expect(changeListeners.length).toBe(1);
			auto.enabled.value = false;
			// stop() is called via watch, listener removed
			expect(changeListeners.length).toBe(0);
		});
	});
});
