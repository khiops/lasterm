import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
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
