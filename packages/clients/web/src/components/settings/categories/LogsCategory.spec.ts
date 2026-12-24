/**
 * Settings › Logs (#1339): what each machine's row says, the switches, this
 * computer's folder, the download of a machine's logs, and the page following the hub.
 */
import type { Host } from "@lasterm/shared";
import { createPinia, getActivePinia, type Pinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAuthStore } from "../../../stores/auth.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useHostsStore } from "../../../stores/hosts.js";
import { useLoggingStore } from "../../../stores/logging.js";
import { useToastStore } from "../../../stores/toast.js";
import LogsCategory from "./LogsCategory.vue";

const mocks = vi.hoisted(() => ({
	invoke: vi.fn(),
	listen: vi.fn(),
	hubFetch: vi.fn(),
	tauri: false,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("../../../utils/tauri-runtime.js", async (original) => ({
	...(await original<object>()),
	isTauriRuntime: () => mocks.tauri,
}));
vi.mock("../../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));
vi.mock("../../../utils/hub-url.js", () => ({
	hubBaseUrl: () => "https://hub.test",
	isTauriRuntime: () => mocks.tauri,
}));

/** A machine as the hub writes it on the wire. */
interface Wire {
	id: string;
	on: boolean;
	state: string | null;
	date: string | null;
	agent_connected: boolean;
	logs_dir: string | null;
}

function machine(id: string, fields: Partial<Wire> = {}): Wire {
	return {
		id,
		on: false,
		state: null,
		date: null,
		agent_connected: true,
		logs_dir: null,
		...fields,
	};
}

/** What the hub answers, changed by the tests as another client would. */
let hub: { by_hand: string | null; machines: Wire[] };
let kept: number;
/** How many of the next requests for the state it leaves waiting for `release`. */
let held: number;
let release: ((response: Response) => void)[];
const TOKEN = "page-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let app: App | null = null;
let root: HTMLElement;

const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
	await nextTick();
};
const words = (el: Element | null | undefined) =>
	el?.textContent?.replace(/\s+/g, " ").trim() ?? null;
const row = (id: string) => root.querySelector(`[data-machine="${id}"]`);
const file = (id: string) => root.querySelector(`[data-files="${id}"]`);
const toggle = (id: string) => row(id)?.querySelector<HTMLInputElement>("input") ?? null;
const stateOf = (id: string) => words(row(id)?.querySelector("[id$=-state] p:last-child"));
const count = () => words(root.querySelector('[role="status"]'));
const alerts = (within: Element | null = root) =>
	[...(within?.querySelectorAll('[role="alert"]') ?? [])].map(words);
const field = () => root.querySelector<HTMLInputElement>("#agent-log-files-kept");
async function enter(value: string) {
	const input = field();
	if (!input) throw new Error("no field");
	input.value = value;
	input.dispatchEvent(new Event("change"));
	await flush();
}
/** Hold the next `count` answers about the state: each request, once sent, adds its own release. */
function hold(count: number) {
	held = count;
	release = [];
}
/** The requests about the state sent since the page was mounted. */
const sent = () =>
	mocks.hubFetch.mock.calls
		.map(([url, init]) => `${init?.method ?? "GET"} ${url.replace("https://hub.test", "")}`)
		.filter((request) => !request.endsWith("/api/config/logging"))
		.slice(1);
/** The whole state, this computer its only machine. */
const only = (fields: Partial<Wire>) =>
	json({ by_hand: null, machines: [machine("local", fields)] });
const NO_END = { on: true, state: "no_end" };
const refusal = (text = "refused") =>
	json({ error: { code: "LOGGING_NOT_CHANGED", message: text } }, 500);
const button = (label: string) =>
	[...root.querySelectorAll<HTMLButtonElement>("button")].find((el) => words(el) === label);
const requests = () =>
	mocks.hubFetch.mock.calls
		.filter(([, init]) => init?.method === "PUT")
		.map(([url, init]) => [url, init.body]);

function host(id: string, label: string, type: "ssh" | "local" = "ssh"): Host {
	return { id, label, type } as Host;
}

async function mount(hosts: Host[] = [], pinia: Pinia = createPinia()) {
	setActivePinia(pinia);
	useAuthStore().token = TOKEN;
	useHostsStore().hosts = hosts;
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(LogsCategory) });
	app.use(pinia);
	app.mount(root);
	await flush();
}
function close() {
	app?.unmount();
	app = null;
	root.remove();
}

const ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The same, as the user's own time zone shows it. */
const END = new Date(new Date().getFullYear(), 11, 23, 4, 12);
const LAST_YEAR = new Date(new Date().getFullYear() - 1, 11, 23, 4, 12);

beforeEach(() => {
	hub = { by_hand: null, machines: [machine("local")] };
	kept = 7;
	held = 0;
	mocks.tauri = false;
	mocks.invoke.mockReset().mockResolvedValue(undefined);
	mocks.hubFetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
		const path = url.replace("https://hub.test", "");
		if (new Headers(init?.headers).get("Authorization") !== `Bearer ${TOKEN}`) {
			return json({ error: { code: "AUTH_REQUIRED", message: "no token" } }, 401);
		}
		if (path === "/api/config/logging") {
			if (init?.method === "PUT") kept = JSON.parse(String(init.body)).agentFilesKept;
			return json({ agentFilesKept: kept });
		}
		if (held > 0) {
			held--;
			return new Promise<Response>((resolve) => release.push(resolve));
		}
		if (init?.method === "PUT") {
			const { on } = JSON.parse(String(init.body));
			for (const known of hub.machines) {
				if (path === "/api/logging" || path === `/api/logging/machines/${known.id}`) {
					Object.assign(
						known,
						on ? { on, state: "until", date: END.toISOString() } : { on, state: null, date: null },
					);
				}
			}
			if (path === "/api/logging" && !on) hub.by_hand = null;
		}
		return json(hub);
	});
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	// Named again first: Node keeps the last zone it was told when the variable goes.
	vi.stubEnv("TZ", ZONE);
	vi.unstubAllEnvs();
});

