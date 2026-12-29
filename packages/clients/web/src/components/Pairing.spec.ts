import { createPinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { hubFetch } from "../utils/hub-fetch.js";
import PairingCodeGenerator from "./PairingCodeGenerator.vue";
import PairingScreen from "./PairingScreen.vue";

vi.mock("../utils/hub-fetch.js", () => ({ hubFetch: vi.fn() }));

let app: App | null = null;
let root: HTMLElement;

function mount(component: typeof PairingScreen | typeof PairingCodeGenerator) {
	const pinia = createPinia();
	const onAuthenticated = vi.fn();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(component, { onAuthenticated }) });
	app.use(pinia);
	app.mount(root);
	return {
		auth: useAuthStore(pinia),
		language: useDisplayLanguageStore(pinia),
		onAuthenticated,
	};
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.useRealTimers();
	vi.mocked(hubFetch).mockReset();
});

it("translates a recognized refusal while preserving its raw pairing diagnostic and submitted code", async () => {
	vi.mocked(hubFetch).mockResolvedValueOnce(
		Response.json(
			{
				error: { code: "CODE_EXPIRED", message: "<detail> pairing record {code}" },
			},
			{ status: 410 },
		),
	);
	const { auth, language, onAuthenticated } = mount(PairingScreen);
	const input = root.querySelector<HTMLInputElement>(".code-input")!;
	input.value = "00001234";
	input.dispatchEvent(new Event("input"));
	await nextTick();
	root.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
	await vi.waitFor(() => {
		expect(root.querySelector("[role='alert']")?.textContent?.trim()).toBe(
			"Code has expired (CODE_EXPIRED): <detail> pairing record {code}",
		);
	});

	try {
		await language.choose("fr");
		await nextTick();
		expect(input.getAttribute("aria-label")).toBe("Code de jumelage");
		expect(input.value).toBe("");
		expect(root.querySelector("[role='alert']")?.textContent?.trim()).toBe(
			"Le code a expiré (CODE_EXPIRED) : <detail> pairing record {code}",
		);
		expect(root.querySelector("[role='alert'] detail")).toBeNull();
		expect(vi.mocked(hubFetch)).toHaveBeenCalledOnce();
		expect(vi.mocked(hubFetch).mock.calls[0]?.[0]).toMatch(/\/api\/pair\/verify$/);
		expect(vi.mocked(hubFetch).mock.calls[0]?.[1]?.body).toBe('{"code":"00001234"}');
		expect(auth.token).toBeNull();
		expect(onAuthenticated).not.toHaveBeenCalled();
	} finally {
		await language.choose("system");
	}
});

it("keeps a generated code and its expiry intact when the language changes", async () => {
	vi.useFakeTimers();
	const now = new Date("2025-03-04T12:00:00Z");
	vi.setSystemTime(now);
	vi.mocked(hubFetch).mockResolvedValueOnce(
		Response.json(
			{
				code: "00428670",
				expires_at: "2025-03-04T12:00:03Z",
			},
			{ status: 201 },
		),
	);
	const { language } = mount(PairingCodeGenerator);
	root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
	await vi.advanceTimersByTimeAsync(0);
	expect(root.querySelector(".code-value")?.textContent).toBe("00428670");
	expect(root.querySelector(".countdown-label")?.textContent).toBe("Expires in 3s");

	try {
		await vi.advanceTimersByTimeAsync(1_000);
		await language.choose("ja");
		await nextTick();
		expect(root.querySelector(".code-value")?.textContent).toBe("00428670");
		expect(root.querySelector(".countdown-label")?.textContent).toBe("有効期限まで 2 秒");
		expect(root.querySelector(".copy-btn")?.getAttribute("aria-label")).toBe("コードをコピー");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(root.querySelector(".code-display")).toBeNull();
		expect(root.querySelector<HTMLButtonElement>(".gen-btn")?.disabled).toBe(false);
		expect(vi.mocked(hubFetch)).toHaveBeenCalledOnce();
	} finally {
		await language.choose("system");
	}
});

describe("the name a browser gives itself (#96)", () => {
	const WINDOWS =
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)";
	const MAC =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
	const SAFARI = `${MAC} Version/18.1 Safari/605.1.15`;
	const IPHONE =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
	const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko)";
	const CHROME = "Chrome/143.0.0.0 Safari/537.36";
	const LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0";

	/** What the pairing screen sends with the code, from a browser that says `userAgent`. */
	async function sent(userAgent: string, touchPoints = 0, locale = "en-US"): Promise<unknown> {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
		vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(touchPoints);
		vi.mocked(hubFetch).mockResolvedValueOnce(new Response("{}", { status: 500 }));
		const { language } = mount(PairingScreen);
		try {
			await language.choose(locale);
			const input = root.querySelector<HTMLInputElement>(".code-input")!;
			input.value = "00001234";
			input.dispatchEvent(new Event("input"));
			await nextTick();
			root.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
			return JSON.parse(String(vi.mocked(hubFetch).mock.calls[0]?.[1]?.body));
		} finally {
			await language.choose("system");
			vi.restoreAllMocks();
		}
	}

	it.each([
		["Edge on Windows", `${WINDOWS} ${CHROME} Edg/143.0.0.0`, 0],
		["Chrome on Windows", `${WINDOWS} ${CHROME}`, 10],
		["Opera on Windows", `${WINDOWS} ${CHROME} OPR/127.0.0.0`, 0],
		["Edge on Android", `${ANDROID} Chrome/143.0.0.0 Mobile Safari/537.36 EdgA/143.0.0.0`, 5],
		["Samsung Internet on Android", `${ANDROID} SamsungBrowser/29.0 ${CHROME}`, 5],
		["Safari on macOS", SAFARI, 0],
		["Safari on iPad", SAFARI, 5],
		["Safari on iPhone", `${IPHONE} Version/18.1 Mobile/15E148 Safari/604.1`, 5],
		["Chrome on iPhone", `${IPHONE} CriOS/143.0.0.0 Mobile/15E148 Safari/604.1`, 5],
		["Firefox on Linux", LINUX, 0],
		[
			"Chrome on ChromeOS",
			`Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME}`,
			0,
		],
	])("sends %s", async (name, userAgent, touchPoints) => {
		expect(await sent(userAgent, touchPoints)).toEqual({ code: "00001234", name });
	});

	it("sends it in the language shown", async () => {
		expect(await sent(`${WINDOWS} ${CHROME} Edg/143.0.0.0`, 0, "fr")).toEqual({
			code: "00001234",
			name: "Edge sur Windows",
		});
	});

	it.each([
		["a browser that also says Chrome", `${WINDOWS} ${CHROME} Vivaldi/7.7`],
		["a browser with no word of ours", `${WINDOWS} Lynx/2.9`],
		["a system it does not know", LINUX.replace("X11; Linux x86_64", "Haiku")],
	])("sends no name for %s", async (_, userAgent) => {
		expect(await sent(userAgent)).toEqual({ code: "00001234" });
	});
});
