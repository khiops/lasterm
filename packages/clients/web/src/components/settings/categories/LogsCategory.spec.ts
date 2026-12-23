/**
 * Settings › Logs (#1339): what each machine's row says, the switches, this
 * computer's folder, and the page following the hub.
 */
import type { Host } from "@lasterm/shared";
import { createPinia, getActivePinia, type Pinia, setActivePinia } from "pinia";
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
/** Hold the next `count` answers of the hub, released one by one, in any order. */
function hold(count: number): ((response: Response) => void)[] {
	const release: ((response: Response) => void)[] = [];
	for (let i = 0; i < count; i++) {
		mocks.hubFetch.mockImplementationOnce(
			() => new Promise<Response>((resolve) => release.push(resolve)),
		);
	}
	return release;
}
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
	useHostsStore().hosts = hosts;
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(LogsCategory) });
	app.use(pinia);
	app.mount(root);
	await flush();
}

const ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;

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
		const release = hold(1);
		toggle("h1")?.click();
		toggle("h2")?.click();
		await flush();
		expect(toggle("h2")?.checked).toBe(true);
		release[0]?.(refusal());
		await flush();
		expect(alerts(row("h1"))).toEqual(["Could not change detailed logging: refused"]);
		expect(alerts()).toHaveLength(1);
		// Asked again, and done.
		toggle("h1")?.click();
		await flush();
		expect([toggle("h1")?.checked, alerts()]).toEqual([true, []]);
	});

	it("says nothing of a machine's refusal once every machine was switched since", async () => {
		await mount();
		const release = hold(1);
		toggle("local")?.click();
		button("Turn on everywhere")?.click();
		await flush();
		expect([requests().length, toggle("local")?.checked]).toEqual([2, true]);
		release[0]?.(refusal());
		await flush();
		expect(alerts()).toEqual([]);
		mocks.hubFetch.mockResolvedValueOnce(refusal("cannot be written"));
		button("Turn off everywhere")?.click();
		await flush();
		expect(alerts()).toEqual(["Could not change detailed logging: cannot be written"]);
	});

	it("says nothing on a page opened since of what was refused before", async () => {
		await mount();
		const release = hold(1);
		toggle("local")?.click();
		await flush();
		expect(requests()).toHaveLength(1);
		const pinia = getActivePinia();
		app?.unmount();
		root.remove();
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
		hub.machines = [machine("local", { logs_dir: "C:\\logs" })];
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
				stateOf("h1"),
			];
		};
		const pc = "Computer running Lasterm";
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

	it.each<[string, () => void, () => void]>([
		["two reads", () => useLoggingStore().changed(), () => useLoggingStore().changed()],
		["a read, then a switch", () => useLoggingStore().changed(), () => toggle("local")?.click()],
		["two switches", () => toggle("local")?.click(), () => button("Turn on everywhere")?.click()],
	])(
		"ends on the latest state, whatever order the answers come in: %s",
		async (_name, first, second) => {
			await mount();
			const before = mocks.hubFetch.mock.calls.length;
			const release = hold(2);
			first();
			second();
			expect(mocks.hubFetch.mock.calls.length).toBe(before + 2);
			const on = machine("local", { on: true, state: "no_end" });
			release[1]?.(json({ by_hand: null, machines: [on] }));
			await flush();
			release[0]?.(json({ by_hand: null, machines: [machine("local")] }));
			await flush();
			expect(toggle("local")?.checked).toBe(true);
		},
	);

	it("shows what a switch did although the read sent after it failed, and says that one did", async () => {
		await mount();
		const release = hold(2);
		toggle("local")?.click();
		useLoggingStore().changed();
		release[1]?.(refusal("no answer"));
		await flush();
		const on = machine("local", { on: true, state: "no_end" });
		release[0]?.(json({ by_hand: null, machines: [on] }));
		await flush();
		expect(toggle("local")?.checked).toBe(true);
		expect(alerts()).toEqual(["Could not read the state of detailed logging: no answerTry again"]);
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