describe("Settings › Logs: what a row says", () => {
	it.each<[string, Partial<Wire>, string | null]>([
		["until", { on: true, state: "until", date: END.toISOString() }, "On until Dec 23, 04:12 AM"],
		["no end", { on: true, state: "no_end" }, "On, with no end time"],
		[
			"not connected, until",
			{ on: true, state: "not_connected", date: END.toISOString() },
			"Not connected: starts when it connects. Ends Dec 23, 04:12 AM.",
		],
		[
			"not connected, no end",
			{ on: true, state: "not_connected" },
			"Not connected: starts when it connects. No end time.",
		],
		[
			"older agent, until",
			{ on: true, state: "older_agent", date: END.toISOString() },
			"Its agent is older: starts once that agent is updated. Ends Dec 23, 04:12 AM.",
		],
		[
			"older agent, no end",
			{ on: true, state: "older_agent" },
			"Its agent is older: starts once that agent is updated. No end time.",
		],
		["exception", { state: "exception" }, "Off here, whatever config.toml says."],
		[
			"ended, and not connected",
			{ state: "ended", date: END.toISOString(), agent_connected: false },
			"Turned off by itself on Dec 23, 04:12 AM, after 24 hours.",
		],
		[
			"another year",
			{ state: "ended", date: LAST_YEAR.toISOString() },
			`Turned off by itself on Dec 23, ${LAST_YEAR.getFullYear()}, 04:12 AM, after 24 hours.`,
		],
		["nothing", {}, null],
	])("%s", async (_name, fields, expected) => {
		hub.machines.push(machine("h1", fields));
		await mount([host("h1", "raspberrypi")]);
		expect(stateOf("h1")).toBe(expected);
		expect(toggle("h1")?.checked).toBe(fields.on === true);
		// Nothing else is said of it.
		expect(words(row("h1")?.querySelector("[id$=-state]")) || null).toBe(expected);
	});

	it("shows a time in the time zone of the device", async () => {
		vi.stubEnv("TZ", "Asia/Tokyo");
		const year = new Date().getFullYear();
		hub.machines.push(machine("h1", { on: true, state: "until", date: `${year}-06-23T04:12:00Z` }));
		await mount([host("h1", "raspberrypi")]);
		expect(stateOf("h1")).toBe("On until Jun 23, 01:12 PM");
	});

	it("says by hand too that this computer's agent is older", async () => {
		hub = { by_hand: "debug", machines: [machine("local", { on: true, state: "older_agent" })] };
		await mount();
		expect(stateOf("local")).toBe(
			"Its agent is older: starts once that agent is updated. No end time.",
		);
	});

	it("shows this computer as on with an older agent, and until when before any agent connected", async () => {
		const date = END.toISOString();
		hub.machines = [machine("local", { on: true, state: "older_agent", date })];
		await mount();
		expect(toggle("local")?.checked).toBe(true);
		expect(stateOf("local")).toBe(
			"Its agent is older: starts once that agent is updated. Ends Dec 23, 04:12 AM.",
		);
		hub.machines = [machine("local", { on: true, state: "until", date, agent_connected: false })];
		useLoggingStore().changed();
		await flush();
		expect(stateOf("local")).toBe("On until Dec 23, 04:12 AM");
	});

	it("shows the config.toml banner by hand, and says it ends alone only otherwise", async () => {
		await mount();
		const help = () => words(root.querySelector(".section-title + .note"));
		expect(root.querySelector(".by-hand")).toBe(null);
		expect(help()).toContain("Turned on here, it turns itself off after 24 hours.");
		hub = { by_hand: "debug", machines: [machine("local", { on: true, state: "no_end" })] };
		useLoggingStore().changed();
		await flush();
		expect(words(root.querySelector(".by-hand"))).toBe(
			"Turned on for every machine in config.toml, with no end time. A machine turned off here is an exception. Turn off everywhere turns it off there too.",
		);
		expect(help()).not.toContain("24 hours");
	});

	it("says it in the chosen language, its dates included", async () => {
		hub.machines.push(machine("h1", { on: true, state: "until", date: END.toISOString() }));
		await mount([host("h1", "raspberrypi")]);
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(stateOf("h1")).toBe("Activée jusqu’au 23 déc., 04:12");
	});
});

