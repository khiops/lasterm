/**
 * Settings › Devices (#96): the remote access and what is asked of the hub to change it; who the
 * page lists and what each row says, the list followed while the page is shown, and what is asked
 * of the hub for one device, several, or all the others.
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
	trusted: boolean;
}

/** The remote access as the hub writes it on the wire. */
interface WireAccess {
	enabled: boolean | string;
	address: string | null;
	port: number | string;
	state: string;
	reason: object | null;
	may_change: boolean;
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
		trusted: false,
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
/** The remote access the hub holds, and the changes asked of it. */
let access: WireAccess;
let changes: unknown[];
let pairDevice: ReturnType<typeof vi.fn<() => void>>;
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
		while (texts.nextNode())
			// How long the pairing lasts has its own test.
			if (texts.currentNode.parentElement?.closest('[data-part="pairing"]') === null)
				said.push(texts.currentNode.textContent?.trim() ?? "");
		return said.filter((part) => part !== "").join(" ");
	});
const row = (id: string) => root.querySelector<HTMLElement>(`li[data-device="${id}"]`);
const status = () => words(bar()?.querySelector('[role="status"]'));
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
	app = createApp({ render: () => h(DevicesCategory, { onPairDevice: pairDevice }) });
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
	access = {
		enabled: false,
		address: null,
		port: 4300,
		state: "off",
		reason: null,
		may_change: true,
	};
	changes = [];
	pairDevice = vi.fn();
	mocks.hubFetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
		if (new Headers(init?.headers).get("Authorization") !== `Bearer ${TOKEN}`)
			return refusal(401, "no token");
		if (url === "https://hub.test/api/access") {
			const method = init?.method ?? "GET";
			if (method === "PUT") changes.push(JSON.parse(String(init?.body)));
			const answer = answers.get(`${method} access`);
			if (answer) return answer();
			if (method === "PUT") {
				const asked = changes.at(-1) as Partial<WireAccess>;
				access = { ...access, ...asked, state: asked.enabled ? "open" : "off", reason: null };
			}
			return json(access);
		}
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

