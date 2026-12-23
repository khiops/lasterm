/**
 * Settings › Logs (#1339): what each machine's row says, the switches, this
 * computer's folder, and the page following the hub.
 */
import type { Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useHostsStore } from "../../../stores/hosts.js";
import { useLoggingStore } from "../../../stores/logging.js";
import LogsCategory from "./LogsCategory.vue";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), hubFetch: vi.fn(), tauri: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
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
const button = (label: string) =>
	[...root.querySelectorAll<HTMLButtonElement>("button")].find((el) => words(el) === label);
const requests = () =>
	mocks.hubFetch.mock.calls
		.filter(([, init]) => init?.method === "PUT")
		.map(([url, init]) => [url, init.body]);

function host(id: string, label: string, type: "ssh" | "local" = "ssh"): Host {
	return { id, label, type } as Host;
}

async function mount(hosts: Host[] = []) {
	const pinia = createPinia();
	setActivePinia(pinia);
	useHostsStore().hosts = hosts;
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(LogsCategory) });
	app.use(pinia);
	app.mount(root);
	await flush();
}

/** The same, as the user's own time zone shows it. */
const END = new Date(new Date().getFullYear(), 11, 23, 4, 12);
const LAST_YEAR = new Date(new Date().getFullYear() - 1, 11, 23, 4, 12);

beforeEach(() => {
	hub = { by_hand: null, machines: [machine("local")] };
	kept = 7;
	mocks.tauri = false;
	mocks.invoke.mockReset().mockResolvedValue(undefined);
	mocks.hubFetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
		const path = url.replace("https://hub.test", "");
		if (path === "/api/config/logging") {
			if (init?.method === "PUT") kept = JSON.parse(String(init.body)).agentFilesKept;
			return json({ agentFilesKept: kept });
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
			"Turned on for every machine in config.toml, with no end time. A machine turned off here is an exception. Turn off everywhere changes that line.",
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
			"Computer running Lasterm",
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

	it("says nothing of a refusal once another switch went through, or the page was left", async () => {
		await mount();
		const refusal = () => json({ error: { code: "LOGGING_NOT_CHANGED", message: "refused" } }, 500);
		let refuse: (response: Response) => void = () => {};
		const held = () => new Promise<Response>((resolve) => (refuse = resolve));
		mocks.hubFetch.mockImplementationOnce(held);
		toggle("local")?.click();
		button("Turn on everywhere")?.click();
		await flush();
		refuse(refusal());
		await flush();
		expect(root.querySelector('[role="alert"]')).toBe(null);
		mocks.hubFetch.mockImplementationOnce(held);
		toggle("local")?.click();
		const store = useLoggingStore();
		app?.unmount();
		app = null;
		store.show();
		refuse(refusal());
		await flush();
		expect(store.switchError).toBe(null);
		store.hide();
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
	});
});

describe("Settings › Logs: the log files", () => {
	it("opens this computer's folder in the desktop, naming no path, and says why it could not", async () => {
		mocks.tauri = true;
		hub.machines = [machine("local", { logs_dir: "C:\\logs" }), machine("h1", { logs_dir: "/l" })];
		await mount([host("h1", "raspberrypi")]);
		expect(words(row("local")?.querySelector("b"))).toBe("This computer");
		expect(file("h1")?.querySelector("button")).toBe(null);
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

	it("offers no folder to open in a browser", async () => {
		await mount();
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
		const field = root.querySelector<HTMLInputElement>("#agent-log-files-kept");
		expect(field?.disabled).toBe(true);
		answer(json({ agentFilesKept: 12 }));
		await flush();
		expect([field?.disabled, field?.value]).toEqual([false, "12"]);
	});

	it("saves the number of files kept, 0 included, and shows it when read again", async () => {
		await mount();
		const field = () => root.querySelector<HTMLInputElement>("#agent-log-files-kept");
		const enter = async (value: string) => {
			const input = field();
			if (!input) throw new Error("no field");
			input.value = value;
			input.dispatchEvent(new Event("change"));
			await flush();
		};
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
		expect(words(root.querySelector('[role="alert"]'))).toMatch(/^A whole number from 0 to /);
	});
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
			];
		};
		const pc = "Computer running Lasterm";
		// Its end.
		expect(
			await reads({
				by_hand: null,
				machines: [machine("local"), machine("h1", { state: "ended", date })],
			}),
		).toEqual(["Off", pc, "raspberrypi"]);
		// By hand: a host duplicated while it is not connected, then removed.
		const on = { on: true, state: "no_end" };
		useHostsStore().hosts = [host("h1", "raspberrypi"), host("h2", "copy")];
		expect(
			await reads({
				by_hand: "debug",
				machines: [
					machine("local", on),
					machine("h1", on),
					machine("h2", { ...on, state: "not_connected" }),
				],
			}),
		).toEqual(["On for 3 of 3 machines", pc, "raspberrypi", "copy"]);
		useHostsStore().hosts = [host("h1", "raspberrypi")];
		expect(
			await reads({ by_hand: "debug", machines: [machine("local", on), machine("h1", on)] }),
		).toEqual(["On for 2 of 2 machines", pc, "raspberrypi"]);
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
		hub.machines[1] = machine("h1", away);
		useLoggingStore().changed();
		await flush();
		expect(shown()).toEqual([waiting, "Not connected."]);
		expect(count()).toBe("On for 1 of 2 machines");
		hub.machines.pop();
		useHostsStore().hosts = [host("h1", "raspberrypi", "local")];
		useLoggingStore().changed();
		await flush();
		expect([row("h1"), file("h1"), count()]).toEqual([null, null, "Off"]);
	});

	it("ends on the latest state, whatever order the answers come in", async () => {
		await mount();
		const answers: ((response: Response) => void)[] = [];
		const held = () => new Promise<Response>((resolve) => answers.push(resolve));
		mocks.hubFetch.mockImplementationOnce(held).mockImplementationOnce(held);
		useLoggingStore().changed();
		useLoggingStore().changed();
		answers[1]?.(
			json({ by_hand: null, machines: [machine("local", { on: true, state: "no_end" })] }),
		);
		await flush();
		answers[0]?.(json({ by_hand: null, machines: [machine("local")] }));
		await flush();
		expect(toggle("local")?.checked).toBe(true);
	});

	it("keeps saying that the last read failed when an older answer comes in after it", async () => {
		await mount();
		let release: (response: Response) => void = () => {};
		mocks.hubFetch
			.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)))
			.mockImplementationOnce(async () => {
				throw new Error("no answer");
			});
		useLoggingStore().changed();
		useLoggingStore().changed();
		await flush();
		release(json({ by_hand: null, machines: [machine("local", { on: true, state: "no_end" })] }));
		await flush();
		expect(toggle("local")?.checked).toBe(false);
		expect(button("Try again")).toBeDefined();
	});

	it("says a read failed and reads again on demand", async () => {
		mocks.hubFetch.mockImplementationOnce(async () => {
			throw new Error("no answer");
		});
		await mount();
		expect(words(root.querySelector('[role="alert"] span'))).toBe(
			"Could not read the state of detailed logging: no answer",
		);
		expect(row("local")).toBe(null);
		button("Try again")?.click();
		await flush();
		expect(row("local")).not.toBe(null);
		expect(root.querySelector('[role="alert"]')).toBe(null);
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