describe("Settings › Logs: the switches", () => {
	it("switches one machine, named by its label, and leaves the others", async () => {
		hub.machines.push(machine("h1"), machine("h2"));
		await mount([host("h2", "web01"), host("h1", "raspberrypi")]);
		expect([...root.querySelectorAll("[data-machine] b")].map(words)).toEqual([
			"Hub computer",
			"web01",
			"raspberrypi",
		]);
		const names = (toggle("h1")?.getAttribute("aria-labelledby") ?? "").split(" ");
		expect(names.map((id) => words(document.getElementById(id)))).toEqual([
			"Detailed logging",
			"raspberrypi",
		]);
		toggle("h1")?.click();
		await flush();
		expect(requests()).toEqual([["https://hub.test/api/logging/machines/h1", '{"on":true}']]);
		expect(["local", "h1", "h2"].map((id) => toggle(id)?.checked)).toEqual([false, true, false]);
		const described = document.getElementById(toggle("h1")?.getAttribute("aria-describedby") ?? "");
		expect(words(described)).toBe("On until Dec 23, 04:12 AM");
		toggle("h1")?.click();
		await flush();
		expect(requests()[1]).toEqual(["https://hub.test/api/logging/machines/h1", '{"on":false}']);
		expect([toggle("h1")?.checked, stateOf("h1"), count()]).toEqual([false, null, "Off"]);
	});

	it("keeps a switch as it was when the hub refuses, and says why", async () => {
		await mount();
		mocks.hubFetch.mockResolvedValueOnce(
			json(
				{ error: { code: "LOGGING_NOT_CHANGED", message: "config.toml cannot be written" } },
				500,
			),
		);
		toggle("local")?.click();
		await flush();
		expect(toggle("local")?.checked).toBe(false);
		expect(words(root.querySelector('[role="alert"]'))).toBe(
			"Could not change detailed logging: config.toml cannot be written",
		);
	});

	it("says on each machine's row why it was refused, whatever another one did since", async () => {
		hub.machines.push(machine("h1"), machine("h2"));
		await mount([host("h1", "raspberrypi"), host("h2", "web01")]);
		hold(1);
		toggle("h1")?.click();
		toggle("h2")?.click();
		await flush();
		release[0]?.(refusal());
		await flush();
		expect(toggle("h2")?.checked).toBe(true);
		expect(alerts(row("h1"))).toEqual(["Could not change detailed logging: refused"]);
		expect(alerts()).toHaveLength(1);
		// Asked again, and done.
		toggle("h1")?.click();
		await flush();
		expect([toggle("h1")?.checked, alerts()]).toEqual([true, []]);
	});

	it("says nothing of a machine's refusal once every machine was asked since", async () => {
		hub.machines = [machine("local", { on: true, state: "no_end" }), machine("h1")];
		await mount([host("h1", "raspberrypi")]);
		hold(1);
		toggle("local")?.click();
		button("Turn on everywhere")?.click();
		await flush();
		release[0]?.(refusal());
		await flush();
		expect([requests().length, toggle("local")?.checked, alerts()]).toEqual([2, true, []]);
	});

	it("says nothing of a refusal once the same machine was asked again", async () => {
		await mount();
		hold(2);
		toggle("local")?.click();
		toggle("local")?.click();
		await flush();
		release[0]?.(refusal("first"));
		await flush();
		expect([release.length, alerts()]).toEqual([2, []]);
		release[1]?.(refusal("second"));
		await flush();
		expect(alerts()).toEqual(["Could not change detailed logging: second"]);
	});

	it("says why every machine was refused, one switched since or not, until all are asked again", async () => {
		hub.machines.push(machine("h1"));
		await mount([host("h1", "raspberrypi")]);
		hold(1);
		button("Turn on everywhere")?.click();
		toggle("h1")?.click();
		await flush();
		release[0]?.(refusal("cannot be written"));
		await flush();
		expect(toggle("h1")?.checked).toBe(true);
		expect(alerts()).toEqual(["Could not change detailed logging: cannot be written"]);
		mocks.hubFetch.mockResolvedValueOnce(refusal());
		toggle("local")?.click();
		await flush();
		expect(alerts()).toHaveLength(2);
		button("Turn on everywhere")?.click();
		await flush();
		expect([count(), alerts()]).toEqual(["On for 2 of 2 machines", []]);
	});

	it("says nothing on a page opened since of what was refused before", async () => {
		await mount();
		hold(1);
		toggle("local")?.click();
		await flush();
		const pinia = getActivePinia();
		close();
		await mount([], pinia);
		release[0]?.(refusal());
		await flush();
		expect([row("local") !== null, alerts()]).toEqual([true, []]);
	});

	it("turns every machine on or off, each button active when it has something to do", async () => {
		hub.machines.push(machine("h1", { agent_connected: false }));
		await mount([host("h1", "raspberrypi")]);
		const disabled = () =>
			["Turn on everywhere", "Turn off everywhere"].map((label) => button(label)?.disabled);
		expect([count(), ...disabled()]).toEqual(["Off", false, true]);
		toggle("local")?.click();
		await flush();
		expect([count(), ...disabled()]).toEqual(["On for 1 of 2 machines", false, false]);
		button("Turn on everywhere")?.focus();
		button("Turn on everywhere")?.click();
		await flush();
		expect([count(), ...disabled()]).toEqual(["On for 2 of 2 machines", true, false]);
		// The keyboard is not left on a button that no longer takes it.
		expect(document.activeElement).toBe(button("Turn off everywhere"));
		button("Turn off everywhere")?.click();
		await flush();
		expect([count(), ...disabled()]).toEqual(["Off", false, true]);
		expect(requests().slice(1)).toEqual([
			["https://hub.test/api/logging", '{"on":true}'],
			["https://hub.test/api/logging", '{"on":false}'],
		]);
	});

	it("can still turn everything off by hand with every machine an exception", async () => {
		hub = { by_hand: "trace", machines: [machine("local", { state: "exception" })] };
		await mount();
		expect(count()).toBe("Off");
		expect(button("Turn off everywhere")?.disabled).toBe(false);
		expect(button("Turn on everywhere")?.disabled).toBe(false);
		expect(root.querySelector(".by-hand")).not.toBe(null);
		button("Turn off everywhere")?.click();
		await flush();
		expect(requests()).toEqual([["https://hub.test/api/logging", '{"on":false}']]);
		expect(root.querySelector(".by-hand")).toBe(null);
	});

	it("counts one machine of one", async () => {
		hub.machines = [machine("local", { on: true, state: "until", date: END.toISOString() })];
		await mount();
		expect(count()).toBe("On for 1 of 1 machine");
	});
});

