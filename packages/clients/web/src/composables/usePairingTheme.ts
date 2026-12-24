import { onScopeDispose, watch } from "vue";
import { useThemeStore } from "../stores/theme.js";

/**
 * The window's colours while the pairing screen shows (#1378): neutral, dark or light as the
 * system is, and following it. The hub's theme cannot be read before pairing, and stays out of
 * sight until the screen has gone.
 */
export function usePairingTheme(shown: () => boolean): void {
	const themeStore = useThemeStore();
	const system = window.matchMedia("(prefers-color-scheme: dark)");
	const wear = () => themeStore.wearPairingTheme(system.matches ? "dark" : "light");
	const stop = () => system.removeEventListener("change", wear);

	watch(
		shown,
		(now, before) => {
			if (now) {
				system.addEventListener("change", wear);
				wear();
			} else if (before === true) {
				stop();
				themeStore.wearPairingTheme(null);
			}
		},
		{ immediate: true, flush: "sync" },
	);
	onScopeDispose(stop);
}
