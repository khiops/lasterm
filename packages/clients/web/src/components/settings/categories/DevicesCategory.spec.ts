/**
 * Settings › Devices (#96): who the page lists and what each row says, the list followed while the
 * page is shown, and what is asked of the hub for one device, several, or all the others.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAuthStore } from "../../../stores/auth.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useSessionStore } from "../../../stores/session.js";
import DevicesCategory from "./DevicesCategory.vue";

const mocks = vi.hoisted(() => ({ hubFetch: vi.fn() }));
vi.mock("../../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));
vi.mock("../../../utils/hub-url.js", () => ({
	hubBaseUrl: () => "https://hub.test",
	hubWsUrl: () => "wss://hub.test",
}));

/** A credential as the hub writes it on the wire. */
interface Wire {
	id: string;
	label: string;
	created_at: string;
	expires_at: string | null;
	revoked_at: string | null;
	swept_at: string | null;
	last_used_at: string | null;
	windows: number;
	connected_since: string | null;
	current: boolean;
}

const at = (...date: [number, number, number, number, number]) => new Date(...date).toISOString();
const PAST = at(2026, 0, 1, 9, 0);

function credential(id: string, label: string, fields: Partial<Wire> = {}): Wire {
	return {
		id,
		label,
		created_at: at(2026, 0, 2, 9, 0),
		expires_at: null,
		revoked_at: null,
		swept_at: null,
		last_used_at: null,
		windows: 0,
		connected_since: null,
		current: false,
		...fields,
	};
}
const connected = (id: string, label: string, fields: Partial<Wire> = {}) =>
	credential(id, label, { windows: 1, connected_since: at(2026, 0, 10, 13, 40), ...fields });

/** A request the hub has not answered yet. */
type Held = { resolve: (response: Response) => void; reject: (error: Error) => void };

/** What the hub holds, changed by the tests as another client would. */
let hub: Wire[];
/** Answers a test sets for one request, by "METHOD path"; the hub's own otherwise. */
let answers: Map<string, () => Response | Promise<Response>>;
let requests: string[];
const TOKEN = "page-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const list = () => json({ tokens: hub });
const refusal = (status: number, message: string) =>
	json({ error: { code: "REFUSED", message } }, status);

let app: App | null = null;
let root: HTMLElement;

const flush = async (ms = 0) => {
	await vi.advanceTimersByTimeAsync(ms);
	await nextTick();
};
const words = (el: Element | null | undefined) =>
	el?.textContent?.replace(/\s+/g, " ").trim() ?? null;
/** What each row says, one text after the other. */
const rows = () =>
	[...root.querySelectorAll("li")].map((el) => {
		const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		const said: string[] = [];
		while (texts.nextNode()) said.push(texts.currentNode.textContent?.trim() ?? "");
		return said.filter((part) => part !== "").join(" ");
	});
const row = (id: string) => root.querySelector<HTMLElement>(`li[data-device="${id}"]`);
const status = () => words(root.querySelector('[role="status"]'));
const alerts = (within: Element | null = root) =>
	[...(within?.querySelectorAll('[role="alert"]') ?? [])].map(words);
const buttons = (within: ParentNode | null | undefined) =>
	[...(within?.querySelectorAll<HTMLButtonElement>("button") ?? [])].map(words);
const bar = () => root.querySelector<HTMLElement>(".devices-bar");
async function click(label: string, within: ParentNode | null = bar()) {
	const found = [...(within?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
		(el) => words(el) === label,
	);
	if (!found) throw new Error(`no button ${label}`);
	found.click();
	await flush();
}
async function tick(id: string) {
	const box = row(id)?.querySelector<HTMLInputElement>('input[type="checkbox"]');
	if (!box) throw new Error(`no box for ${id}`);
	box.click();
	await flush();
}
const ticks = () =>
	[...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
		.filter((box) => box.checked)
		.map((box) => box.closest("li")?.dataset.device);
const dialog = () => document.querySelector<HTMLElement>(".confirm-dialog");
const reads = () => requests.filter((request) => request === "GET").length;
const actions = () => requests.filter((request) => request !== "GET");
const reply = (request: string, answer: () => Response | Promise<Response>) =>
	answers.set(request, answer);

async function mount() {
	const pinia = createPinia();
	setActivePinia(pinia);
	useAuthStore().token = TOKEN;
	useSessionStore().authenticated = true;
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(DevicesCategory) });
	app.use(pinia);
	app.mount(root);
	await flush();
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(2026, 0, 10, 14, 30));
	hub = [
		connected("primary", "Primary", { current: true, connected_since: at(2026, 0, 9, 8, 5) }),
		connected("edge", "Edge on Windows"),
		credential("firefox", "Firefox on Linux", { last_used_at: at(2026, 0, 3, 10, 0) }),
	];
	answers = new Map();
	requests = [];
	mocks.hubFetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
		if (new Headers(init?.headers).get("Authorization") !== `Bearer ${TOKEN}`)
			return refusal(401, "no token");
		const path = url.replace("https://hub.test/api/auth/tokens", "");
		const request = `${init?.method ?? "GET"} ${path}`.trim();
		requests.push(request);
		const answer = answers.get(request);
		if (answer) return answer();
		if (request === "GET") return list();
		const [, id, verb] = path.split("/");
		if (init?.method === "POST" && verb === "disconnect")
			hub = hub.map((one) =>
				one.id === id ? { ...one, windows: 0, connected_since: null, last_used_at: PAST } : one,
			);
		else hub = hub.filter((one) => one.id !== id);
		return json({ ok: true });
	});
});