describe("Settings › Logs: the log files", () => {
	it("opens this computer's folder in the desktop, naming no path, and says why it could not", async () => {
		mocks.tauri = true;
		hub.machines = [machine("local", { logs_dir: "C:\\logs" }), machine("h1", { logs_dir: "/l" })];
		await mount([host("h1", "raspberrypi")]);
		expect(words(row("local")?.querySelector("b"))).toBe("This computer");
		file("local")?.querySelector("button")?.click();
		await flush();
		expect(mocks.invoke.mock.calls).toEqual([["open_logs_folder"]]);
		mocks.invoke.mockRejectedValueOnce("The folder could not be opened: denied");
		button("Open logs folder")?.click();
		await flush();
		expect(words(root.querySelector('[role="alert"]'))).toBe(
			"The folder could not be opened: denied",
		);
	});

	it("opens the folder in the desktop before the hub answered, and offers it once", async () => {
		mocks.tauri = true;
		hold(1);
		await mount();
		const offered = () =>
			[...root.querySelectorAll("button")].filter((el) => words(el) === "Open logs folder");
		expect([row("local"), offered().length]).toEqual([null, 1]);
		const first = offered()[0];
		first?.focus();
		first?.click();
		await flush();
		expect(mocks.invoke.mock.calls).toEqual([["open_logs_folder"]]);
		release[0]?.(refusal("no answer"));
		await flush();
		expect([alerts().length, offered().length]).toEqual([1, 1]);
		button("Try again")?.click();
		await flush();
		// The same button, so that a key held on it while the answer came still opens the folder.
		expect(offered()).toEqual([first]);
		expect([first?.isConnected, document.activeElement === first]).toEqual([true, true]);
	});

	it("offers no folder to open in a browser", async () => {
		hub.machines = [machine("local", { logs_dir: "C:\\logs" })];
		hold(1);
		await mount();
		expect(file("local")).toBe(null);
		release[0]?.(json(hub));
		await flush();
		expect(file("local")).not.toBe(null);
		expect(button("Open logs folder")).toBeUndefined();
	});

	it("shows the folder of a connected machine as text, and none for the others", async () => {
		hub.machines = [
			machine("local", { logs_dir: "C:\\logs", agent_connected: false }),
			machine("h1", { logs_dir: "/var/<b>logs</b>" }),
			machine("h2", { logs_dir: "/earlier", agent_connected: false }),
			machine("h3"),
		];
		await mount(["h1", "h2", "h3"].map((id) => host(id, id)));
		expect(words(file("local")?.querySelector(".note"))).toBe("C:\\logs");
		expect(words(file("h1")?.querySelector("code"))).toBe("/var/<b>logs</b>");
		expect(words(file("h2")?.querySelector(".machine-text"))).toBe("h2Not connected.");
		expect(words(file("h3")?.querySelector(".machine-text"))).toBe("h3");
	});

	it("takes no number of files kept before the hub gave the one in force", async () => {
		let answer: (response: Response) => void = () => {};
		mocks.hubFetch.mockImplementation(async (url: string) =>
			url.endsWith("/api/config/logging")
				? new Promise<Response>((resolve) => (answer = resolve))
				: json(hub),
		);
		await mount();
		expect([field()?.disabled, field()?.value]).toEqual([true, ""]);
		answer(json({ error: { code: "INTERNAL", message: "no answer" } }, 500));
		await flush();
		expect(field()?.disabled).toBe(true);
		expect(words(root.querySelector('[role="alert"] span'))).toBe(
			"Could not read the number of log files kept: no answer",
		);
		button("Try again")?.click();
		await flush();
		answer(json({ agentFilesKept: 12 }));
		await flush();
		expect([field()?.disabled, field()?.value, alerts()]).toEqual([false, "12", []]);
	});

	it("shows the number still in force when a new one could not be saved", async () => {
		await mount();
		mocks.hubFetch.mockResolvedValueOnce(json({}, 500));
		await enter("0");
		expect([requests().length, field()?.value, field()?.disabled]).toEqual([1, "7", false]);
		expect(alerts()).toHaveLength(1);
	});

	it("saves the number of files kept, 0 included, and shows it when read again", async () => {
		await mount();
		expect(field()?.value).toBe("7");
		await enter("0");
		expect(requests()).toEqual([["https://hub.test/api/config/logging", '{"agentFilesKept":0}']]);
		app?.unmount();
		root.remove();
		await mount();
		expect(field()?.value).toBe("0");
		await enter("-1");
		expect(field()?.value).toBe("0");
		expect(requests()).toHaveLength(1);
		expect(alerts()).toEqual(["A whole number from 0 to 3,650."]);
	});
});

