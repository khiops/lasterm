/**
 * Where Settings sits (#1390): against the right edge, or in the middle of the window with a
 * margin round it. happy-dom lays nothing out, so this runs in a browser.
 */
import { BUNDLED_THEMES, DEFAULT_APPEARANCE } from "@lasterm/shared";
import { createPinia, getActivePinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useSettingsStore } from "../../stores/settings.js";
import { useThemeStore } from "../../stores/theme.js";
import SettingsPanel from "./SettingsPanel.vue";

const mocks = vi.hoisted(() => ({
	hubFetch: vi.fn(async (_url: string) => new Response("[]", { status: 404 })),
}));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

let app: App | null = null;

afterEach(async () => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	// The themes paint the root.
	document.documentElement.removeAttribute("style");
	document.documentElement.removeAttribute("class");
	mocks.hubFetch.mockReset();
	mocks.hubFetch.mockImplementation(async () => new Response("[]", { status: 404 }));
	await page.viewport(414, 896);
});

async function open(
	settingsPlacement: "right" | "centre" | undefined,
	category = "confirmations",
	onClose = () => {},
): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	const themes = useThemeStore();
	if (settingsPlacement !== undefined) {
		themes.appearance = { ...themes.appearance, settingsPlacement };
	}
	vi.spyOn(useSettingsStore(), "loadCascade").mockResolvedValue();
	useSettingsStore().activeCategory = category;
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(SettingsPanel, { visible: true, onClose });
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
	await open(undefined);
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

const element = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const choice = (value: string) => element(`input[name="settings-placement"][value="${value}"]`);

it("moves when the choice is made in it, keeping the page, the focus and a typed value", async () => {
	await page.viewport(1200, 800);
	await open("right", "appearance");
	const search = element(".theme-picker-input") as HTMLInputElement;
	await userEvent.fill(search, "o");
	await userEvent.click(choice("centre").closest("label")!);
	await expectBox([260, 80, 680, 640]);
	expect(element(".theme-picker-input")).toBe(search);
	expect(search.value).toBe("o");
	expect(document.activeElement).toBe(choice("centre"));
	expect(useSettingsStore().activeCategory).toBe("appearance");
});

it.each(["right", "centre"] as const)(
	"previews the theme under the pointer on the window, and restores it: %s",
	async (placement) => {
		await page.viewport(1200, 800);
		await open(placement, "appearance");
		const themes = useThemeStore();
		themes.availableThemes = [BUNDLED_THEMES["solarized-light"]!];
		themes.initialize();
		// The terminal in front has a theme of its own, over the global one.
		themes.setGlobalTheme(BUNDLED_THEMES["one-half-dark"]!);
		themes.setScopeOverride(BUNDLED_THEMES.nord!);
		// The window stays visible behind: the backdrop only dims it.
		const backdrop = () => getComputedStyle(element(".settings-overlay")).backgroundColor;
		await expect.poll(backdrop).toMatch(/^rgba\(.*, 0\.\d+\)$/);
		const background = () => document.documentElement.style.getPropertyValue("--nt-bg");
		expect(background()).toBe("#2e3440");
		await expect.poll(() => document.querySelectorAll(".theme-card").length).toBe(1);
		await userEvent.hover(element(".theme-card"));
		await expect.poll(background).toBe("#fdf6e3");
		await userEvent.unhover(element(".theme-card"));
		await expect.poll(background).toBe("#2e3440");
	},
);

it.each(["right", "centre"] as const)("closes with a click beside it: %s", async (placement) => {
	await page.viewport(1200, 800);
	const close = vi.fn();
	await open(placement, "confirmations", close);
	await expectBox(placement === "right" ? [520, 0, 680, 800] : [260, 80, 680, 640]);
	await userEvent.click(element(".settings-overlay"), { position: { x: 20, y: 400 } });
	expect(close).toHaveBeenCalledOnce();
});

it.each(["right", "centre"] as const)(
	"gives the keyboard back after a click beside it: %s",
	async (placement) => {
		await page.viewport(1200, 800);
		setActivePinia(createPinia());
		const themes = useThemeStore();
		themes.appearance = { ...themes.appearance, settingsPlacement: placement };
		vi.spyOn(useSettingsStore(), "loadCascade").mockResolvedValue();
		// Where the keyboard was: a terminal's textarea, here.
		const before = document.body.appendChild(document.createElement("textarea"));
		before.focus();
		const visible = ref(false);
		const root = document.body.appendChild(document.createElement("div"));
		app = createApp(() =>
			h(SettingsPanel, {
				visible: visible.value,
				onClose: () => {
					visible.value = false;
				},
			}),
		);
		app.use(getActivePinia()!);
		app.mount(root);
		visible.value = true;
		await expect
			.poll(() => document.querySelector(".settings-panel")?.contains(document.activeElement))
			.toBe(true);
		await userEvent.click(element(".settings-overlay"), { position: { x: 20, y: 400 } });
		await expect.poll(() => document.querySelector(".settings-panel")).toBeNull();
		expect(document.activeElement).toBe(before);
	},
);

it.each(["right", "centre"] as const)(
	"shows the whole choice in a narrow window: %s",
	async (placement) => {
		await page.viewport(700, 500);
		await open(placement, "appearance");
		const group = choice("centre").closest('[role="radiogroup"]')!;
		group.scrollIntoView({ block: "center" });
		const box = group.getBoundingClientRect();
		const detail = element(".settings-content").getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(detail.left);
		expect(box.right).toBeLessThanOrEqual(detail.right);
		expect(box.width).toBeGreaterThan(100);
	},
);

it("shows the panel on the right in a window too short for the margin", async () => {
	await page.viewport(1200, 400);
	await open("centre");
	await expectBox([520, 0, 680, 400]);
});

it("rings the chosen segment in a colour its fill does not hide", async () => {
	await page.viewport(1200, 800);
	await open("centre", "appearance");
	useThemeStore().applyTheme(BUNDLED_THEMES["one-half-dark"]!);
	await userEvent.click(choice("centre").closest("label")!);
	// The keyboard's focus, not the click's: away and back.
	await userEvent.keyboard("{ArrowLeft}{ArrowRight}");
	const segment = getComputedStyle(choice("centre").closest("label")!);
	expect(document.activeElement).toBe(choice("centre"));
	expect(segment.outlineStyle).toBe("solid");
	expect(segment.outlineWidth).toBe("2px");
	expect(segment.outlineColor).not.toBe(segment.backgroundColor);
});

it("opens in the centre from the choice the hub kept", async () => {
	mocks.hubFetch.mockImplementation(async (url: string) =>
		url.endsWith("/api/config/cascade")
			? Response.json({
					appearance: { ...DEFAULT_APPEARANCE, settingsPlacement: "centre" },
				})
			: new Response("[]", { status: 404 }),
	);
	await page.viewport(1200, 800);
	await open(undefined);
	await useThemeStore().reloadAppearance();
	await expectBox([260, 80, 680, 640]);
});

it("shows both options whole in a phone-wide window, in French", async () => {
	await page.viewport(360, 700);
	await open("centre", "appearance");
	await useDisplayLanguageStore().choose("fr");
	await nextTick();
	const detail = element(".settings-content");
	for (const value of ["right", "centre"]) {
		const option = choice(value).closest("label")!;
		option.scrollIntoView({ block: "center" });
		const box = option.getBoundingClientRect();
		const within = detail.getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(within.left);
		expect(box.right).toBeLessThanOrEqual(within.right);
		// Nor is its text cut inside it.
		expect(option.scrollWidth).toBeLessThanOrEqual(option.clientWidth);
	}
	localStorage.clear();
});