afterEach(async () => {
	app?.unmount();
	app = null;
	root?.remove();
	await useDisplayLanguageStore().choose("system");
	vi.useRealTimers();
});

describe("Settings › Devices: the list", () => {
	it("shows who is connected, then who can come back, and nobody else", async () => {
		hub = [
			credential("never", "Safari on iPad"),
			credential("new", "Firefox on Linux", { created_at: at(2026, 0, 10, 14, 0) }),
			credential("lastyear", "", { last_used_at: at(2025, 11, 21, 10, 0) }),
			connected("primary", "Primary", { current: true, connected_since: at(2026, 0, 9, 8, 5) }),
			credential("removed", "Removed", { revoked_at: PAST }),
			credential("swept", "Swept", { swept_at: PAST }),
			credential("expired", "Expired", { expires_at: PAST }),
			connected("edge", "Edge on Windows", { windows: 2, expires_at: PAST }),
			credential("today", "Paired from 192.0.2.7", {
				last_used_at: at(2026, 0, 10, 11, 15),
				expires_at: at(2026, 3, 1, 0, 0),
			}),
		];
		await mount();

		expect(rows()).toEqual([
			"Desktop app This window Connected since January 9 at 08:05 AM",
			"Edge on Windows Connected since 01:40 PM, 2 windows Disconnect Remove",
			"Safari on iPad Paired: January 2 Remove",
			"Firefox on Linux Paired: January 10 Remove",
			"Unnamed device Last seen: December 21, 2025 Remove",
			"Paired from 192.0.2.7 Last seen: 11:15 AM Remove",
		]);
		const [here, away] = [...root.querySelectorAll("ul")];
		expect(here?.querySelectorAll("li")).toHaveLength(2);
		expect(words(away?.previousElementSibling)).toBe("Paired, not connected");
		expect(status()).toBe("2 connected");
		// The person's own row cannot be chosen.
		expect(row("primary")?.querySelector("input")).toBeNull();
	});

	it("speaks the language shown", async () => {
		hub.push(credential("ip", "Paired from 192.0.2.7"));
		await mount();
		await useDisplayLanguageStore().choose("fr");
		await flush();

		expect(rows()[1]).toBe("Edge on Windows Connecté depuis 13:40 Déconnecter Retirer");
		expect(rows()[3]).toBe("Jumelé depuis 192.0.2.7 Jumelé : 2 janvier Retirer");
		expect(status()).toBe("2 connectés");
	});

	it("offers no Remove on the desktop app, and shows it no more once disconnected", async () => {
		hub = [
			connected("primary", "Primary"),
			connected("edge", "Edge on Windows", { current: true }),
			connected("same", "Primary"),
		];
		await mount();
		expect(buttons(row("primary"))).toEqual(["Disconnect"]);
		// Known by its id: a browser may bear any name. This one cannot choose itself.
		expect(buttons(row("same"))).toEqual(["Disconnect", "Remove"]);
		expect(row("edge")?.querySelector("input, button")).toBeNull();

		await click("Disconnect", row("primary"));

		expect(actions()).toEqual(["POST /primary/disconnect"]);
		expect(rows()).toEqual([
			"Edge on Windows This window Connected since 01:40 PM",
			"Primary Connected since 01:40 PM Disconnect Remove",
		]);
	});

	it("shows a device that connects within 5 s", async () => {
		await mount();
		hub.push(connected("ipad", "Safari on iPad"));

		await flush(5_000);

		expect(row("ipad")).not.toBeNull();
	});

	it("reads nothing once the page is left", async () => {
		await mount();
		app?.unmount();
		app = null;
		await flush(20_000);
		expect(reads()).toBe(1);
	});

	it("reads nothing once an action ends after the page is left", async () => {
		await mount();
		let answer: (response: Response) => void = () => {};
		reply("POST /edge/disconnect", () => new Promise((resolve) => (answer = resolve)));
		await click("Disconnect", row("edge"));
		app?.unmount();
		app = null;

		answer(json({ ok: true }));
		await flush(20_000);

		expect(reads()).toBe(1);
	});

	it("reads nothing once an action ends after its window lost the connection", async () => {
		await mount();
		let answer: (response: Response) => void = () => {};
		reply("POST /edge/disconnect", () => new Promise((resolve) => (answer = resolve)));
		await click("Disconnect", row("edge"));
		useSessionStore().authenticated = false;

		answer(json({ ok: true }));
		await flush(20_000);

		expect(reads()).toBe(1);
	});

	it("reads nothing while its window is disconnected, and at once when it is back", async () => {
		await mount();
		useSessionStore().authenticated = false;
		await flush(20_000);
		expect(reads()).toBe(1);

		useSessionStore().authenticated = true;
		await flush();
		expect(reads()).toBe(2);
	});

	it("asks for one reading at a time when they are slow, and still acts meanwhile", async () => {
		await mount();
		reply("GET", () => new Promise(() => {}));
		await flush(25_000);
		expect(reads()).toBe(2);

		answers.clear();
		await click("Disconnect", row("edge"));
		expect(actions()).toEqual(["POST /edge/disconnect"]);
		expect(rows()[1]).toBe("Edge on Windows Last seen: January 1 Remove");
	});

	it("gives up a reading left without an answer, and reads again", async () => {
		await mount();
		mocks.hubFetch.mockImplementationOnce(
			(_url: string, init: RequestInit) =>
				new Promise((_, reject) =>
					init.signal?.addEventListener("abort", () => reject(new Error("no answer"))),
				),
		);
		await flush(5_000 + 27_000);
		expect(alerts()).toEqual(["The devices could not be read: no answer"]);
		expect(rows()).toHaveLength(3);

		await flush(5_000);
		expect(alerts()).toEqual([]);
	});

	it("says why the devices could not be read", async () => {
		reply("GET", () => refusal(503, "the store is busy"));
		await mount();
		expect(alerts()).toEqual(["The devices could not be read: the store is busy"]);
		expect(rows()).toEqual([]);
	});

	it("does not let a reading asked for before an action undo its result", async () => {
		await mount();
		const before = list();
		let late: (response: Response) => void = () => {};
		reply("GET", () => new Promise((resolve) => (late = resolve)));
		await flush(5_000);
		answers.clear();

		await click("Disconnect", row("edge"));
		const after = "Edge on Windows Last seen: January 1 Remove";
		expect(rows()[1]).toBe(after);
		late(before);
		await flush();

		expect(rows()[1]).toBe(after);
	});
});