describe("Settings › Logs: the download of a machine's logs", () => {
	const NAME = "lasterm-logs-raspberrypi-2026-12-23.zip";
	const REFUSALS: [string, string][] = [
		["AGENT_TOO_OLD", "Its agent is older: available once that agent is updated."],
		["NO_LOGS", "No logs yet."],
		["HOST_NOT_CONNECTED", "Not connected."],
		["LOGS_UNREADABLE", "The logs could not be read."],
	];
	const downloadOf = (id: string) =>
		[...(file(id)?.querySelectorAll("button") ?? [])].find((el) => words(el) === "Download");
	const nameOf = (el: Element | undefined) =>
		(el?.getAttribute("aria-labelledby") ?? "")
			.split(" ")
			.map((id) => words(document.getElementById(id)))
			.join(" ");
	/** What was asked about the logs of a machine. */
	const asked = () =>
		mocks.hubFetch.mock.calls
			.filter(([url]) => url.includes("/api/logs/"))
			.map(([url, init]) => `${init?.method ?? "GET"} ${url} ${init?.headers?.Authorization}`);
	const TICKET_ASKED = `POST https://hub.test/api/logs/machines/h1/ticket Bearer ${TOKEN}`;
	const ticket = () => json({ ticket: "T/1", expires_in: 60, name: NAME });
	const refused = (code: string) => json({ error: { code, message: "the hub's words" } }, 409);
	/** The addresses a browser was sent to. */
	let went: [string, string][];
	/** What the shell tells the page, by event. */
	let events: Map<string, (event: { payload: unknown }) => void>;
	const commands = () => mocks.invoke.mock.calls.map(([command]) => command);
	/** The events the page stopped listening to. */
	let left: string[];
	const toasts = () => useToastStore().messages.map((shown) => shown.text);

	beforeEach(() => {
		hub.machines.push(machine("h1"), machine("h2"));
		went = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			went.push([this.href, this.download]);
		});
		events = new Map();
		left = [];
		mocks.listen.mockReset().mockImplementation(async (name, handler) => {
			events.set(name, handler);
			return () => left.push(name);
		});
		mocks.invoke.mockImplementation(async (command: string) =>
			command === "pick_download_target"
				? { outcome: "chosen", root_id: "R", display: "C:\\Downloads", name: "mine.zip" }
				: null,
		);
	});
	afterEach(() => vi.restoreAllMocks());

	const mountHosts = () => mount([host("h1", "raspberrypi"), host("h2", "web01")]);
	async function press(id: string, answer: Response) {
		mocks.hubFetch.mockResolvedValueOnce(answer);
		downloadOf(id)?.click();
		await flush();
	}

	it("offers it on connected hosts, each button named for its machine", async () => {
		hub.machines.push(machine("h3", { agent_connected: false }));
		await mount([host("h1", "raspberrypi"), host("h2", "web01"), host("h3", "away")]);
		expect(["h1", "h2", "h3"].map((id) => downloadOf(id)?.disabled)).toEqual([false, false, true]);
		expect(["h1", "h2"].map((id) => nameOf(downloadOf(id)))).toEqual([
			"Download raspberrypi",
			"Download web01",
		]);
	});

	it("offers the hub computer's in a browser, not in the desktop", async () => {
		hub.machines = [machine("local", { agent_connected: false })];
		await mount();
		expect([downloadOf("local")?.disabled, nameOf(downloadOf("local"))]).toEqual([
			false,
			"Download Hub computer",
		]);
		close();
		mocks.tauri = true;
		await mount();
		expect(downloadOf("local")).toBeUndefined();
	});

	it("says what becomes of a download, in the chosen language", async () => {
		await mount();
		const note = () => words(root.querySelectorAll(".section-title + .note")[1]);
		expect(note()).toBe("A download goes straight to this device. Nothing is kept on the way.");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(note()).toBe(
			"Un téléchargement arrive directement sur cet appareil. Rien n’est conservé en chemin.",
		);
	});

	it("sends a browser to the ticketed address, asked once while the answer is awaited", async () => {
		await mountHosts();
		let answer: (response: Response) => void = () => {};
		mocks.hubFetch.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (answer = resolve)),
		);
		downloadOf("h1")?.focus();
		downloadOf("h1")?.click();
		await nextTick();
		downloadOf("h1")?.click();
		await flush();
		expect([asked(), went]).toEqual([[TICKET_ASKED], []]);
		expect(["h1", "h2"].map((id) => downloadOf(id)?.getAttribute("aria-disabled") ?? null)).toEqual(
			["true", null],
		);
		answer(ticket());
		await flush();
		expect(went).toEqual([["https://hub.test/api/logs/machines/h1/content?ticket=T%2F1", NAME]]);
		expect(downloadOf("h1")?.getAttribute("aria-disabled")).toBe(null);
		expect(document.activeElement).toBe(downloadOf("h1"));
		expect(commands()).toEqual([]);
	});

	it("sends a browser to the hub computer's", async () => {
		hub.machines = [machine("local")];
		await mount();
		await press("local", json({ ticket: "T2", expires_in: 60, name: "here.zip" }));
		expect(went).toEqual([
			["https://hub.test/api/logs/machines/local/content?ticket=T2", "here.zip"],
		]);
	});

	it("keeps what was asked while the page is closed and opened again", async () => {
		const pinia = createPinia();
		const hosts = [host("h1", "raspberrypi")];
		await mount(hosts, pinia);
		let answer: (response: Response) => void = () => {};
		mocks.hubFetch.mockImplementationOnce(
			() => new Promise<Response>((resolve) => (answer = resolve)),
		);
		downloadOf("h1")?.click();
		await nextTick();
		close();
		await mount(hosts, pinia);
		expect(downloadOf("h1")?.getAttribute("aria-disabled")).toBe("true");
		downloadOf("h1")?.click();
		await flush();
		expect(asked()).toEqual([TICKET_ASKED]);
		answer(refused("NO_LOGS"));
		await flush();
		expect(alerts(file("h1"))).toEqual(["No logs yet."]);
	});

	it("forgets a refusal at the next click on its own row alone", async () => {
		await mountHosts();
		await press("h1", refused("NO_LOGS"));
		await press("h2", refused("AGENT_TOO_OLD"));
		const older = "Its agent is older: available once that agent is updated.";
		expect([alerts(file("h1")), alerts(file("h2"))]).toEqual([["No logs yet."], [older]]);
		mocks.hubFetch.mockClear();
		await press("h2", json({ ticket: "T2", expires_in: 60, name: "web01.zip" }));
		expect([alerts(file("h1")), alerts(file("h2"))]).toEqual([["No logs yet."], []]);
		expect(asked()).toEqual([TICKET_ASKED.replace("/h1/", "/h2/")]);
		expect(went).toEqual([
			["https://hub.test/api/logs/machines/h2/content?ticket=T2", "web01.zip"],
		]);
	});

	it("asks the desktop for no transfer before its dialog closed", async () => {
		mocks.tauri = true;
		await mountHosts();
		let choose: (target: unknown) => void = () => {};
		mocks.invoke.mockImplementationOnce(() => new Promise((resolve) => (choose = resolve)));
		await press("h1", ticket());
		expect(commands()).toEqual(["pick_download_target"]);
		choose({ outcome: "chosen", root_id: "R", display: "C:\\Downloads", name: "mine.zip" });
		await flush();
		expect(commands()).toEqual(["pick_download_target", "download_hub_file_to"]);
	});

	it.each(REFUSALS)("says %s on the machine's row, until its next click", async (code, said) => {
		for (const tauri of [false, true]) {
			mocks.tauri = tauri;
			await mountHosts();
			await press("h1", refused(code));
			expect([alerts(file("h1")), alerts()]).toEqual([[said], [said]]);
			// No dialog, and no download.
			expect([went, commands()]).toEqual([[], []]);
			mocks.hubFetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
			downloadOf("h1")?.click();
			await nextTick();
			expect(alerts()).toEqual([]);
			close();
		}
	});

	it.each<[string, () => Promise<Response>]>([
		["no answer", () => Promise.reject(new Error("offline"))],
		["the access check", async () => json({ error: "UNAUTHORIZED", message: "x" }, 401)],
	])("says the logs could not be read for any other failure: %s", async (_name, answer) => {
		await mountHosts();
		mocks.hubFetch.mockImplementationOnce(answer);
		downloadOf("h1")?.click();
		await flush();
		expect(alerts(file("h1"))).toEqual(["The logs could not be read."]);
		expect(went).toEqual([]);
	});

	it("saves through the desktop's dialog, then counts the bytes without a percentage", async () => {
		mocks.tauri = true;
		await mountHosts();
		await press("h1", ticket());
		expect(asked()).toEqual([TICKET_ASKED]);
		expect(mocks.invoke.mock.calls[0]).toEqual(["pick_download_target", { name: NAME }]);
		const [command, { request }] = mocks.invoke.mock.calls[1] ?? [];
		expect(command).toBe("download_hub_file_to");
		// The machine's id: neither an address nor the ticket.
		expect(request).toEqual({
			download_id: request.download_id,
			item_id: "1",
			root_id: "R",
			rel_path: "mine.zip",
			machine_id: "h1",
			port: 443,
		});
		const mine = { download_id: request.download_id, item_id: "1" };
		events.get("download-progress")?.({ payload: { ...mine, written: 1536, total: null } });
		expect(toasts()).toEqual(["Downloading mine.zip · 1.5 KB"]);
		const shown = useToastStore().messages[0];
		expect(shown?.action?.label).toBe("Cancel");
		useToastStore().act(shown?.id ?? -1);
		expect(mocks.invoke.mock.calls[2]).toEqual([
			"cancel_hub_download",
			{ downloadId: request.download_id, itemId: "1" },
		]);
		expect(left).toEqual([]);
		events.get("download-ended")?.({ payload: { ...mine, outcome: "cancelled" } });
		expect([toasts(), alerts(), went]).toEqual([[], [], []]);
		expect([...left].sort()).toEqual(["download-ended", "download-progress"]);
	});

	it("keeps the progress and its action when the display language changes", async () => {
		mocks.tauri = true;
		await mountHosts();
		await press("h1", ticket());
		const { request } = mocks.invoke.mock.calls[1]?.[1] ?? {};
		const mine = { download_id: request.download_id, item_id: "1" };
		events.get("download-progress")?.({ payload: { ...mine, written: 1536, total: null } });
		events.get("download-ended")?.({ payload: { ...mine, item_id: "2", outcome: "done" } });
		const shown = () =>
			useToastStore().messages.map((toast) => [toast.text, toast.action?.label ?? null]);
		expect(shown()).toEqual([["Downloading mine.zip · 1.5 KB", "Cancel"]]);
		// The language alone, without the shell that would keep it.
		mocks.tauri = false;
		await useDisplayLanguageStore().initialize();
		await useDisplayLanguageStore().choose("fr");
		expect(shown()).toEqual([["Téléchargement de mine.zip · 1,5 Ko", "Annuler"]]);
		events.get("download-ended")?.({
			payload: { ...mine, outcome: "done", final_name: "mine.zip" },
		});
		expect(shown()).toEqual([["mine.zip a été enregistré", "Afficher dans le dossier"]]);
		mocks.invoke.mockClear();
		useToastStore().act(useToastStore().messages[0]?.id ?? -1);
		expect(mocks.invoke.mock.calls).toEqual([
			["reveal_downloaded", { rootId: "R", relPath: "mine.zip" }],
		]);
	});

	it("gives each download its own id, after a reload too", async () => {
		mocks.tauri = true;
		const now = vi.spyOn(Date, "now").mockReturnValue(1_732_190_000_000);
		try {
			await mountHosts();
			// Two at the same instant.
			await press("h1", ticket());
			await press("h2", ticket());
			// The page reloaded a moment later: its module, and its count, start again.
			now.mockReturnValue(1_732_190_000_001);
			vi.resetModules();
			mocks.hubFetch.mockImplementationOnce(async () => ticket());
			await (await import("../../../utils/host-download.js")).downloadMachineLogs("h1");
			const ids = mocks.invoke.mock.calls
				.filter(([command]) => command === "download_hub_file_to")
				.map(([, args]) => args.request.download_id);
			expect([ids.length, new Set(ids).size]).toEqual([3, 3]);
		} finally {
			now.mockRestore();
		}
	});

	it("starts nothing when its events cannot be heard, or cancelled before they are", async () => {
		mocks.tauri = true;
		await mountHosts();
		mocks.listen.mockRejectedValueOnce(new Error("event API gone"));
		await press("h1", ticket());
		expect(words(file("h1"))).toContain("event API gone");
		let release: () => void = () => {};
		mocks.listen.mockImplementationOnce(
			() => new Promise((resolve) => (release = () => resolve(() => {}))),
		);
		await press("h2", ticket());
		useToastStore().act(useToastStore().messages[0]?.id ?? -1);
		release();
		await flush();
		expect(toasts()).toEqual([]);
		expect(commands()).not.toContain("download_hub_file_to");
	});

	it.each([...REFUSALS, ["UNAUTHORIZED", "The logs could not be read."]])(
		"says %s in the toast when it comes after the dialog",
		async (code, said) => {
			mocks.tauri = true;
			await mountHosts();
			await press("h1", ticket());
			const { request } = mocks.invoke.mock.calls[1]?.[1] ?? {};
			events.get("download-ended")?.({
				payload: {
					download_id: request.download_id,
					item_id: "1",
					outcome: "failed",
					code,
					error: "the hub's words",
				},
			});
			expect([toasts(), alerts(file("h1"))]).toEqual([[said], []]);
		},
	);
});

