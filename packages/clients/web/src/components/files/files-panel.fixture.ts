/**
 * Test-only: the files panel mounted whole, on one host's terminal, for a spec that reads it as a
 * browser draws it (#1378). The spec mocks `utils/host-files.js` and `utils/hub-fetch.js` itself,
 * since `vi.mock` is hoisted in its own file only, and hands `answerCascade` to the second.
 */
import { DEFAULT_PROFILE, type Host, type LastermTheme } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { type App, createApp, h, nextTick } from "vue";
import { useChannelsStore } from "../../stores/channels.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useThemeStore } from "../../stores/theme.js";
import type { FilesPanelForm } from "../../utils/files-panel.js";
import FilesPanel from "./FilesPanel.vue";

export const NAS = "01ARZ3NDEKTSV4RRFFQ69G5FN1";
export const ON_NAS = "01ARZ3NDEKTSV4RRFFQ69G5FC1";

let app: App | null = null;

/** Every request answered and every render done: a response's body is read in a later task. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 8; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		await nextTick();
	}
}

/** Two frames: a `ResizeObserver` reports a size before the frame that paints it. */
export async function frames(): Promise<void> {
	for (let i = 0; i < 2; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
	await settle();
}

/** The hub's answers: this terminal and its host both set "Follow the terminal's directory". */
export async function answerCascade(url: unknown): Promise<Response> {
	if (!String(url).startsWith("/api/config/cascade")) return new Response("{}", { status: 503 });
	const layers = {
		global: {},
		host: { transferFollowCwd: true },
		channel: { transferFollowCwd: true },
	};
	const resolved = { ...DEFAULT_PROFILE, ...layers.global, ...layers.host, ...layers.channel };
	return new Response(
		JSON.stringify({ terminal: { defaults: DEFAULT_PROFILE, ...layers, resolved } }),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

/** Fresh stores: the host `nas`, its terminal focused, the panel open on it. */
export function openPanelStores(): void {
	localStorage.clear();
	setActivePinia(createPinia());
	useHostsStore().hosts = [
		{
			id: NAS,
			type: "ssh",
			label: "nas",
			iconType: "auto",
			trustRemoteHints: "ignore",
			sortOrder: 0,
			os: "linux",
			arch: null,
		} as Host,
	];
	useChannelsStore().registerChannelHost(ON_NAS, NAS);
	const panel = useFilesPanelStore();
	panel.setChannelsInTabs(new Set([ON_NAS]));
	panel.setFocused(ON_NAS);
	panel.openFor(null);
}

/** Mounts `render` in `root`, which `unmountPanel` takes away. */
export function mountIn(root: HTMLElement, render: () => unknown): void {
	document.body.appendChild(root);
	app = createApp({ render });
	app.mount(root);
}

/** The panel, drawn under `theme`, the side bar's surfaces at `opacity` %, in a box of `width` px. */
export async function mountPanel(
	theme: LastermTheme,
	{
		form = "docked",
		width = 300,
		height = 640,
		opacity = 100,
		maximized = false,
		attachedOnScreen = true,
	}: {
		form?: FilesPanelForm;
		width?: number;
		height?: number;
		opacity?: number;
		maximized?: boolean;
		attachedOnScreen?: boolean;
	} = {},
): Promise<HTMLElement> {
	const themeStore = useThemeStore();
	themeStore.applyTheme(theme);
	themeStore.applyOpacity({ terminal: 100, sidebar: opacity, hostRail: 100, tabBar: 100 });
	const root = document.createElement("div");
	root.style.cssText = `position: relative; display: flex; width: ${width + 20}px; height: ${height}px`;
	mountIn(root, () =>
		h(FilesPanel, { form, side: "right", width, attachedOnScreen, over: null, maximized }),
	);
	await settle();
	return root;
}

export function unmountPanel(): void {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
}