describe("Settings › Devices: disconnecting and removing", () => {
	it("disconnects every connected device but this one when none is ticked", async () => {
		hub.push(connected("ipad", "Safari on iPad"));
		await mount();

		await click("Disconnect all the others");

		expect(actions()).toEqual(["POST /edge/disconnect", "POST /ipad/disconnect"]);
		expect(status()).toBe("Edge on Windows and Safari on iPad: disconnected");
		expect(buttons(bar())).toEqual([]);
	});

	it("disconnects the desktop app, not itself, from a browser", async () => {
		hub = [
			connected("primary", "Primary"),
			connected("edge", "Edge on Windows", { current: true }),
			connected("ipad", "Safari on iPad"),
		];
		await mount();

		await click("Disconnect all the others");

		expect(actions()).toEqual(["POST /primary/disconnect", "POST /ipad/disconnect"]);
	});

	it.each([
		["the answer", (end: Held) => end.resolve(json({ ok: true }))],
		["the loss of the answer", (end: Held) => end.reject(new Error("connection lost"))],
	])("shows a device as it is after %s, with the next still to come", async (_, finish) => {
		hub.push(connected("ipad", "Safari on iPad"), connected("pixel", "Chrome on Android"));
		await mount();
		const ends: Held[] = [];
		const held = () => new Promise<Response>((resolve, reject) => ends.push({ resolve, reject }));
		const lists: ((response: Response) => void)[] = [];
		reply("POST /ipad/disconnect", held);
		reply("POST /pixel/disconnect", held);
		onTestFinished(() => {
			for (const answered of lists) answered(list());
			for (const end of ends) end.resolve(json({ ok: true }));
		});

		await click("Disconnect all the others");
		expect(rows()).toContain("Edge on Windows Last seen: January 1 Remove");

		// A reading asked for before the second one is done, answered after.
		const before = list();
		reply("GET", () => new Promise((resolve) => lists.push(resolve)));
		await flush(5_000);
		expect(lists).toHaveLength(1);
		answers.delete("GET");
		hub = hub.map((one) =>
			one.id === "ipad" ? { ...one, windows: 0, connected_since: null, last_used_at: PAST } : one,
		);
		if (ends[0]) finish(ends[0]);
		await flush();
		const after = "Safari on iPad Last seen: January 1 Remove";
		expect(rows()).toContain(after);
		lists[0]?.(before);
		await flush();

		expect(rows()).toContain(after);
	});

	it("disconnects the ticked devices that are connected", async () => {
		await mount();
		await tick("edge");
		await tick("firefox");
		expect(status()).toBe("2 devices ticked");

		await click("Disconnect");

		expect(actions()).toEqual(["POST /edge/disconnect"]);
		expect(ticks()).toEqual([]);
	});

	it("offers no disconnection when no ticked device is connected", async () => {
		await mount();
		await tick("firefox");
		expect(bar()?.querySelector<HTMLButtonElement>('[data-control="disconnect"]')?.disabled).toBe(
			true,
		);
		await click("Untick all");
		expect(ticks()).toEqual([]);
		expect(buttons(bar())).toEqual(["Disconnect all the others"]);
	});

	it("asks before it removes the ticked devices", async () => {
		await mount();
		await tick("edge");
		await tick("firefox");

		await click("Remove");
		expect(actions()).toEqual([]);
		expect(words(dialog()?.querySelector("h2"))).toBe("Remove 2 devices?");
		expect(words(dialog()?.querySelector("p"))).toBe(
			"Edge on Windows and Firefox on Linux are disconnected at once. To come back, they will need a new code. Your terminals keep running.",
		);
		// Paired meanwhile: the list is read again at once.
		hub.push(credential("ipad", "Safari on iPad"));
		await click("Remove", dialog());

		expect(actions()).toEqual(["DELETE /edge", "DELETE /firefox"]);
		expect(rows()).toHaveLength(2);
		expect(row("ipad")).not.toBeNull();
		expect(status()).toBe("Edge on Windows and Firefox on Linux: removed");
		expect(dialog()).toBeNull();
	});

	it("removes nothing on Cancel", async () => {
		await mount();
		await click("Remove", row("edge"));
		expect(words(dialog()?.querySelector("h2"))).toBe("Remove Edge on Windows?");

		await click("Cancel", dialog());

		expect(actions()).toEqual([]);
		expect(dialog()).toBeNull();
		expect(rows()).toHaveLength(3);
	});

	it.each([
		["the hub refuses", () => refusal(500, "the store is busy"), "Not removed: the store is busy"],
		[
			"nothing answers",
			() => Promise.reject(new Error("connection refused")),
			"Not confirmed: connection refused",
		],
	])("keeps a device ticked with the error when %s, and goes on", async (_, answer, error) => {
		await mount();
		await tick("edge");
		await tick("firefox");
		reply("DELETE /edge", answer);

		await click("Remove");
		await click("Remove", dialog());

		expect(actions()).toEqual(["DELETE /edge", "DELETE /firefox"]);
		expect(alerts(row("edge"))).toEqual([error]);
		expect(ticks()).toEqual(["edge"]);
		expect(row("firefox")).toBeNull();

		// The device goes by itself: nothing of it stays.
		hub = hub.filter((one) => one.id !== "edge");
		await flush(5_000);
		expect(alerts()).toEqual([]);
		expect(status()).toBe("Firefox on Linux: removed");
	});

	it("keeps the tick and the error of the other rows", async () => {
		hub.push(connected("ipad", "Safari on iPad"));
		await mount();
		await tick("firefox");
		reply("POST /edge/disconnect", () => refusal(500, "the store is busy"));
		await click("Disconnect", row("edge"));

		await click("Disconnect", row("ipad"));

		expect(ticks().sort()).toEqual(["edge", "firefox"]);
		expect(alerts(row("edge"))).toEqual(["Not disconnected: the store is busy"]);
	});

	it("removes none of several on Cancel", async () => {
		await mount();
		await tick("edge");
		await tick("firefox");
		await click("Remove");

		await click("Cancel", dialog());

		expect(actions()).toEqual([]);
		expect(ticks()).toEqual(["edge", "firefox"]);
	});

	it("goes on with the next one when the hub refuses to disconnect the first", async () => {
		hub.push(connected("ipad", "Safari on iPad"));
		await mount();
		await tick("edge");
		await tick("ipad");
		reply("POST /edge/disconnect", () => refusal(500, "the store is busy"));

		await click("Disconnect");

		expect(actions()).toEqual(["POST /edge/disconnect", "POST /ipad/disconnect"]);
		expect(alerts(row("edge"))).toEqual(["Not disconnected: the store is busy"]);
		expect(ticks()).toEqual(["edge"]);
	});

	it("gives up a request left without an answer, and goes on with the next", async () => {
		hub.push(connected("ipad", "Safari on iPad"));
		await mount();
		const answering = mocks.hubFetch.getMockImplementation();
		mocks.hubFetch.mockImplementation((url: string, init: RequestInit) =>
			url.endsWith("/edge/disconnect")
				? new Promise((_, reject) =>
						init.signal?.addEventListener("abort", () => reject(new Error("no answer"))),
					)
				: answering?.(url, init),
		);

		await tick("edge");
		await tick("ipad");
		await click("Disconnect");
		await flush(27_000);

		expect(actions()).toEqual(["POST /ipad/disconnect"]);
		expect(alerts(row("edge"))).toEqual(["Not confirmed: no answer"]);
		expect(ticks()).toEqual(["edge"]);
	});

	it.each([
		["Disconnect", "POST /edge/disconnect", "disconnected"],
		["Remove", "DELETE /edge", "removed"],
	])("takes a device that is already gone as done: %s", async (label, request, said) => {
		await mount();
		reply(request, () => {
			hub = hub.filter((one) => one.id !== "edge");
			return refusal(404, "Token not found");
		});

		await click(label, row("edge"));
		if (label === "Remove") await click("Remove", dialog());

		expect(alerts()).toEqual([]);
		expect(row("edge")).toBeNull();
		expect(status()).toBe(`Edge on Windows: ${said}`);
	});

	it("does not offer to remove when the desktop app is ticked", async () => {
		hub = [
			connected("primary", "Primary"),
			connected("edge", "Edge on Windows", { current: true }),
			credential("firefox", "Firefox on Linux"),
		];
		await mount();
		await tick("firefox");
		expect(buttons(bar())).toEqual(["Disconnect", "Remove", "Untick all"]);
		await tick("primary");
		expect(buttons(bar())).toEqual(["Disconnect", "Untick all"]);
	});

	it("asks for nothing more while an action is under way", async () => {
		await mount();
		let answer: (response: Response) => void = () => {};
		reply("POST /edge/disconnect", () => new Promise((resolve) => (answer = resolve)));
		await click("Disconnect", row("edge"));

		await click("Disconnect", row("edge"));
		await click("Remove", row("firefox"));
		expect(actions()).toEqual(["POST /edge/disconnect"]);
		expect(dialog()).toBeNull();

		answer(json({ ok: true }));
		await flush();
		await click("Remove", row("firefox"));
		expect(dialog()).not.toBeNull();
	});
});

