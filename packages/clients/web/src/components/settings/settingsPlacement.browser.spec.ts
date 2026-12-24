/**
 * Where Settings sits (#1390): against the right edge, or in the middle of the window with a
 * margin round it. happy-dom lays nothing out, so this runs in a browser.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { type App, createApp, nextTick } from "vue";
import { useSettingsStore } from "../../stores/settings.js";
import { useThemeStore } from "../../stores/theme.js";
import SettingsPanel from "./SettingsPanel.vue";

vi.mock("../../utils/hub-fetch.js", () => ({
	hubFetch: vi.fn(async () => new Response("[]", { status: 404 })),
}));

let app: App | null = null;

afterEach(async () => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	await page.viewport(414, 896);
});

async function open(settingsPlacement: "right" | "centre"): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	const themes = useThemeStore();
	themes.appearance = { ...themes.appearance, settingsPlacement };
	vi.spyOn(useSettingsStore(), "loadCascade").mockResolvedValue();
	useSettingsStore().activeCategory = "confirmations";
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(SettingsPanel, { visible: true });
	app.use(pinia);
	app.mount(root);
	await nextTick();
}

/** The panel's place once it has stopped moving: [left, top, width, height]. */
async function expectBox(expected: [number, number, number, number]): Promise<void> {
	await expect
		.poll(() => {
			const box = document.querySelector(".settings-panel")?.getBoundingClientRect();
			return box && [box.left, box.top, box.width, box.height];
		})
		.toEqual(expected);
}

const radius = () =>
	getComputedStyle(document.querySelector(".settings-panel")!).borderTopLeftRadius;

it("sits against the right edge by default", async () => {
	await page.viewport(1200, 800);
	await open("right");
	await expectBox([520, 0, 680, 800]);
	expect(radius()).toBe("0px");
});

it("sits in the middle, rounded, with the window around it", async () => {
	await page.viewport(1200, 800);
	await open("centre");
	await expectBox([260, 80, 680, 640]);
	expect(radius()).toBe("12px");
});

it("keeps the margin in a window shorter than the dialog", async () => {
	await page.viewport(800, 500);
	await open("centre");
	await expectBox([60, 32, 680, 436]);
});

it("shows the panel on the right in a window too narrow for the margin", async () => {
	await page.viewport(700, 500);
	await open("centre");
	await expectBox([64, 0, 636, 500]);
	expect(radius()).toBe("0px");
});