describe("Settings › Logs: following the hub", () => {
	it("shows what changed elsewhere, in the rows and in the count", async () => {
		const date = END.toISOString();
		hub.machines.push(machine("h1", { on: true, state: "until", date }));
		await mount([host("h1", "raspberrypi")]);
		const reads = async (next: typeof hub) => {
			hub = next;
			useLoggingStore().changed();
			await flush();
			return [
				count(),
				...[...root.querySelectorAll("[data-machine]")].map((el) => words(el.querySelector("b"))),
				stateOf("h1"),
			];
		};
		const pc = "Hub computer";
		// Its end.
		expect(
			await reads({
				by_hand: null,
				machines: [machine("local"), machine("h1", { state: "ended", date })],
			}),
		).toEqual([
			"Off",
			pc,
			"raspberrypi",
			"Turned off by itself on Dec 23, 04:12 AM, after 24 hours.",
		]);
		// By hand: a host duplicated while it is not connected, then removed.
		const on = { on: true, state: "no_end" };
		useHostsStore().hosts = [host("h1", "raspberrypi"), host("h2", "copy")];
		expect(
			await reads({
				by_hand: "debug",
				machines: [
					machine("local", on),
					machine("h1", on),
					machine("h2", { ...on, state: "not_connected", agent_connected: false }),
				],
			}),
		).toEqual(["On for 3 of 3 machines", pc, "raspberrypi", "copy", "On, with no end time"]);
		useHostsStore().hosts = [host("h1", "raspberrypi")];
		expect(
			await reads({ by_hand: "debug", machines: [machine("local", on), machine("h1", on)] }),
		).toEqual(["On for 2 of 2 machines", pc, "raspberrypi", "On, with no end time"]);
	});

	it("shows a host that connects, one that leaves and one made local", async () => {
		const date = END.toISOString();
		const on = { on: true, date };
		const away = { ...on, state: "not_connected", agent_connected: false };
		hub.machines.push(machine("h1", away));
		await mount([host("h1", "raspberrypi")]);
		const shown = () => [stateOf("h1"), words(file("h1")?.querySelector(".note"))];
		const waiting = "Not connected: starts when it connects. Ends Dec 23, 04:12 AM.";
		expect(shown()).toEqual([waiting, "Not connected."]);
		hub.machines[1] = machine("h1", { ...on, state: "until", logs_dir: "/home/pi/logs" });
		useLoggingStore().changed();
		await flush();
		expect(shown()).toEqual(["On until Dec 23, 04:12 AM", "/home/pi/logs"]);
		// Another agent there now, which tells no folder.
		hub.machines[1] = machine("h1", { ...on, state: "until" });
		useLoggingStore().changed();
		await flush();
		expect(words(file("h1")?.querySelector(".machine-text"))).toBe("raspberrypi");
		hub.machines[1] = machine("h1", away);
		useLoggingStore().changed();
		await flush();
		expect(shown()).toEqual([waiting, "Not connected."]);
		expect(count()).toBe("On for 1 of 2 machines");
		hub.machines = [machine("local", { ...on, state: "until" })];
		useHostsStore().hosts = [host("h1", "raspberrypi", "local")];
		useLoggingStore().changed();
		await flush();
		expect([row("h1"), file("h1"), count()]).toEqual([null, null, "On for 1 of 1 machine"]);
	});

	const change = () => useLoggingStore().changed();
	const switchLocal = () => toggle("local")?.click();
	const switchAll = () => button("Turn on everywhere")?.click();
	const GET = "GET /api/logging";
	const PUT_LOCAL = "PUT /api/logging/machines/local";
	const PUT_ALL = "PUT /api/logging";
	it.each<[string, () => void, () => void, string[]]>([
		["a read during a read", change, change, [GET, GET]],
		["a switch during a read", change, switchLocal, [GET, PUT_LOCAL]],
		["a read during a switch", switchLocal, change, [PUT_LOCAL, GET]],
		["a switch during a switch", switchLocal, switchAll, [PUT_LOCAL, PUT_ALL]],
	])(
		"asks one thing at a time and ends on the last answer: %s",
		async (_name, first, second, expected) => {
			await mount();
			hold(2);
			first();
			await flush();
			second();
			await flush();
			expect(sent()).toEqual(expected.slice(0, 1));
			expect(toggle("local")?.checked).toBe(false);
			release[0]?.(only(NO_END));
			await flush();
			expect(sent()).toEqual(expected);
			expect(stateOf("local")).toBe("On, with no end time");
			release[1]?.(only({ state: "exception" }));
			await flush();
			expect(stateOf("local")).toBe("Off here, whatever config.toml says.");
			expect(sent()).toEqual(expected);
		},
	);

	it("reads once more for all that changed during a read", async () => {
		await mount();
		hold(1);
		change();
		await flush();
		change();
		change();
		change();
		await flush();
		expect(sent()).toEqual([GET]);
		hub.machines = [machine("local", NO_END)];
		// Handled by the hub before the change.
		release[0]?.(only({}));
		await flush();
		expect([sent(), stateOf("local")]).toEqual([[GET, GET], "On, with no end time"]);
	});

	it("keeps what a switch did when the read after it fails, and says so until an answer", async () => {
		await mount();
		hold(2);
		switchLocal();
		change();
		await flush();
		release[0]?.(only(NO_END));
		await flush();
		release[1]?.(refusal("no answer"));
		await flush();
		expect(toggle("local")?.checked).toBe(true);
		expect(alerts()).toEqual(["Could not read the state of detailed logging: no answerTry again"]);
		// A switch's answer is the whole state too.
		switchLocal();
		await flush();
		expect([toggle("local")?.checked, alerts()]).toEqual([false, []]);
	});

	it("goes on with the next request when one is never answered", async () => {
		await mount();
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		mocks.hubFetch.mockImplementationOnce(
			(_url: string, init: RequestInit) =>
				new Promise((_, reject) => {
					init.signal?.addEventListener("abort", () => reject(new Error("timed out")));
				}),
		);
		change();
		switchLocal();
		await flush();
		expect([sent(), timeout.mock.calls]).toEqual([[GET], [[27_000]]]);
		deadline.abort();
		await flush();
		timeout.mockRestore();
		expect([sent(), toggle("local")?.checked]).toEqual([[GET, PUT_LOCAL], true]);
	});

	it.each<[string, () => void, () => void, string]>([
		[
			"one machine",
			switchLocal,
			() => hub.machines.push(machine("h1")),
			"Could not change detailed logging: timed out",
		],
		["every machine", switchAll, () => {}, "Could not change detailed logging: timed out"],
		[
			"off, with a level by hand",
			() => button("Turn off everywhere")?.click(),
			() => {
				hub = { by_hand: "debug", machines: [machine("local", { state: "exception" })] };
			},
			"Could not change detailed logging: timed out",
		],
	])(
		"says a switch failed until the hub's state shows it done: %s",
		async (_name, ask, before, message) => {
			before();
			await mount();
			mocks.hubFetch.mockRejectedValueOnce(new Error("timed out"));
			ask();
			await flush();
			expect(sent()).toHaveLength(2);
			expect(sent()[1]).toBe(GET);
			expect(alerts()).toEqual([message]);
			// The hub had done it, and could not say so yet.
			hub = {
				by_hand: null,
				machines: [machine("local", hub.by_hand === null ? NO_END : {}), ...hub.machines.slice(1)],
			};
			change();
			await flush();
			expect(alerts()).toEqual([]);
		},
	);

	it("still sends the switches asked before the page closed, and no read", async () => {
		await mount();
		hold(1);
		change();
		await flush();
		change();
		switchLocal();
		switchAll();
		close();
		release[0]?.(only({}));
		await flush();
		expect(sent()).toEqual([GET, PUT_LOCAL, PUT_ALL]);
	});

	it("shows a page opened later its own read only", async () => {
		await mount();
		hold(3);
		change();
		await flush();
		change();
		switchLocal();
		const pinia = getActivePinia();
		close();
		await mount([], pinia);
		change();
		release[0]?.(only(NO_END));
		await flush();
		expect([sent(), row("local")]).toEqual([[GET, PUT_LOCAL], null]);
		release[1]?.(only(NO_END));
		await flush();
		expect([sent(), row("local")]).toEqual([[GET, PUT_LOCAL, GET], null]);
		release[2]?.(only({ state: "exception" }));
		await flush();
		expect(stateOf("local")).toBe("Off here, whatever config.toml says.");
		expect(sent()).toEqual([GET, PUT_LOCAL, GET]);
	});

	it("says nothing on a page opened later of a read that failed before", async () => {
		await mount();
		hold(2);
		change();
		await flush();
		const pinia = getActivePinia();
		close();
		await mount([], pinia);
		release[0]?.(refusal());
		await flush();
		expect([release.length, alerts()]).toEqual([2, []]);
	});

	it("says a read failed, keeps the rows it had and reads again on demand", async () => {
		await mount();
		mocks.hubFetch.mockImplementationOnce(async () => {
			throw new Error("no answer");
		});
		change();
		await flush();
		expect(alerts()).toEqual(["Could not read the state of detailed logging: no answerTry again"]);
		expect(toggle("local")?.checked).toBe(false);
		hub.machines = [machine("local", NO_END)];
		button("Try again")?.click();
		await flush();
		expect([toggle("local")?.checked, alerts()]).toEqual([true, []]);
	});

	it("asks the hub nothing once the page is closed", async () => {
		await mount();
		app?.unmount();
		app = null;
		const before = mocks.hubFetch.mock.calls.length;
		useLoggingStore().changed();
		await flush();
		expect(mocks.hubFetch.mock.calls.length).toBe(before);
	});
});