describe("Settings › Devices: the keyboard", () => {
	const control = (id: string, name: string) =>
		root.querySelector<HTMLElement>(`[data-device="${id}"] [data-control="${name}"]`);
	const holder = () => {
		const active = document.activeElement as HTMLElement | null;
		return [active?.closest<HTMLElement>("[data-device]")?.dataset.device, active?.dataset.control];
	};

	it("stays on the same control of the same device when the rows change places", async () => {
		await mount();
		control("firefox", "remove")?.focus();
		const firefox = { ...hub[2], windows: 1, connected_since: at(2026, 0, 10, 14, 0) } as Wire;
		hub = [hub[0] as Wire, firefox, connected("ipad", "Safari on iPad"), hub[1] as Wire];

		await flush(5_000);

		expect(rows()[1]).toContain("Firefox on Linux");
		expect(holder()).toEqual(["firefox", "remove"]);
	});

	it("goes to the page, on no other button, when its device goes", async () => {
		await mount();
		control("edge", "disconnect")?.focus();
		hub = hub.filter((one) => one.id !== "edge");

		await flush(5_000);

		expect(document.activeElement).toBe(root.querySelector(".devices-category"));
	});

	it("does not land on Disconnect all the others after the ticked ones are disconnected", async () => {
		hub.push(connected("ipad", "Safari on iPad"));
		await mount();
		await tick("edge");
		control("", "disconnect")?.focus();

		await click("Disconnect");

		expect(buttons(bar())).toEqual(["Disconnect all the others"]);
		expect(document.activeElement).toBe(root.querySelector(".devices-category"));
	});
});
