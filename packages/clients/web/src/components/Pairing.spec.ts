import { createPinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { hubFetch } from "../utils/hub-fetch.js";
import PairingCodeGenerator from "./PairingCodeGenerator.vue";
import PairingScreen from "./PairingScreen.vue";

vi.mock("../utils/hub-fetch.js", () => ({ hubFetch: vi.fn() }));

/** What the hub answers /api/health, which the pairing screen asks on its own; null: no answer. */
let health: object | null = {};
/** Its answers to the other requests, in order. */
let answers: Response[] = [];
/** The remote access, which the dialog that gives a code reads on its own. */
let access: object | null = {};
/** What its answer waits for. */
let accessHeld: Promise<void> | null = null;

beforeEach(() => {
	health = {};
	answers = [];
	access = { state: "off", address: null };
	accessHeld = null;
	vi.mocked(hubFetch).mockImplementation(async (url) => {
		if (String(url).endsWith("/api/health")) {
			if (health === null) throw new TypeError("Failed to fetch");
			return Response.json({ status: "ok", ...health });
		}
		if (String(url).endsWith("/api/access")) {
			await accessHeld;
			return access === null ? new Response(null, { status: 503 }) : Response.json(access);
		}
		const answer = answers.shift();
		if (answer === undefined) throw new Error(`not expected: ${url}`);
		return answer;
	});
});

/** The requests made, those for /api/health and /api/access aside. */
const requests = () =>
	vi.mocked(hubFetch).mock.calls.filter(([url]) => !/\/api\/(health|access)$/.test(String(url)));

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
	answers.push(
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
		expect(requests()).toHaveLength(1);
		expect(requests()[0]?.[0]).toMatch(/\/api\/pair\/verify$/);
		expect(requests()[0]?.[1]?.body).toBe('{"code":"00001234"}');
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
	answers.push(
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
		expect(requests()).toHaveLength(1);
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
		answers.push(new Response("{}", { status: 500 }));
		const { language } = mount(PairingScreen);
		try {
			await language.choose(locale);
			const input = root.querySelector<HTMLInputElement>(".code-input")!;
			input.value = "00001234";
			input.dispatchEvent(new Event("input"));
			await nextTick();
			root.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
			return JSON.parse(String(requests()[0]?.[1]?.body));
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

describe("the box that trusts this device (#96)", () => {
	const box = () => root.querySelector<HTMLInputElement>(".pairing-trust input[type='checkbox']");
	const label = () => root.querySelector(".pairing-trust label")?.textContent?.trim();
	const advice = () =>
		document.getElementById(box()?.getAttribute("aria-describedby") ?? "")?.textContent?.trim();
	const offered = () => vi.waitFor(() => expect(box()).not.toBeNull());
	const healthAsked = () =>
		vi.mocked(hubFetch).mock.calls.filter(([url]) => String(url).endsWith("/api/health")).length;

	/** Submit a code that the hub refuses, and give what was sent with it. */
	async function submit(): Promise<unknown> {
		answers.push(
			Response.json({ error: { code: "CODE_EXPIRED", message: "expired" } }, { status: 410 }),
		);
		const input = root.querySelector<HTMLInputElement>(".code-input")!;
		input.value = "00001234";
		input.dispatchEvent(new Event("input"));
		await nextTick();
		root.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
		const before = healthAsked();
		await vi.waitFor(() => expect(healthAsked()).toBe(before + 1));
		await nextTick();
		return JSON.parse(String(requests().at(-1)?.[1]?.body));
	}

	it.each([
		[90, "Trust this device for 90 days"],
		[1, "Trust this device for 1 day"],
		[0, "Trust this device until it is removed"],
	])("is there, not ticked, with its advice, when the hub offers %i days", async (days, text) => {
		health = { trust_days: days };
		mount(PairingScreen);
		await offered();
		expect(box()?.checked).toBe(false);
		expect(label()).toBe(text);
		expect(advice()).toMatch(/^It will reconnect without a code, even after Lasterm restarts\. /);
		expect(advice()).toContain("not if other people have an account on the computer");
		const under = box()?.compareDocumentPosition(
			document.getElementById("pairing-trust-advice") as HTMLElement,
		);
		expect(under).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(advice()?.endsWith("This time starts again at each use.")).toBe(days > 0);
	});

	it("is not there, nor its advice, when the hub offers none", async () => {
		mount(PairingScreen);
		await vi.waitFor(() => expect(healthAsked()).toBe(1));
		await nextTick();
		await nextTick();
		expect(root.querySelector(".pairing-trust")).toBeNull();
		expect(root.textContent).not.toContain("It will reconnect without a code");
	});

	it("is sent only when it is ticked", async () => {
		health = { trust_days: 90 };
		mount(PairingScreen);
		await offered();
		expect(await submit()).not.toHaveProperty("trust");
		box()?.click();
		expect(await submit()).toMatchObject({ code: "00001234", trust: true });
	});

	it("comes once the hub answers, and is ticked no longer when its offer changed", async () => {
		vi.useFakeTimers();
		health = null;
		mount(PairingScreen);
		await vi.advanceTimersByTimeAsync(0);
		expect(box()).toBeNull();
		health = { trust_days: 90 };
		await vi.advanceTimersByTimeAsync(3_000);
		vi.useRealTimers();
		await offered();
		box()?.click();
		await nextTick();

		health = { trust_days: 30 };
		await submit();
		await vi.waitFor(() => expect(label()).toBe("Trust this device for 30 days"));
		expect(box()?.checked).toBe(false);
		health = {};
		await submit();
		await vi.waitFor(() => expect(box()).toBeNull());
		expect(await submit()).not.toHaveProperty("trust");
	});
});

it("says where to find a code, and the command of a computer without a screen", async () => {
	mount(PairingScreen);
	const said = [...root.querySelectorAll(".pairing-subtitle")].map((one) =>
		one.textContent?.replace(/\s+/g, " ").trim(),
	);
	expect(said).toEqual([
		"On the computer where Lasterm runs, open Settings, Devices, then “Pair a device”. Enter the code shown there.",
		"If it has no screen, run the command “pair” of the program that runs there, for example: ./lasterm-hub pair",
	]);
});

describe("the dialog that gives a code", () => {
	const address = () => root.querySelector(".device-address");

	it("shows the address and the advice before the code while the remote access is open", async () => {
		access = { state: "open", address: "https://desk.example.ts.net" };
		answers.push(Response.json({ code: "00428670" }, { status: 201 }));
		mount(PairingCodeGenerator);
		await vi.waitFor(() => expect(address()).not.toBeNull());
		root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
		await vi.waitFor(() => expect(root.querySelector(".code-value")).not.toBeNull());

		expect(address()?.querySelector("code")?.textContent).toBe("https://desk.example.ts.net");
		expect(address()?.textContent).toContain(
			"If the browser warns about the certificate, stop there.",
		);
		expect(address()?.compareDocumentPosition(root.querySelector(".code-value") as Element)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
	});

	it("waits for the address before it gives the code", async () => {
		access = { state: "open", address: "https://desk.example.ts.net" };
		let give: () => void = () => {};
		accessHeld = new Promise((resolve) => (give = resolve));
		onTestFinished(() => give());
		answers.push(Response.json({ code: "00428670" }, { status: 201 }));
		mount(PairingCodeGenerator);
		root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(root.querySelector(".code-value")).toBeNull();

		give();
		await vi.waitFor(() => expect(root.querySelector(".code-value")).not.toBeNull());
		expect(address()).not.toBeNull();
	});

	it("gives no code while the remote access cannot be read, and says why", async () => {
		access = null;
		answers.push(Response.json({ code: "00428670" }, { status: 201 }));
		mount(PairingCodeGenerator);
		root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
		await vi.waitFor(() => expect(root.textContent).toContain("The hub answered 503."));
		expect(root.querySelector(".code-value")).toBeNull();
	});

	it("takes the address away once the access is closed", async () => {
		access = { state: "open", address: "https://desk.example.ts.net" };
		answers.push(Response.json({ code: "00428670" }, { status: 201 }));
		mount(PairingCodeGenerator);
		await vi.waitFor(() => expect(address()).not.toBeNull());
		access = { state: "off", address: "https://desk.example.ts.net" };
		root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
		await vi.waitFor(() => expect(root.querySelector(".code-value")).not.toBeNull());
		expect(address()).toBeNull();
	});

	it.each([null, { state: "blocked", address: "https://desk.example.ts.net" }])(
		"reads the access again with the code: %j at first",
		async (first) => {
			access = first;
			answers.push(Response.json({ code: "00428670" }, { status: 201 }));
			mount(PairingCodeGenerator);
			await new Promise((resolve) => setTimeout(resolve, 20));
			access = { state: "open", address: "https://desk.example.ts.net" };
			root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
			await vi.waitFor(() => expect(root.querySelector(".code-value")).not.toBeNull());
			expect(address()).not.toBeNull();
		},
	);

	it("gives the keyboard to the code's copy button, not to the address's", async () => {
		access = { state: "open", address: "https://desk.example.ts.net" };
		answers.push(Response.json({ code: "00428670" }, { status: 201 }));
		mount(PairingCodeGenerator);
		await vi.waitFor(() => expect(address()).not.toBeNull());
		const generate = root.querySelector<HTMLButtonElement>(".gen-btn");
		generate?.focus();
		generate?.click();
		await vi.waitFor(() => expect(root.querySelector(".code-value")).not.toBeNull());
		await vi.waitFor(() => expect(document.activeElement).toBe(root.querySelector(".copy-btn")));
	});

	it.each(["off", "blocked"])("gives the code alone while it is %s", async (state) => {
		access = { state, address: "https://desk.example.ts.net" };
		answers.push(Response.json({ code: "00428670" }, { status: 201 }));
		mount(PairingCodeGenerator);
		root.querySelector<HTMLButtonElement>(".gen-btn")?.click();
		await vi.waitFor(() => expect(root.querySelector(".code-value")?.textContent).toBe("00428670"));
		expect(address()).toBeNull();
	});
});
