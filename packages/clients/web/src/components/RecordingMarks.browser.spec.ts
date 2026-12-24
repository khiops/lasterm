/**
 * The rail's count of waiting recordings on its own fill, in every bundled theme (#80). happy-dom
 * computes no theme colours, so this runs in a browser with base.css and the theme applied.
 */
import { BUNDLED_THEMES } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import "../styles/base.css";
import { useHostsStore } from "../stores/hosts.js";
import { contrastRatio, TEXT_CONTRAST_AA, useThemeStore } from "../stores/theme.js";
import HostRail from "./HostRail.vue";

let app: App | null = null;

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
});

/** A colour as the browser computes it, which must be opaque. */
function solid(css: string, what: string): [number, number, number] {
	const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(css);
	if (m === null) throw new Error(`cannot read the colour ${css} of ${what}`);
	expect(Number(m[4] ?? 1), `${what} (${css}) is see-through`).toBe(1);
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** The contrast of `el`'s text on its own background. */
function textOnFill(el: Element, what: string): number {
	const style = getComputedStyle(el);
	return contrastRatio(solid(style.color, `${what} text`), solid(style.backgroundColor, what));
}

function mountWith(render: () => ReturnType<typeof h>): void {
	const pinia = createPinia();
	setActivePinia(pinia);
	vi.spyOn(useHostsStore(), "fetchHosts").mockResolvedValue();
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render });
	app.use(pinia);
	app.mount(root);
}

describe("recording controls' contrast (#80)", () => {
	for (const [name, theme] of Object.entries(BUNDLED_THEMES)) {
		// Mutation caught: white text on the theme's red (the count's #fff).
		it(`reads the rail's count of waiting recordings in ${name}`, async () => {
			for (const full of [false, true]) {
				mountWith(() => h(HostRail, { recordingCount: 3, recordingsFull: full }));
				useThemeStore().applyTheme(theme);
				await nextTick();
				const badge = document.querySelector(".rail-rec-badge");
				if (badge === null) throw new Error("no count on the Recordings button");
				const what = full ? "full mark" : "count";
				const ratio = textOnFill(badge, what);
				expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
				app?.unmount();
				app = null;
				document.body.replaceChildren();
			}
		});
	}
});