describe("Settings › Devices: the remote access", () => {
	const ADDRESS = "https://desk.example.ts.net";
	const section = () => root.querySelector<HTMLElement>(".remote-access") as HTMLElement;
	const state = () => words(section().querySelector('[role="status"]'));
	const said = () => words(section());
	const field = (name: string) =>
		section().querySelector<HTMLInputElement>(`input[data-control="${name}"]`) as HTMLInputElement;
	const notes = (name: string) =>
		words(document.getElementById(field(name).getAttribute("aria-describedby") ?? ""));
	const open = (fields: Partial<WireAccess> = {}): WireAccess => ({
		enabled: true,
		address: ADDRESS,
		port: 4300,
		state: "open",
		reason: null,
		may_change: true,
		...fields,
	});
	async function type(name: string, value: string) {
		field(name).value = value;
		field(name).dispatchEvent(new Event("input"));
		await flush();
	}
	async function submit() {
		section()
			.querySelector("form")
			?.dispatchEvent(new Event("submit", { cancelable: true }));
		await flush();
	}
	/** An answer given when the test says so. */
	function later() {
		let give: (response: Response) => void = () => {};
		const answer = () => new Promise<Response>((resolve) => (give = resolve));
		onTestFinished(() => give(json(access)));
		return { answer, give: (response: Response) => give(response) };
	}

	it("comes first, off, and says what a paired device can do before the button", async () => {
		await mount();

		expect(words(root.querySelector("h3"))).toBe("Remote access");
		expect(state()).toBe("Off");
		const risk =
			"A paired device can do everything on this computer that you can do in a terminal: run commands, read and change your files, connect to your hosts. Pair only devices of your own.";
		expect(said()).toContain(risk);
		const button = section().querySelector('[data-control="turn-on"]') as Element;
		const before = [...section().querySelectorAll("p")].find((one) => words(one) === risk);
		expect(before?.compareDocumentPosition(button)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		// Never turned on: no proxy has the port.
		expect(said()).not.toContain("proxy");
	});

	it("says to take the port out of the proxy while it is off with an address", async () => {
		access = { ...access, address: ADDRESS, port: 4567 };
		await mount();
		expect(said()).toContain("While it is off, take port 4567 out of the proxy too.");
	});

	it("shows it open, with its address to copy", async () => {
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		onTestFinished(() => void vi.unstubAllGlobals());
		access = open({ port: 4567 });
		await mount();

		expect(state()).toBe("Open, port 4567 on this computer");
		expect(words(section().querySelector("code"))).toBe(ADDRESS);
		expect(buttons(section())).toEqual(["Copy", "Change", "Turn off"]);
		await click("Copy", section());
		expect(writeText.mock.calls).toEqual([[ADDRESS]]);
		expect(buttons(section())[0]).toBe("Copied!");
	});

	it.each([
		[
			{ code: "PORT_UNAVAILABLE", message: "EADDRINUSE" },
			"Closed: port 4300 cannot be used (EADDRINUSE)",
			"Lasterm tries again every minute: free the port if a program holds it.",
		],
		[
			{ code: "INVALID_SETTING", field: "address", message: "no path" },
			"Closed: “address” is wrong in config.toml (no path)",
			"Choose “Change” to correct it.",
		],
		[
			{ code: "INVALID_SETTING", field: "enabled", message: "not a boolean" },
			"Closed: “enabled” is wrong in config.toml (not a boolean)",
			"Choose “Change” to correct it.",
		],
		[
			{ code: "INVALID_SETTING", field: "port", message: "not a port" },
			"Closed: “port” is wrong in config.toml (not a port)",
			"Choose “Change” to correct it.",
		],
		[
			{ code: "INVALID_SETTING", field: "access", message: "not a section" },
			"Closed: “access” is wrong in config.toml (not a section)",
			"Repair config.toml, then restart Lasterm.",
		],
	])("says why it is blocked, and what to do: %o", async (reason, why, what) => {
		access = open({ state: "blocked", reason });
		await mount();
		expect(state()).toBe(why);
		expect(said()).toContain(what);
		// Nothing answers at the address, or the hub refuses it: not one to copy.
		expect(buttons(section())).not.toContain("Copy");
	});

	it("passes from blocked to open by itself", async () => {
		const reason = { code: "PORT_UNAVAILABLE", message: "EADDRINUSE" };
		access = open({ state: "blocked", reason });
		await mount();
		access = open();
		await flush(5_000);
		expect(state()).toBe("Open, port 4300 on this computer");
	});

	it.each([
		["open", null, "Open, port 5000 on this computer"],
		[
			"blocked",
			{ code: "PORT_UNAVAILABLE", message: "EADDRINUSE" },
			"Closed: port 5000 cannot be used (EADDRINUSE)",
		],
	])(
		"sends the three settings, and shows the state answered: %s",
		async (answered, reason, shown) => {
			await mount();
			const put = later();
			reply("PUT access", put.answer);
			await click("Turn on…", section());
			await type("port", "5000");
			await type("address", ` ${ADDRESS} `);
			await submit();
			expect(changes).toEqual([{ enabled: true, address: ADDRESS, port: 5000 }]);
			// Nothing is open until the hub says so.
			expect(state()).toBe("Off");
			expect(section().querySelector("form")).not.toBeNull();
			// Nothing typed meanwhile is lost: the fields wait for the answer.
			expect([field("port").readOnly, field("address").readOnly]).toEqual([true, true]);
			await submit();
			expect(changes).toHaveLength(1);

			access = open({ port: 5000, state: answered, reason });
			// The answer itself says it: the next reading may be long to come.
			reply("GET access", later().answer);
			put.give(json(access));
			await flush();

			expect(state()).toBe(shown);
			expect(section().querySelector("form")).toBeNull();
			expect(document.activeElement).toBe(section().querySelector('[data-control="change"]'));
		},
	);

	it("sends what is typed over the settings of an open access", async () => {
		access = open();
		await mount();
		await click("Change", section());
		await type("port", "05000");
		await type("address", "https://new.example.com");
		await submit();
		expect(changes).toEqual([{ enabled: true, address: "https://new.example.com", port: 5000 }]);
		expect(state()).toBe("Open, port 5000 on this computer");
		expect(words(section().querySelector("code"))).toBe("https://new.example.com");
	});

	it("turns off with enabled alone, and shows the state answered", async () => {
		access = open();
		await mount();
		const put = later();
		reply("PUT access", put.answer);

		await click("Turn off", section());
		expect(changes).toEqual([{ enabled: false }]);
		expect(state()).toBe("Open, port 4300 on this computer");
		access = open({ enabled: false, state: "off" });
		put.give(json(access));
		await flush();

		expect(state()).toBe("Off");
		expect(document.activeElement).toBe(section().querySelector('[data-control="turn-on"]'));
	});

	it.each(["Turn off", "Save", "Save, refused"])(
		"leaves the keyboard where it went before the answer: %s",
		async (action) => {
			access = open();
			await mount();
			const put = later();
			reply("PUT access", put.answer);
			if (action === "Turn off") await click("Turn off", section());
			else {
				await click("Change", section());
				await submit();
			}
			const elsewhere = [...root.querySelectorAll("button")].find(
				(one) => words(one) === "Pair a device",
			);
			elsewhere?.focus();
			expect(document.activeElement).toBe(elsewhere);

			put.give(
				action === "Save, refused"
					? json({ error: "INVALID_ACCESS", field: "address", message: "no" }, 400)
					: json(action === "Save" ? access : open({ enabled: false, state: "off" })),
			);
			await flush();

			expect(document.activeElement).toBe(elsewhere);
		},
	);

	it("lets no open asked for before Turn off replace its answer", async () => {
		access = open();
		await mount();
		const early = later();
		const asked = vi.fn(early.answer);
		reply("GET access", asked);
		await flush(5_000);
		expect(asked).toHaveBeenCalledOnce();
		answers.delete("GET access");

		await click("Turn off", section());
		expect(state()).toBe("Off");
		early.give(json(open()));
		await flush();

		expect(state()).toBe("Off");
	});

	it("lets no open asked for before the answer to Turn off replace it", async () => {
		access = open();
		await mount();
		const put = later();
		reply("PUT access", put.answer);
		await click("Turn off", section());
		const gets: ((response: Response) => void)[] = [];
		reply("GET access", () => new Promise((resolve) => gets.push(resolve)));
		onTestFinished(() => {
			for (const give of gets) give(json(access));
		});
		await flush(5_000);
		const askedBefore = gets.length;

		put.give(json(open({ enabled: false, state: "off" })));
		await flush();
		for (const give of gets.slice(0, askedBefore)) give(json(open()));
		await flush();

		expect(state()).toBe("Off");
		// The one asked for since is heard.
		expect(gets).toHaveLength(askedBefore + 1);
		gets.at(-1)?.(json(open({ port: 4999 })));
		await flush();
		expect(state()).toBe("Open, port 4999 on this computer");
	});

	it.each(["Turn off", "Save"])("says to repair a damaged file: %s", async (action) => {
		access = open();
		await mount();
		reply("PUT access", () => json({ error: "CONFIG_FILE_DAMAGED", message: "line 3" }, 409));
		if (action === "Save") {
			await click("Change", section());
			await submit();
		} else await click(action, section());

		expect(alerts(section())).toEqual([
			"Nothing was changed: config.toml is damaged. Repair the file, then try again.",
		]);
		if (action === "Save") await click("Cancel", section());
		expect(state()).toBe("Open, port 4300 on this computer");
	});

	it("reads what the hub did when a change gets no answer", async () => {
		access = open();
		await mount();
		reply("PUT access", () => {
			access = open({ enabled: false, state: "off" });
			return Promise.reject(new Error("connection lost"));
		});
		await click("Turn off", section());
		expect(alerts(section())).toEqual(["Not confirmed: connection lost"]);
		expect(state()).toBe("Off");
	});

	it("shows the access open when turning it on got no answer", async () => {
		await mount();
		await click("Turn on…", section());
		await type("address", ADDRESS);
		reply("PUT access", () => {
			access = open();
			return Promise.reject(new Error("connection lost"));
		});
		await submit();
		expect(alerts(section())).toEqual(["Not confirmed: connection lost"]);
		expect(state()).toBe("Open, port 4300 on this computer");
	});

	it("says why the access could not be read", async () => {
		reply("GET access", () => refusal(503, "the file is busy"));
		await mount();
		expect(alerts(section())).toEqual(["The remote access could not be read: the file is busy"]);
		expect(buttons(section())).toEqual([]);
	});

	it("gives both helps the port typed, and what each needs", async () => {
		vi.stubGlobal("navigator", { clipboard: { writeText: async () => {} } });
		onTestFinished(() => void vi.unstubAllGlobals());
		await mount();
		await click("Turn on…", section());
		const commands = () => [...section().querySelectorAll("code")].map(words);
		expect(commands()).toEqual(["tailscale serve --bg 4300", "http://127.0.0.1:4300"]);
		await click("Copy", section());
		expect(buttons(section())[0]).toBe("Copied!");
		await type("port", "4567");
		expect(commands()).toEqual(["tailscale serve --bg 4567", "http://127.0.0.1:4567"]);
		// The command copied is not this one.
		expect(buttons(section())[0]).toBe("Copy");

		expect(said()).toContain("needed on this computer and on your device");
		expect(section().querySelector("a")?.href).toBe(
			"https://tailscale.com/docs/features/tailscale-serve",
		);
		expect(said()).toContain("It must let WebSockets through too.");
		expect(said()).toContain(
			"If other people have an account on this computer, do not choose to trust a device when you pair it: whenever Lasterm is not using the port that the proxy sends to, they could pass themselves off as Lasterm. Whatever you choose, take the port out of the proxy while the access is off.",
		);
		expect(said()).toContain("must be ready for it first: names, HTTPS and rights.");
	});

	it("does not say that a text changed since was copied", async () => {
		let copied: () => void = () => {};
		const writeText = vi.fn(() => new Promise<void>((resolve) => (copied = resolve)));
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		onTestFinished(() => void vi.unstubAllGlobals());
		await mount();
		await click("Turn on…", section());
		await click("Copy", section());
		expect(writeText.mock.calls).toEqual([["tailscale serve --bg 4300"]]);
		await type("port", "4567");
		copied();
		await flush();
		expect(buttons(section())[0]).toBe("Copy");
	});

	it.each(["", "0", "65536", "43 00", "4300/x"])(
		"gives no command to copy for what is not a port: %j",
		async (typed) => {
			await mount();
			await click("Turn on…", section());
			await type("port", typed);
			expect(section().querySelectorAll("code")).toHaveLength(0);
			expect(buttons(section())).not.toContain("Copy");
			await type("port", "65535");
			expect([...section().querySelectorAll("code")].map(words)).toEqual([
				"tailscale serve --bg 65535",
				"http://127.0.0.1:65535",
			]);
		},
	);

	it("takes an address that is not Tailscale's", async () => {
		await mount();
		await click("Turn on…", section());
		await type("address", "https://terminals.example.com:8443");
		await submit();
		expect(changes).toEqual([
			{ enabled: true, address: "https://terminals.example.com:8443", port: 4300 },
		]);
		expect(state()).toBe("Open, port 4300 on this computer");
	});

	it.each([
		["address", "http://desk", "The address must start with https://", "Give an address that"],
		["port", "abc", "The port must be a whole number", "Give a whole number from 1 to 65535"],
	])("shows why the hub refused the %s, at its field", async (name, typed, message, rule) => {
		await mount();
		reply("PUT access", () => json({ error: "INVALID_ACCESS", field: name, message }, 400));
		await click("Turn on…", section());
		await type(name, typed);
		await submit();

		expect(changes).toEqual([{ enabled: true, address: "", port: 4300, [name]: typed }]);
		expect(notes(name)).toContain(rule);
		expect(notes(name)).toContain(`(${message})`);
		expect(field(name).getAttribute("aria-invalid")).toBe("true");
		expect(document.activeElement).toBe(field(name));
		expect(alerts(section())).toHaveLength(1);
	});

	it("says what a change of address means once a device is paired", async () => {
		const sentence =
			"A device not yet paired at the new address will be asked for a code there. The former address still opens your terminals for as long as a proxy leads it to Lasterm.";
		access = open();
		await mount();
		await click("Change", section());
		// The same one, written otherwise.
		await type("address", `${ADDRESS.toUpperCase()}/`);
		expect(notes("address")).toBe("");
		await type("address", "https://new.example.com");
		expect(notes("address")).toBe(sentence);

		hub = hub.filter((one) => one.id === "primary");
		await flush(5_000);
		expect(notes("address")).toBe("");
		// What is typed stays through a reading.
		expect(field("address").value).toBe("https://new.example.com");
	});

	it("says what a change of address means while the list of devices is not read", async () => {
		access = open();
		reply("GET", later().answer);
		await mount();
		await click("Change", section());
		await type("address", "https://new.example.com");
		expect(notes("address")).toContain("The former address still opens your terminals");
	});

	it("says that the proxy must follow a change of port", async () => {
		access = open();
		await mount();
		await click("Change", section());
		expect(notes("port")).toBe("");
		// The same one, written otherwise.
		await type("port", "04300");
		expect(notes("port")).toBe("");
		expect(words(section().querySelector("code"))).toBe("tailscale serve --bg 4300");
		await type("port", "4301");
		expect(notes("port")).toBe(
			"The proxy must follow: send it to the new port, or run the command below again, and take port 4300 out of it.",
		);
	});

	it("says nothing of a proxy when the first port is chosen", async () => {
		await mount();
		await click("Turn on…", section());
		await type("port", "4301");
		expect(notes("port")).toBe("");
	});

	it.each(["open", "off", "blocked"])(
		"only shows the access on a device that came through it: %s",
		async (now) => {
			const reason = now === "blocked" ? { code: "PORT_UNAVAILABLE", message: "EADDRINUSE" } : null;
			access = open({ may_change: false, state: now, reason });
			await mount();
			expect(state()).toBe(
				{
					open: "Open",
					off: "Off",
					blocked: "Closed: port 4300 cannot be used (EADDRINUSE)",
				}[now],
			);
			if (now !== "off") expect(words(section().querySelector("code"))).toBe(ADDRESS);
			expect(said()).toContain(
				"You are on a paired device. To change the access or turn it off, open Lasterm on the computer where it runs.",
			);
			expect(buttons(section())).toEqual([]);
		},
	);

	it("leaves the desktop app alone on such a device", async () => {
		access = open({ may_change: false });
		hub = [
			connected("primary", "Primary"),
			connected("edge", "Edge on Windows"),
			connected("ipad", "Safari on iPad", { current: true }),
		];
		await mount();
		expect(row("primary")).not.toBeNull();
		expect(row("primary")?.querySelector("input, button")).toBeNull();

		await click("Disconnect all the others");

		expect(actions()).toEqual(["POST /edge/disconnect"]);
	});

	it("says how long each pairing lasts, and nothing of the desktop app's", async () => {
		const pairing = (id: string) => words(row(id)?.querySelector('[data-part="pairing"]'));
		hub.push(
			credential("dated", "Safari on iPad", { trusted: true, expires_at: at(2026, 2, 29, 12, 0) }),
			credential("endless", "Safari on iPhone", { trusted: true }),
			credential("untrusted", "Chrome on Android", { expires_at: at(2026, 2, 29, 12, 0) }),
		);
		await mount();
		expect(row("primary")).not.toBeNull();
		expect(["primary", "dated", "endless", "untrusted"].map(pairing)).toEqual([
			null,
			"Trusted until March 29",
			"Trusted until you remove it",
			"Until Lasterm restarts",
		]);
	});

	it.each(["off", "open", "blocked"])("offers to pair a device while it is %s", async (now) => {
		const reason = now === "blocked" ? { code: "PORT_UNAVAILABLE", message: "EADDRINUSE" } : null;
		access = open({ state: now, reason });
		await mount();
		await click("Pair a device", root.querySelector(".devices-category"));
		expect(pairDevice).toHaveBeenCalledOnce();
	});
});
