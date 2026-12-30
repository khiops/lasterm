/**
 * The wallpaper thumbnails' blobs on the desktop (#194): one load per listed file, and each blob
 * given back once nothing shows it. `settingsKeyboard.spec.ts` mounts this component too, for what
 * a screen reader is told; this is about the thumbnails' lifetime.
 */
import { type CascadeResponse, DEFAULT_PROFILE } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, nextTick } from "vue";

const mocks = vi.hoisted(() => ({
	hubFetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock("../../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import { useAuthStore } from "../../../stores/auth.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { type Scope, useSettingsStore } from "../../../stores/settings.js";
import { invalidateAsset, resetAssetHolderForTests } from "../../../utils/asset-holder.js";
import { setAssetTokenForTests, setHubPortForTests } from "../../../utils/hub-url.js";
import WallpaperCategory from "./WallpaperCategory.vue";

let app: App | null = null;
let root: HTMLElement;
let listed: string[];
let created: string[];
let revoked: string[];
/** Files whose load waits for the test, by name. */
let held: Map<string, () => void>;
let holdNext: Set<string>;

async function settle(): Promise<void> {
	for (let i = 0; i < 6; i++) await nextTick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	await nextTick();
}

async function mount(scope: Scope = "global", hostName?: string): Promise<void> {
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(WallpaperCategory, { scope, ...(hostName !== undefined && { hostName }) });
	app.mount(root);
	await settle();
}

function shown(): string[] {
	return [...root.querySelectorAll<HTMLImageElement>(".wallpaper-thumb img")].map(
		(img) => img.getAttribute("src") ?? "",
	);
}

function fileLoads(): string[] {
	return mocks.hubFetch.mock.calls
		.map(([url]) => new URL(url).pathname)
		.filter((path) => path.startsWith("/public/wallpapers/"));
}

beforeEach(() => {
	setActivePinia(createPinia());
	useAuthStore().setToken("bearer-1");
	Object.defineProperty(window, "__TAURI_INTERNALS__", {
		value: { invoke: () => undefined },
		configurable: true,
	});
	setHubPortForTests(4100);
	listed = ["dunes.jpg", "forest.png"];
	created = [];
	revoked = [];
	held = new Map();
	holdNext = new Set();
	let next = 0;
	vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
		const url = `blob:thumb/${++next}`;
		created.push(url);
		return url;
	});
	vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
		revoked.push(url);
	});
	mocks.hubFetch.mockReset();
	mocks.hubFetch.mockImplementation(async (url, init) => {
		const path = new URL(url, "http://hub").pathname;
		if (path === "/api/wallpapers") return Response.json({ wallpapers: [...listed] });
		if (init?.method === "DELETE") {
			listed = listed.filter((name) => `/api/wallpapers/${encodeURIComponent(name)}` !== path);
			return Response.json({ ok: true });
		}
		const name = decodeURIComponent(path.split("/").pop() ?? "");
		if (holdNext.delete(name)) {
			return new Promise<Response>((resolve) =>
				held.set(name, () => resolve(new Response("img", { status: 200 }))),
			);
		}
		return new Response("img", { status: 200 });
	});
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	resetAssetHolderForTests();
	setHubPortForTests(null);
	Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
	vi.restoreAllMocks();
	document.documentElement.removeAttribute("lang");
	localStorage.removeItem("lasterm:display-language");
});

describe("wallpaper thumbnails on the desktop (#194)", () => {
	it("updates wallpaper labels without changing the displayed filename or reloading the image", async () => {
		listed = ["forest{host}.png"];
		await mount();
		const image = root.querySelector(".wallpaper-thumb img");

		// Choose a browser-local language; the desktop fixture deliberately provides no preference IPC.
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		const language = useDisplayLanguageStore();
		await language.initialize();
		await language.choose("fr");
		await settle();

		expect(root.querySelector(".wallpaper-thumb img")).toBe(image);
		expect(image?.getAttribute("alt")).toBe("forest{host}.png");
		expect(root.querySelector(".wallpaper-delete")?.getAttribute("aria-label")).toBe(
			"Supprimer l’arrière-plan forest{host}.png",
		);
		expect(fileLoads()).toEqual(["/public/wallpapers/forest%7Bhost%7D.png"]);
	});

	it("shows a host the background it inherits, and gives it back on reset (#1378)", async () => {
		const settings = useSettingsStore();
		const terminal = {
			defaults: { ...DEFAULT_PROFILE, backgroundMode: "solid" },
			global: { backgroundMode: "image", wallpaper: "forest.png", wallpaperBlur: 12 },
			host: { wallpaperBlur: 3 },
			channel: { backgroundMode: "transparent", wallpaperBlur: 7 },
			resolved: { ...DEFAULT_PROFILE, backgroundMode: "transparent", wallpaperBlur: 7 },
		};
		settings.cascade = { terminal } as unknown as CascadeResponse;
		await mount("host");
		const blur = () => root.querySelectorAll<HTMLInputElement>('input[type="range"]')[0]!;
		expect(root.querySelector("select")?.value).toBe("image");
		expect(blur().disabled).toBe(false);
		expect(blur().value).toBe("3");
		blur().closest(".setting-row")?.querySelector<HTMLButtonElement>(".reset-button")?.click();
		await nextTick();
		expect(blur().value).toBe("12");
		// The picture it inherits is the one marked.
		const marked = [...root.querySelectorAll('.wallpaper-thumb[aria-pressed="true"] img')];
		expect(marked.map((img) => img.getAttribute("alt"))).toEqual(["forest.png"]);
	});

	it("tells a terminal which host the value of each row comes from (#1378)", async () => {
		const settings = useSettingsStore();
		const host = {
			backgroundMode: "image",
			wallpaper: "forest.png",
			wallpaperBlur: 3,
			wallpaperDim: 40,
			windowEffect: "none",
		};
		const terminal = {
			defaults: DEFAULT_PROFILE,
			global: {},
			host,
			channel: {},
			resolved: { ...DEFAULT_PROFILE, ...host },
		};
		settings.cascade = { terminal } as unknown as CascadeResponse;
		await mount("channel", "build-box");
		const sources = [...root.querySelectorAll(".setting-inherited")].map(
			(line) => line.textContent,
		);
		expect(sources.length).toBeGreaterThanOrEqual(3);
		for (const source of sources) expect(source).toContain("from Host: build-box");
	});

	it("loads each listed file once, however often the grid renders or the list reloads", async () => {
		listed = ["dunes.jpg", "forest.png", "extra.png"];
		await mount();
		root.querySelector<HTMLButtonElement>(".wallpaper-thumb")?.click();
		await settle();
		// Deleting one reloads the list: the others must not load again.
		root.querySelector<HTMLButtonElement>('[aria-label="Delete wallpaper extra.png"]')?.click();
		await settle();

		expect(fileLoads().sort()).toEqual([
			"/public/wallpapers/dunes.jpg",
			"/public/wallpapers/extra.png",
			"/public/wallpapers/forest.png",
		]);
		expect(shown()).toHaveLength(2);
	});

	it("gives back a deleted file's thumbnail, and every thumbnail when Settings closes", async () => {
		await mount();
		const [dunesUrl] = shown();

		root.querySelector<HTMLButtonElement>('[aria-label="Delete wallpaper dunes.jpg"]')?.click();
		await settle();

		expect(revoked).toEqual([dunesUrl]);
		app?.unmount();
		app = null;
		expect([...revoked].sort()).toEqual([...created].sort());
	});

	it("never shows a thumbnail that arrives after Settings closed", async () => {
		holdNext.add("dunes.jpg");
		await mount();
		expect(held.has("dunes.jpg")).toBe(true);
		app?.unmount();
		app = null;

		held.get("dunes.jpg")?.();
		await settle();

		expect(created).toHaveLength(2);
		expect([...revoked].sort()).toEqual([...created].sort());
	});

	it("never shows a thumbnail that arrives after its file left the list", async () => {
		holdNext.add("dunes.jpg");
		await mount();
		expect(held.has("dunes.jpg")).toBe(true);
		root.querySelector<HTMLButtonElement>('[aria-label="Delete wallpaper dunes.jpg"]')?.click();
		await settle();

		held.get("dunes.jpg")?.();
		await settle();

		const dunesUrl = created.find((url) => !shown().includes(url));
		expect(created).toHaveLength(2);
		expect(dunesUrl).toBeDefined();
		expect(revoked).toEqual([dunesUrl]);
		expect(shown()).toHaveLength(1);
	});

	it("gives the old thumbnail back as soon as a same-name upload replaces it", async () => {
		await mount();
		const before = shown();
		holdNext.add("forest.png");

		invalidateAsset("wallpapers", "forest.png");
		await settle();

		expect(revoked).toEqual([before[1]]);
		expect(shown()[1]).toBe("");
		held.get("forest.png")?.();
		await settle();
		expect(shown()[1]).toMatch(/^blob:thumb\//);
	});

	it("shows no thumbnail when a same-name upload cannot be loaded", async () => {
		await mount();
		const before = shown();
		mocks.hubFetch.mockImplementationOnce(async () => new Response("gone", { status: 404 }));

		invalidateAsset("wallpapers", "dunes.jpg");
		await settle();

		expect(shown()[0]).toBe("");
		expect(revoked).toEqual([before[0]]);
	});

	it("loads a listed file again after a same-name upload, and gives back the old blob", async () => {
		await mount();
		const before = shown();

		invalidateAsset("wallpapers", "forest.png");
		await settle();

		expect(fileLoads().filter((path) => path.endsWith("forest.png"))).toHaveLength(2);
		expect(shown()).not.toEqual(before);
		expect(revoked).toEqual([before[1]]);
	});

	it("never shows the old file when a same-name upload lands while it still loads", async () => {
		holdNext.add("forest.png");
		await mount();

		invalidateAsset("wallpapers", "forest.png");
		await settle();
		const fresh = shown()[1];
		held.get("forest.png")?.();
		await settle();

		expect(shown()[1]).toBe(fresh);
		expect(fresh?.startsWith("blob:thumb/")).toBe(true);
		expect(revoked).toHaveLength(1);
		expect(revoked[0]).not.toBe(fresh);
	});
});

describe("wallpaper thumbnails in a browser (#96)", () => {
	it("take the new key once the hub has started again", async () => {
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		setAssetTokenForTests("first");
		await mount();
		expect(
			shown().map((src) => new URL(src, "http://hub").searchParams.get("asset_token")),
		).toEqual(["first", "first"]);
		setAssetTokenForTests("next");
		await settle();
		expect(
			shown().map((src) => new URL(src, "http://hub").searchParams.get("asset_token")),
		).toEqual(["next", "next"]);
		setAssetTokenForTests(null);
	});
});
