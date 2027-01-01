/**
 * The window, mounted whole (App.fixture.ts) against a hub the test answers, and driven as a user
 * drives it: keys on the window, clicks on what it draws, frames from the hub. What each part
 * decides on its own is tested beside it (utils/*.spec.ts, components/*.spec.ts); here, that the
 * window wires them together (#936).
 */
import { BUNDLED_THEMES, DEFAULT_APPEARANCE, DEFAULT_PROFILE } from "@lasterm/shared";
import * as tauriCore from "@tauri-apps/api/core";
import * as tauriEvent from "@tauri-apps/api/event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useDisplayLanguageStore } from "./stores/display-language.js";
import type { ExplorerFolder } from "./utils/desktop-open-folder.js";
import * as tauriRuntime from "./utils/tauri-runtime.js";

vi.mock("./services/ws-client.js", () =>
	import("./App.doubles.fixture.js").then((m) => m.wsClientModule),
);
vi.mock("@xterm/xterm", () => import("./App.doubles.fixture.js").then((m) => m.xtermModule));
vi.mock("@xterm/addon-fit", () => import("./App.doubles.fixture.js").then((m) => m.fitAddonModule));
vi.mock("@xterm/addon-unicode11", () =>
	import("./App.doubles.fixture.js").then((m) => m.unicodeAddonModule),
);
vi.mock("@xterm/addon-search", () =>
	import("./App.doubles.fixture.js").then((m) => m.searchAddonModule),
);
vi.mock("./composables/terminal-font.js", () => ({ awaitTerminalFont: () => Promise.resolve() }));
vi.mock("./composables/useBellSound.js", () => ({ playBellSound: vi.fn() }));
vi.mock("@tauri-apps/api/core", { spy: true });
vi.mock("@tauri-apps/api/event", { spy: true });

/**
 * The desktop's side of folders from File Explorer (#1236), as its commands answer: a queue the
 * page takes with a token, the token of the previous call returning that call's batch again.
 * Only the IPC boundary is replaced; the page's own logic runs as in the app.
 */
const desktopFolders = vi.hoisted(() => ({
	available: false,
	queue: [] as ExplorerFolder[],
	last: null as { token: string; batch: ExplorerFolder[] } | null,
	takes: [] as string[],
	hasRejectsOnce: false,
	takeRejectsOnce: false,
	listenRejects: false,
	hold: null as Promise<void> | null,
	hasHold: null as Promise<void> | null,
	listener: null as (() => void) | null,
}));
vi.mock("./utils/desktop-open-folder.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./utils/desktop-open-folder.js")>();
	return {
		...actual,
		folderRequestsAvailable: () => desktopFolders.available,
		hasOpenFolderRequests: async () => {
			if (desktopFolders.hasHold !== null) await desktopFolders.hasHold;
			if (desktopFolders.hasRejectsOnce) {
				desktopFolders.hasRejectsOnce = false;
				throw new Error("IPC failed");
			}
			return desktopFolders.queue.length > 0;
		},
		takeOpenFolderRequests: async (token: string) => {
			desktopFolders.takes.push(token);
			if (desktopFolders.hold !== null) await desktopFolders.hold;
			let batch: ExplorerFolder[];
			if (desktopFolders.last?.token === token) {
				batch = desktopFolders.last.batch;
			} else {
				batch = desktopFolders.queue.splice(0);
				desktopFolders.last = { token, batch };
			}
			if (desktopFolders.takeRejectsOnce) {
				desktopFolders.takeRejectsOnce = false;
				throw new Error("IPC reply lost");
			}
			return [...batch];
		},
		listenOpenFolderRequested: async (onRequest: () => void) => {
			if (desktopFolders.listenRejects) throw new Error("IPC failed");
			desktopFolders.listener = onRequest;
			return () => {
				desktopFolders.listener = null;
			};
		},
	};
});

import {
	type ChannelRow,
	CLIENT_HERE,
	type FakeHub,
	type HostRow,
	json,
	terminalGround,
} from "./App.doubles.fixture.js";
import {
	asking,
	button,
	choosePaletteRow,
	click,
	dialogs,
	focusPane,
	HOST_A,
	HOST_B,
	type LayoutSetup,
	mountWindow,
	mouseDown,
	type PaneNode,
	pane,
	panesShown,
	paneWithKeyboard,
	press,
	rightClick,
	runPaletteRow,
	settle,
	shareOf,
	split,
	splitAround,
	tabs,
	term,
	unmountWindow,
	vacant,
	type WindowSetup,
} from "./App.fixture.js";
import { WALLPAPER_FADE_MS } from "./composables/useWallpaper.js";
import { useChannelsStore } from "./stores/channels.js";
import { useDownloadsStore } from "./stores/downloads.js";
import { useHostVerifyStore } from "./stores/host-verify.js";
import { useHostsStore } from "./stores/hosts.js";
import { useNotificationStore } from "./stores/notifications.js";
import { useProfilesStore } from "./stores/profiles.js";
import { useSettingsStore } from "./stores/settings.js";
import { useThemeStore } from "./stores/theme.js";
import { useToastStore } from "./stores/toast.js";
import { useTransfersStore } from "./stores/transfers.js";
import { APP_SHORTCUTS, type AppActionId } from "./utils/app-shortcuts.js";
import { CONFIRMATIONS } from "./utils/confirmations.js";
import { listedDownload, ShellDownloads } from "./utils/desktop-downloads.fixture.js";
import { OPEN_FOLDER_TOKEN_KEY } from "./utils/desktop-open-folder.js";

const live = (id: string, hostId = HOST_A): ChannelRow => ({
	id,
	hostId,
	status: "live",
	title: id,
});
const ended = (id: string, hostId = HOST_A): ChannelRow => ({
	id,
	hostId,
	status: "dead",
	title: id,
});
const ALPHA: HostRow = { id: HOST_A, label: "alpha", type: "local" };
const BRAVO: HostRow = { id: HOST_B, label: "bravo", type: "ssh", sort_order: 1, connected: true };
/** Bravo with no session yet, as in a window just opened: its first SPAWN connects it. */
const BRAVO_AWAY: HostRow = { id: HOST_B, label: "bravo", type: "ssh", sort_order: 1 };

/** The ended terminals the window asked the hub to delete, by id. */
function deleted(hub: { rest: Array<{ method: string; path: string; body?: unknown }> }): string[] {
	return hub.rest
		.filter((c) => c.method === "DELETE" && c.path.startsWith("/api/channels/"))
		.flatMap((c) =>
			c.path === "/api/channels/dead/named"
				? (c.body as { channels: Array<{ id: string }> }).channels.map((named) => named.id)
				: [`ended or deleted: ${c.path}`],
		);
}

/** What the window sent a terminal's program, one INPUT frame an entry, decoded. */
function typed(hub: FakeHub, channelId: string): string[] {
	return hub
		.frames("INPUT")
		.filter((frame) => frame.channelId === channelId)
		.map((frame) => new TextDecoder().decode(frame.data as Uint8Array));
}

/** A promise the test releases. */
function held(): { promise: Promise<void>; release: () => void } {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

/** Whether the sidebar lists a terminal. */
function listed(channelId: string): boolean {
	return document.querySelector(`.channel-sidebar [data-channel-id="${channelId}"]`) !== null;
}

/** Answer a SPAWN the hub has not answered with a new terminal. */
function accept(hub: FakeHub, spawn: Record<string, unknown> | undefined, channelId: string): void {
	hub.channels = [
		...hub.channels,
		{ id: channelId, hostId: spawn?.hostId as string, status: "live", title: channelId },
	];
	hub.hear({ type: "SPAWN_OK", channelId, hostId: spawn?.hostId, requestId: spawn?.requestId });
}

/** The ended terminal's card in a pane, once the hub said it ended. */
async function cardIn(paneId: string): Promise<HTMLElement> {
	await vi.waitFor(() => {
		if (pane(paneId)?.querySelector(".exit-card") == null) throw new Error(`no card in ${paneId}`);
	});
	return pane(paneId)?.querySelector<HTMLElement>(".exit-card") as HTMLElement;
}

afterEach(async () => {
	await unmountWindow();
	vi.restoreAllMocks();
});

// "Delete this dead terminal?" is no longer asked: the overlay's options, and the setting, answer
// it (#574). What keeping or deleting means is tested in utils/exit-action.spec.ts.
describe("closing an ended terminal asks nothing", () => {
	// The card closes the pane at once, without a question, and deletes the terminal.
	it("closes an ended terminal's pane from its card at once, and deletes the terminal", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1"), ended("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		const card = await cardIn("P2");

		await click("Close", card);

		expect(asking()).toBe(false);
		expect(panesShown()).toEqual(["P1"]);
		await vi.waitFor(() => expect(deleted(hub)).toEqual(["T2"]));
	});

	// The overlay says whether to keep it, as "Keep ended terminals in the sidebar" says.
	it("keeps an ended terminal listed when its card closes it and the setting keeps them", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1"), ended("T2")],
			ui: { panes: { keepEnded: true } },
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		const card = await cardIn("P2");

		await click("Close", card);

		expect(panesShown()).toEqual(["P1"]);
		expect(deleted(hub)).toEqual([]);
		expect(listed("T2")).toBe(true);
	});

	// An end the pane learnt itself, from the hub's refusal, counts as one the list reports.
	it("deletes a terminal its pane found ended though the list says it runs", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1"), { ...live("T2"), attach: "ended" }],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		const card = await cardIn("P2");

		await click("Close", card);

		expect(panesShown()).toEqual(["P1"]);
		await vi.waitFor(() => expect(deleted(hub)).toEqual(["T2"]));
	});

	// A live terminal keeps running when its pane goes: it can be put back from the sidebar.
	it("closes a live terminal's pane from its menu and leaves the terminal running", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});

		await rightClick(pane("P1")?.querySelector(".terminal-pane"));
		await click("Close Pane");

		expect(panesShown()).toEqual(["P2"]);
		await settle();
		expect(deleted(hub)).toEqual([]);
		expect(hub.frames("KILL")).toEqual([]);
		expect(listed("T1")).toBe(true);
	});

	// The pane's own close, from the keyboard, of a terminal the list says ended.
	it("deletes an ended terminal whose pane closes on Ctrl+Shift+W", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		(await cardIn("P1")).focus();

		await press("W", { ctrl: true, shift: true });

		expect(panesShown()).toEqual(["P2"]);
		await vi.waitFor(() => expect(deleted(hub)).toEqual(["T1"]));
	});

	it("keeps an ended terminal whose pane closes on Ctrl+Shift+W when the setting keeps them", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T2")],
			ui: { panes: { keepEnded: true } },
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		(await cardIn("P1")).focus();

		await press("W", { ctrl: true, shift: true });

		expect(panesShown()).toEqual(["P2"]);
		await settle();
		expect(deleted(hub)).toEqual([]);
		expect(listed("T1")).toBe(true);
	});

	// Closing a tab deletes the ended terminals it showed, at once; the live ones keep running.
	it("closes a tab at once and deletes the ended terminals it showed, not the live ones", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T2"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});

		await click("Close T1");

		expect(asking()).toBe(false);
		expect(tabs().map((tab) => tab.label)).toEqual(["T3"]);
		await vi.waitFor(() => expect(deleted(hub)).toEqual(["T1"]));
	});

	// Wrong implementation: tell the uploads alone what left the tabs.
	it.each(["pane", "tab"])("says that a download goes on when its %s closes", async (closed) => {
		await mountWindow({
			channels: [live("T1"), live("T2"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});
		const shell = new ShellDownloads();
		const stop = useDownloadsStore().follow(shell);
		onTestFinished(stop);
		await settle();
		shell.say([listedDownload("logs", ["under_way"], { terminal: "T1" })]);

		if (closed === "tab") await click("Close T1");
		else {
			await focusPane("P1");
			await press("W", { ctrl: true, shift: true });
		}
		await settle();

		expect(useToastStore().messages.map((toast) => toast.text)).toEqual([
			"1 download continues in Transfers",
		]);
		expect(shell.orders).toEqual([]);
	});

	it("closes a tab over an ended terminal and keeps it listed when the setting keeps them", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T3")],
			ui: { panes: { keepEnded: true } },
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});

		await click("Close T1");

		expect(tabs().map((tab) => tab.label)).toEqual(["T3"]);
		await settle();
		expect(deleted(hub)).toEqual([]);
		expect(listed("T1")).toBe(true);
	});

	// The old question is gone from the list of confirmations a user can turn back on.
	it("lists no question about closing an ended terminal among the confirmations", () => {
		expect(CONFIRMATIONS.map((entry) => entry.key)).not.toContain("ConfirmCloseDeadTab");
	});
});

// "Always do this" on one overlay reaches the overlays already waiting only on screen (#586):
// every pane of the tab shown, not only the one selected. Which overlays follow a choice is
// tested in utils/exit-action.spec.ts.
describe("the panes on screen", () => {
	async function threeEnded() {
		return mountWindow({
			channels: [ended("T1"), ended("T2"), ended("T3")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split("vertical", term("T1", "P1"), term("T2", "P2")),
						activePane: "P1",
					},
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});
	}

	/** "Always do this" checked on a pane's card, then Close. */
	async function alwaysClose(paneId: string): Promise<void> {
		const card = await cardIn(paneId);
		const always = card.querySelector<HTMLInputElement>('.exit-option input[type="checkbox"]');
		always?.click();
		await settle(2);
		await click("Close", card);
	}

	it("answers every ended pane of the tab shown when Always do this is chosen on one", async () => {
		const { hub } = await threeEnded();
		await cardIn("P2");

		await alwaysClose("P1");

		await vi.waitFor(() => expect(deleted(hub).sort()).toEqual(["T1", "T2"]));
		expect(panesShown()).not.toContain("P2");
	});

	it("answers an ended pane of a tab not shown only once its tab is shown", async () => {
		const { hub } = await threeEnded();
		await cardIn("P2");
		await cardIn("P3");
		await alwaysClose("P1");
		await vi.waitFor(() => expect(deleted(hub).sort()).toEqual(["T1", "T2"]));
		await settle();
		expect(deleted(hub)).not.toContain("T3");

		await press("Tab", { ctrl: true });

		await vi.waitFor(() => expect(deleted(hub)).toContain("T3"));
	});

	// The tab shown is the active one: the others are kept, hidden.
	it("shows the panes of the active tab and keeps the others hidden", async () => {
		await mountWindow({
			channels: [live("T1"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});
		expect(panesShown()).toEqual(["P1"]);

		await press("Tab", { ctrl: true });

		expect(panesShown()).toEqual(["P3"]);
		expect(pane("P1")).not.toBeNull();
	});
});

// The empty pane is a host picker, and a new tab follows [tabs] scope (#625). What the picker
// does is tested in useHostPicker.spec.ts; what a new tab opens, in useLayout.spec.ts.
describe("an empty pane's host, and a new tab", () => {
	/** Choose a host in the empty pane's picker. */
	async function pickHost(label: string): Promise<void> {
		const row = [...document.querySelectorAll<HTMLElement>('.vacant-pane [role="option"]')].find(
			(option) => option.querySelector(".host-pick-row__label")?.textContent?.trim() === label,
		);
		if (row === undefined) throw new Error(`no host "${label}" in the picker`);
		row.click();
		await settle();
	}

	/** The host the rail has selected. */
	function hostInView(): string | null {
		return (
			document.querySelector('.host-rail [aria-pressed="true"]')?.getAttribute("aria-label") ?? null
		);
	}

	it("spawns an empty pane's terminal on the host its picker chose, not the host in view", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});
		expect(hostInView()).toBe("alpha");

		await pickHost("bravo");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_B });
	});

	it("opens Add Host from an empty pane's picker", async () => {
		await mountWindow({ layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] } });

		await click("Add a host", document.querySelector(".vacant-pane") ?? document);

		expect(document.querySelector(".host-modal h2")?.textContent?.trim()).toBe("Add Host");
	});

	// With the bar showing one host's tabs, the tab in front taking a terminal on another host,
	// and none left on the host in view, would leave the bar: that host comes into view.
	it("brings the host its picker chose into view where the bar shows one host's tabs", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});

		await pickHost("bravo");

		await vi.waitFor(() => expect(hostInView()).toBe("bravo"));
		expect(hub.calls("GET", "/api/channels").some((c) => c.query.get("host_id") === HOST_B)).toBe(
			true,
		);
	});

	it("leaves the host in view where the bar shows every host's tabs", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});

		await pickHost("bravo");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hostInView()).toBe("alpha");
	});

	it("leaves the host in view while the tab still shows one of its terminals", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1")],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});

		await pickHost("bravo");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hostInView()).toBe("alpha");
	});

	/** Choose a detached terminal in the empty pane's picker, by its title. */
	async function pickTerminal(title: string): Promise<void> {
		const row = [...document.querySelectorAll<HTMLElement>('.vacant-pane [role="option"]')].find(
			(option) => option.querySelector(".picker-terminal-title")?.textContent?.trim() === title,
		);
		if (row === undefined) throw new Error(`no terminal "${title}" in the picker`);
		row.click();
		await settle();
	}

	/** The terminals the empty pane's picker offers to put back, by title. */
	function terminalsOffered(): string[] {
		return [...document.querySelectorAll(".vacant-pane .picker-terminal-title")].map(
			(el) => el.textContent?.trim() ?? "",
		);
	}

	/** The titles of the panes the tab shown holds. */
	function titlesShown(): string[] {
		return [
			...document.querySelectorAll(".pane-tab-container:not([style*='none']) .pane-title"),
		].map((el) => el.textContent?.trim() ?? "");
	}

	// A terminal that runs, shown in no pane, is put back in the empty one: nothing is spawned.
	it("fills an empty pane with a detached terminal of the host in view", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});

		await pickTerminal("T1");

		expect(titlesShown()).toEqual(["T1"]);
		expect(hub.frames("SPAWN")).toEqual([]);
		expect(hostInView()).toBe("alpha");
	});

	it("fills an empty pane with a detached terminal and keeps its host in view with a per-host bar", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1"), live("T2")],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T2", "P2"), vacant("V1")) }] },
		});

		await pickTerminal("T1");

		expect(titlesShown()).toEqual(["T2", "T1"]);
		expect(hub.frames("SPAWN")).toEqual([]);
		expect(hostInView()).toBe("alpha");
	});

	// A detached terminal put back is the host in view's: that fill brings no other host into
	// view. Another host's terminal fills a pane when the picker connects that host: its own SPAWN
	// opens the terminal, which then fills the pane as a detached one would (useHostPicker.ts).
	it("offers to put back only the detached terminals of the host in view", async () => {
		await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1"), live("T9", HOST_B)],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});

		expect(terminalsOffered()).toEqual(["T1"]);
	});

	// With the bar showing one host's tabs, the tab in front filled with a terminal of a host it
	// connected, and none left of the host in view, would leave the bar: that host comes into view.
	it("brings into view the host it connects to fill an empty pane where the bar shows one host's tabs", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO_AWAY],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});

		await pickHost("bravo");

		await vi.waitFor(() => expect(hostInView()).toBe("bravo"));
		expect(hub.frames("SPAWN")).toHaveLength(1);
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_B });
	});

	it("leaves the host in view when it connects another to fill an empty pane where the bar shows every host", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO_AWAY],
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});

		await pickHost("bravo");

		await vi.waitFor(() => expect(emptyPaneShown()).toBeNull());
		await settle();
		expect(hub.frames("SPAWN")).toHaveLength(1);
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_B });
		expect(hostInView()).toBe("alpha");
	});

	it("leaves the host in view when it connects another to fill a pane beside one of its terminals", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO_AWAY],
			channels: [live("T1")],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});

		await pickHost("bravo");

		await vi.waitFor(() => expect(emptyPaneShown()).toBeNull());
		await settle();
		expect(titlesShown()).toHaveLength(2);
		expect(hub.frames("SPAWN")).toHaveLength(1);
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_B });
		expect(hostInView()).toBe("alpha");
	});

	// The user went back to work while the host connected (#1379).
	it("fills the empty pane without taking the pane in use when its host connects", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO_AWAY],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});
		hub.answersSpawns = false;
		await pickHost("bravo");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		await mouseDown(pane("P1"));
		focusPane("P1");

		accept(hub, hub.frames("SPAWN")[0], "B1");
		await vi.waitFor(() => expect(emptyPaneShown()).toBeNull());
		await settle();

		expect(titlesShown()).toHaveLength(2);
		expect(paneWithKeyboard()).toBe("P1");
		expect(document.querySelector(".channel-item--selected")?.getAttribute("data-channel-id")).toBe(
			"T1",
		);
	});

	it("makes the filled pane the active one when its host connects and no other has the keyboard", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO_AWAY],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});
		hub.answersSpawns = false;
		await pickHost("bravo");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));

		accept(hub, hub.frames("SPAWN")[0], "B1");
		await vi.waitFor(() => expect(emptyPaneShown()).toBeNull());
		await settle();
		await runPaletteRow("Release Write Lock");

		expect(hub.frames("WRITE_RELEASE").map((frame) => frame.channelId)).toEqual(["B1"]);
	});

	it("remembers the filled pane of a tab left while its host connected", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO_AWAY],
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
		});
		hub.answersSpawns = false;
		await pickHost("bravo");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		const showTab = async (index: number) => {
			document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[index]?.click();
			await settle();
		};
		await showTab(1);
		focusPane("P2");

		accept(hub, hub.frames("SPAWN")[0], "B1");
		await settle();
		await showTab(0);
		await runPaletteRow("Release Write Lock");

		expect(hub.frames("WRITE_RELEASE").map((frame) => frame.channelId)).toEqual(["B1"]);
	});

	it("leaves the host in view when a mixed-host tab's other terminal is still starting there", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: split("vertical", vacant("V1"), vacant("V2")) }] },
		});
		hub.answersSpawns = false;
		await pickHost("alpha");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));

		await pickHost("bravo");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(2));
		expect(hostInView()).toBe("alpha");
		expect(tabs().map((tab) => tab.selected)).toEqual([true]);

		const bravoSpawn = hub.frames("SPAWN").find((frame) => frame.hostId === HOST_B);
		if (!bravoSpawn) throw new Error("no spawn for Bravo");
		hub.channels = [{ id: "BRAVO-1", hostId: HOST_B, status: "live", title: "BRAVO-1" }];
		hub.hear({
			type: "SPAWN_OK",
			channelId: "BRAVO-1",
			hostId: HOST_B,
			requestId: bravoSpawn.requestId,
		});
		await vi.waitFor(() => expect(titlesShown()).toContain("BRAVO-1"));
		expect(hostInView()).toBe("alpha");
		expect(tabs().map((tab) => tab.selected)).toEqual([true]);
	});

	it("keeps a restored tab with no confirmed terminal available when tabs are filtered by host", async () => {
		await mountWindow({
			hosts: [ALPHA, BRAVO],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: term("PENDING", "P1") }] },
			storage: {
				"lasterm:pending-spawns": JSON.stringify({ PENDING: { hostId: HOST_B, sent: true } }),
			},
		});
		expect(hostInView()).toBe("alpha");
		expect(tabs().map((tab) => tab.selected)).toEqual([true]);
		expect(pane("P1")?.textContent).toContain("Retry");
	});

	it("opens an empty pane in a new tab from the tab bar's + where the bar shows every host", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});

		await click("Open new terminal");

		expect(tabs()).toHaveLength(2);
		expect(tabs()[1]?.selected).toBe(true);
		expect(
			document.querySelector(".pane-tab-container:not([style*='none']) .vacant-pane"),
		).not.toBeNull();
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("opens a terminal on the host in view from the tab bar's + where the bar shows one host", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1")],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});

		await click("Open new terminal");

		expect(tabs()).toHaveLength(2);
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_A });
	});

	// Enter on a host in the palette: a new tab with a terminal on it, there before the hub answers.
	it("opens the palette's host in a new tab with a terminal on it", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		hub.answersSpawns = false;

		await runPaletteRow("bravo");

		expect(tabs()).toHaveLength(2);
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_B });
		expect(hostInView()).toBe("alpha");
	});

	/** Two terminals asked of alpha from the palette, one after the other, neither started yet. */
	async function twoStarting(): Promise<FakeHub> {
		const { hub } = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		hub.answersSpawns = false;
		await runPaletteRow("alpha");
		await runPaletteRow("alpha");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(2));
		expect(tabs().map((tab) => tab.selected)).toEqual([false, false, true]);
		return hub;
	}

	/** The terminal the sidebar marks as the one in front. */
	function selectedInSidebar(): string | null {
		return (
			document.querySelector(".channel-item--selected")?.getAttribute("data-channel-id") ?? null
		);
	}

	async function showTab(index: number): Promise<void> {
		const target = document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[index];
		if (target === undefined) throw new Error(`no tab ${index}`);
		target.click();
		await settle();
	}

	/** A restored spawn retried in TAB1, with TAB2 in front when its answer arrives. */
	async function startingInSplit(root: PaneNode, activePane: string): Promise<FakeHub> {
		const { hub } = await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root, activePane },
					{ id: "TAB2", root: term("T2", "P2") },
				],
				active: 1,
			},
			storage: {
				"lasterm:pending-spawns": JSON.stringify({
					PENDING: { hostId: HOST_A, sent: true },
				}),
			},
		});
		hub.answersSpawns = false;
		await showTab(0);
		const retry = [...(pane("LP")?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(button) => button.textContent?.trim() === "Retry",
		);
		if (retry === undefined) throw new Error("no Retry for the restored spawn");
		retry.click();
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		await showTab(1);
		expect(selectedInSidebar()).toBe("T2");
		return hub;
	}

	// A terminal that started brought its tab to the front, over a tab opened since (#1238).
	it("leaves the tab opened since in front when a terminal still starting starts", async () => {
		const hub = await twoStarting();
		accept(hub, hub.frames("SPAWN")[1], "A2");
		await vi.waitFor(() => expect(selectedInSidebar()).toBe("A2"));

		accept(hub, hub.frames("SPAWN")[0], "A1");

		await vi.waitFor(() => expect(tabs()[1]?.label).toBe("A1"));
		await settle();
		expect(tabs().map((tab) => tab.selected)).toEqual([false, false, true]);
		expect(selectedInSidebar()).toBe("A2");
	});

	it("selects a terminal that starts in the tab in front", async () => {
		const hub = await twoStarting();

		accept(hub, hub.frames("SPAWN")[1], "A2");

		await vi.waitFor(() => expect(selectedInSidebar()).toBe("A2"));
		expect(tabs()[2]).toEqual({ label: "A2", selected: true });
	});

	it("selects a terminal on coming to its tab, started while another was in front", async () => {
		const hub = await twoStarting();
		accept(hub, hub.frames("SPAWN")[0], "A1");
		await vi.waitFor(() => expect(tabs()[1]?.label).toBe("A1"));

		expect(tabs().map((tab) => tab.selected)).toEqual([false, false, true]);
		const target = document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[1];
		expect(target).not.toBeUndefined();
		target?.click();

		await vi.waitFor(() => expect(selectedInSidebar()).toBe("A1"));
		expect(tabs().map((tab) => tab.selected)).toEqual([false, true, false]);
	});

	it("restores the remembered split pane, not the terminal that started behind", async () => {
		const hub = await startingInSplit(
			split("vertical", term("PENDING", "LP"), term("T1", "P1")),
			"P1",
		);

		accept(hub, hub.frames("SPAWN")[0], "A1");
		await settle();
		expect(tabs().map((tab) => tab.selected)).toEqual([false, true]);
		expect(selectedInSidebar()).toBe("T2");

		await showTab(0);
		expect(selectedInSidebar()).toBe("T1");
		await mouseDown(pane("LP"));
		await showTab(1);
		await showTab(0);
		await vi.waitFor(() => expect(selectedInSidebar()).toBe("A1"));
	});

	// The user went to another pane while it was starting (#1379).
	it("leaves the pane in use active when a terminal starting beside it starts", async () => {
		const hub = await startingInSplit(
			split("vertical", term("PENDING", "LP"), term("T1", "P1")),
			"P1",
		);
		await showTab(0);
		await mouseDown(pane("LP"));
		// Still starting, so nothing to take write access on.
		await runPaletteRow("Claim Write Lock");
		expect(hub.frames("WRITE_CLAIM")).toEqual([]);
		await mouseDown(pane("P1"));

		accept(hub, hub.frames("SPAWN")[0], "A1");
		await settle();

		expect(selectedInSidebar()).toBe("T1");
		await mouseDown(pane("LP"));
		await vi.waitFor(() => expect(selectedInSidebar()).toBe("A1"));
		await runPaletteRow("Claim Write Lock");
		expect(hub.frames("WRITE_CLAIM").map((frame) => frame.channelId)).toEqual(["A1"]);
	});

	it("uses the first-leaf fallback when the remembered split pane is empty", async () => {
		const hub = await startingInSplit(
			split("vertical", term("T1", "P1"), split("horizontal", term("PENDING", "LP"), vacant("V1"))),
			"V1",
		);

		accept(hub, hub.frames("SPAWN")[0], "A1");
		await settle();
		expect(tabs().map((tab) => tab.selected)).toEqual([false, true]);
		expect(selectedInSidebar()).toBe("T2");

		await showTab(0);
		expect(selectedInSidebar()).toBe("T1");
	});

	it("brings the palette's host into view with it where the bar shows one host's tabs", async () => {
		await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1")],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});

		await runPaletteRow("bravo");

		await vi.waitFor(() => expect(hostInView()).toBe("bravo"));
	});

	/** Click a host on the rail. */
	async function railTo(label: string): Promise<void> {
		document.querySelector<HTMLElement>(`.host-rail [aria-label="${label}"]`)?.click();
		await vi.waitFor(() => expect(hostInView()).toBe(label));
		await settle();
	}

	/**
	 * The bar showing one host's tabs, bravo in view over `tabsOnBravo`, and alpha holding a
	 * welcome terminal W1 whose tab opened with the window.
	 */
	async function bravoInView(
		tabsOnBravo: LayoutSetup["tabs"] = [{ id: "TAB1", root: term("B1", "P1") }],
		extraChannels: ChannelRow[] = [],
	): Promise<FakeHub> {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [{ ...live("W1"), welcome: true }, ...extraChannels, live("B1", HOST_B)],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: tabsOnBravo },
		});
		await vi.waitFor(() => expect(tabs().map((tab) => tab.label)).toContain("W1"));
		await railTo("bravo");
		hub.answersSpawns = false;
		return hub;
	}

	// The host coming into view opened its welcome terminal's tab in front, over the tab that
	// brought it there (#1239).
	it("leaves the palette's new tab in front when its host comes into view", async () => {
		await bravoInView();

		await runPaletteRow("alpha");

		await vi.waitFor(() => expect(hostInView()).toBe("alpha"));
		await settle();
		expect(tabs()).toEqual([
			{ label: "W1", selected: false },
			{ label: "Terminal", selected: true },
		]);
	});

	it("leaves the tab an empty pane's picker filled in front when its host comes into view", async () => {
		await bravoInView([
			{ id: "TAB1", root: term("B1", "P1") },
			{ id: "TAB2", root: vacant("V1") },
		]);
		document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[1]?.click();
		await settle();

		await pickHost("alpha");

		await vi.waitFor(() => expect(hostInView()).toBe("alpha"));
		await settle();
		expect(tabs()).toEqual([
			{ label: "Terminal", selected: true },
			{ label: "W1", selected: false },
		]);
	});

	it("opens the welcome terminal's tab behind the palette's new tab when it had none", async () => {
		await bravoInView();
		await railTo("alpha");
		await click("Close W1");
		expect(tabs()).toEqual([]);
		await railTo("bravo");

		await runPaletteRow("alpha");

		await vi.waitFor(() => expect(tabs()).toHaveLength(2));
		await settle();
		expect(tabs()).toEqual([
			{ label: "Terminal", selected: true },
			{ label: "W1", selected: false },
		]);
	});

	// Closed before its host's list arrives, the new tab leaves the tab of another host in front,
	// which the bar does not show: the welcome tab is the one to show, not that one again.
	it("shows the welcome terminal's tab when the palette's new tab was closed before the list", async () => {
		const hub = await bravoInView();
		await railTo("alpha");
		await click("Close W1");
		await railTo("bravo");
		const arrive = holdNextList(hub, HOST_A);
		await runPaletteRow("alpha");
		expect(tabs()).toEqual([{ label: "Terminal", selected: true }]);

		await click("Close Terminal");
		await arrive();

		expect(tabs()).toEqual([{ label: "W1", selected: true }]);
	});

	it("shows the welcome tab when the initiating tab closed with another target-host tab still open", async () => {
		const hub = await bravoInView(
			[
				{ id: "TAB1", root: term("B1", "P1") },
				{ id: "TAB2", root: term("W1", "P2") },
				{ id: "TAB3", root: term("A1", "P3") },
			],
			[live("A1")],
		);
		const arrive = holdNextList(hub, HOST_A);
		await runPaletteRow("alpha");
		expect(tabs().at(-1)).toEqual({ label: "Terminal", selected: true });

		await click("Close Terminal");
		expect(tabs().at(-1)).toEqual({ label: "A1", selected: true });
		await arrive();

		expect(tabs()).toEqual([
			{ label: "W1", selected: true },
			{ label: "A1", selected: false },
		]);
	});

	it("keeps the initiating tab in front when SPAWN_OK arrives before its host list", async () => {
		const hub = await bravoInView();
		const arrive = holdNextList(hub, HOST_A);
		await runPaletteRow("alpha");
		const spawn = hub.frames("SPAWN")[0];
		expect(spawn).toBeDefined();

		hub.channels = [...hub.channels, live("A2")];
		hub.hear({ type: "SPAWN_OK", channelId: "A2", hostId: HOST_A, requestId: spawn?.requestId });
		await settle();
		await arrive();

		expect(tabs()).toEqual([
			{ label: "W1", selected: false },
			{ label: "A2", selected: true },
		]);
	});

	it("brings the welcome terminal's tab to the front when the rail brings its host into view", async () => {
		await bravoInView();
		await runPaletteRow("alpha");
		await vi.waitFor(() => expect(hostInView()).toBe("alpha"));
		await railTo("bravo");

		await railTo("alpha");

		expect(tabs()).toEqual([
			{ label: "W1", selected: true },
			{ label: "Terminal", selected: false },
		]);
	});

	/**
	 * Hold the next list of terminals the window asks for, which is `hostId`'s; what it returns
	 * delivers the list, as the hub answers it then.
	 */
	function holdNextList(hub: FakeHub, hostId: string): () => Promise<void> {
		let arrive: (list: Response) => void = () => {};
		hub.answers.set("GET /api/channels", () => {
			hub.answers.delete("GET /api/channels");
			return new Promise<Response>((resolve) => {
				arrive = resolve;
			});
		});
		return async () => {
			arrive(await hub.fetch(`/api/channels?host_id=${hostId}`));
			await settle();
		};
	}

	/** Alpha in view over its welcome tab and a tab still starting, the second in front. */
	async function startingInFrontOnAlpha(): Promise<FakeHub> {
		const hub = await bravoInView();
		await railTo("alpha");
		await runPaletteRow("alpha");
		expect(tabs()[1]).toEqual({ label: "Terminal", selected: true });
		return hub;
	}

	/** Come to the second tab, as a click on it does. */
	async function showSecondTab(): Promise<void> {
		document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[1]?.click();
		await settle();
		expect(tabs()[1]).toEqual({ label: "Terminal", selected: true });
	}

	// A host's list that arrives after another selection is not published, and what followed it
	// acted on the list in view all the same: it opened that host's welcome tab in front (#1239).
	it("leaves the tab in front alone when the list of a host no longer in view arrives", async () => {
		const hub = await startingInFrontOnAlpha();
		const arrive = holdNextList(hub, HOST_B);
		document.querySelector<HTMLElement>('.host-rail [aria-label="bravo"]')?.click();
		await settle();
		await railTo("alpha");
		await showSecondTab();

		await arrive();

		expect(tabs()).toEqual([
			{ label: "W1", selected: false },
			{ label: "Terminal", selected: true },
		]);
	});

	it("leaves the tab in front alone when an earlier list of the host in view arrives", async () => {
		const hub = await startingInFrontOnAlpha();
		await railTo("bravo");
		const arrive = holdNextList(hub, HOST_A);
		document.querySelector<HTMLElement>('.host-rail [aria-label="alpha"]')?.click();
		await settle();
		await railTo("bravo");
		await railTo("alpha");
		await showSecondTab();

		await arrive();

		expect(tabs()).toEqual([
			{ label: "W1", selected: false },
			{ label: "Terminal", selected: true },
		]);
	});
});

/** One tab with one live terminal, T1 in pane P1. */
function oneTerminal(setup: { ui?: Record<string, unknown> } = {}) {
	return mountWindow({
		channels: [live("T1")],
		layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		...setup,
	});
}

/**
 * Three tabs: the first split side by side, P1 on the left and, on the right, P2 above P3; then
 * P4 and P5, one a tab. P1 is the first tab's active pane.
 */
function threeTabs(setup: { ui?: Record<string, unknown> } = {}) {
	return mountWindow({
		channels: [live("T1"), live("T2"), live("T3"), live("T4"), live("T5")],
		layout: {
			tabs: [
				{
					id: "TAB1",
					root: split(
						"vertical",
						term("T1", "P1"),
						split("horizontal", term("T2", "P2"), term("T3", "P3")),
					),
					activePane: "P1",
				},
				{ id: "TAB2", root: term("T4", "P4") },
				{ id: "TAB3", root: term("T5", "P5") },
			],
		},
		...setup,
	});
}

/** Ten tabs of one terminal each, T1 to T10 in P1 to P10, the one at `active` shown. */
function tenTabs(active: number) {
	const ids = Array.from({ length: 10 }, (_, i) => i + 1);
	return mountWindow({
		channels: ids.map((n) => live(`T${n}`)),
		layout: { tabs: ids.map((n) => ({ id: `TAB${n}`, root: term(`T${n}`, `P${n}`) })), active },
	});
}

/** The window's zone the keyboard is in: rail, sidebar, tabs, pane or files. */
function zoneWithKeyboard(): string | null {
	return (
		document.activeElement?.closest("[data-focus-zone]")?.getAttribute("data-focus-zone") ?? null
	);
}

/** The label of the tab shown. */
function tabShown(): string | undefined {
	return tabs().find((tab) => tab.selected)?.label;
}

/** The empty pane in the tab shown, if any. */
function emptyPaneShown(): Element | null {
	return document.querySelector(".pane-tab-container:not([style*='none']) .vacant-pane");
}

/** Give the empty pane of the tab shown the keyboard, as a click in its search field would. */
function focusEmptyPane(): HTMLElement {
	const field = emptyPaneShown()?.querySelector<HTMLElement>(".picker-input");
	if (field === null || field === undefined) throw new Error("no empty pane shown");
	field.focus();
	expect(document.activeElement).toBe(field);
	return field;
}

// Ctrl+K opened the palette and still reached the shell as ^K (#624), and the shortcuts listed for
// tabs and panes did nothing (#631). What the chords are, and that a terminal keeps them from its
// PTY, is tested in utils/app-shortcuts.spec.ts and utils/terminal-keys.spec.ts.
describe("the window's shortcuts", () => {
	// The window listens in the capture phase, before an element's own handler can stop the key:
	// here the terminal search's field, which stops every key it gets.
	it("runs a shortcut typed in a field that stops its keys, and takes the key", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("F", { ctrl: true, shift: true });
		const search = pane("P1")?.querySelector(".search-overlay__input");
		expect(document.activeElement).toBe(search);

		const event = await press("P", { ctrl: true, shift: true });

		expect(event.defaultPrevented).toBe(true);
		expect(dialogs()).toContain("Command Palette");
	});

	// Where the key was typed decides whether F6 is a chord: in a terminal it is the program's,
	// and only Ctrl+F6 moves between the zones (utils/app-shortcuts.spec.ts, #637).
	it("leaves F6 to the program in a terminal", async () => {
		const { hub } = await oneTerminal();
		const input = focusPane("P1");

		const event = await press("F6");

		expect(event.defaultPrevented).toBe(false);
		expect(document.activeElement).toBe(input);
		expect(typed(hub, "T1")).toEqual(["\u001b[17~"]);
	});

	it("moves to the next zone on F6 outside a terminal", async () => {
		await oneTerminal();
		document.querySelector<HTMLElement>('.tab-bar [role="tab"]')?.focus();

		const event = await press("F6");

		expect(event.defaultPrevented).toBe(true);
		expect(paneWithKeyboard()).toBe("P1");
	});

	// F6 behind Settings would leave the keyboard behind the dialog (#637).
	it("takes a chord that moves the keyboard, but does not run it, while a modal dialog has it", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
		});
		focusPane("P1");
		await press("P", { ctrl: true, shift: true });
		const input = document.querySelector(".palette-input");
		expect(document.activeElement).toBe(input);

		const event = await press("Tab", { ctrl: true });

		expect(event.defaultPrevented).toBe(true);
		expect(tabShown()).toBe("T1");
		expect(document.activeElement).toBe(input);
	});

	// Run behind a dialog, these act on what it covers: a pane closes, a tab or Settings opens
	// (#1220).
	it.each([
		["pane.close", "W", { ctrl: true, shift: true }],
		["pane.splitRight", "+", { alt: true, shift: true, code: "Equal" }],
		["tab.new", "T", { ctrl: true, shift: true }],
		["settings.open", ",", { ctrl: true }],
	] as const)(
		"takes the chord of %s, but does not run it, while a modal dialog has the keyboard",
		async (_id, key, mods) => {
			await mountWindow({
				channels: [live("T1"), live("T2")],
				layout: {
					tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
				},
			});
			focusPane("P1");
			await press("P", { ctrl: true, shift: true });
			const input = document.querySelector(".palette-input");
			expect(document.activeElement).toBe(input);

			const event = await press(key, mods);

			expect(event.defaultPrevented).toBe(true);
			expect(panesShown()).toEqual(["P1", "P2"]);
			expect(tabs()).toHaveLength(1);
			expect(dialogs()).toEqual(["Command Palette"]);
			expect(document.activeElement).toBe(input);
		},
	);

	it("keeps Ctrl+Shift+W behind the palette after Shift+Tab reaches its last control", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		focusPane("P1");
		await press("P", { ctrl: true, shift: true });
		expect(document.activeElement).toBe(document.querySelector(".palette-input"));

		const tab = await press("Tab", { shift: true });
		// happy-dom does not perform a browser's default focus move. Model the
		// escape this test guards against only when the palette did not prevent it.
		if (!tab.defaultPrevented) focusPane("P2");
		await press("W", { ctrl: true, shift: true });

		expect(tab.defaultPrevented).toBe(true);
		expect(document.activeElement?.closest(".palette-card")).not.toBeNull();
		expect(panesShown()).toEqual(["P1", "P2"]);
		expect(dialogs()).toEqual(["Command Palette"]);
	});

	it("keeps the Settings panel's F6 navigation while guarding the underlying window", async () => {
		await oneTerminal();
		focusPane("P1");
		await press(",", { ctrl: true });
		const category = document.activeElement;
		expect(category?.matches(".settings-panel [data-category-id]")).toBe(true);

		await press("F6");
		expect(document.activeElement?.closest(".settings-content")).not.toBeNull();
		expect(document.activeElement).not.toBe(category);
	});

	it("keeps Ctrl+Shift+W behind Edit Host", async () => {
		await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${BRAVO.id}"]`));
		await click("Edit Host");
		const modal = document.querySelector(".host-modal");
		(document.activeElement as HTMLElement | null)?.blur();
		expect(document.activeElement).toBe(document.body);

		const event = await press("W", { ctrl: true, shift: true });

		expect(document.activeElement).toBe(document.body);

		expect(event.defaultPrevented).toBe(true);
		expect(modal?.getAttribute("aria-modal")).toBe("true");
		expect(panesShown()).toEqual(["P1", "P2"]);
		expect(dialogs()).toContain("Edit Host");
	});

	it("returns the keyboard to Add host after Escape", async () => {
		await oneTerminal();
		const add = document.querySelector<HTMLButtonElement>('button[title="Add host"]');
		if (!add) throw new Error("no Add host button");
		add.focus();
		add.click();
		await settle();
		expect(document.activeElement?.closest(".host-modal")).not.toBeNull();
		await press("Escape");
		expect(document.querySelector(".host-modal")).toBeNull();
		expect(document.activeElement).toBe(add);
	});

	it("keeps the terminal open while Delete Host asks for confirmation", async () => {
		await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		focusPane("P1");
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${BRAVO.id}"]`));
		await click("Delete");
		const dialog = document.querySelector(".delete-host-modal");
		if (!dialog) throw new Error("no Delete Host confirmation");
		dialog.querySelector<HTMLButtonElement>(".btn-secondary")?.focus();
		await press("W", { ctrl: true, shift: true });
		expect(panesShown()).toEqual(["P1", "P2"]);
		expect(document.querySelector(".delete-host-modal")).toBe(dialog);
	});

	it("keeps the visible dialog and the SSH password field in the same layer", async () => {
		const { hub } = await oneTerminal();
		focusPane("P1");
		await press("/", { ctrl: true });
		const help = document.querySelector(".shortcuts-dialog")?.parentElement;
		if (!help) throw new Error("no Shortcut Help");
		hub.hear({
			type: "AUTH_PROMPT",
			hostId: HOST_A,
			promptType: "password",
			message: "Password for this SSH host",
			promptId: "ssh-password",
			deliveryEpoch: 0,
		});
		await settle();
		const password = document.querySelector(".apd-card")?.parentElement;
		if (!password) throw new Error("no SSH password prompt");
		expect(Number(getComputedStyle(password).zIndex)).toBeGreaterThan(
			Number(getComputedStyle(help).zIndex),
		);
		expect(password.contains(document.activeElement)).toBe(true);
		await press("Escape");
		expect(hub.frames("AUTH_PROMPT_RESPONSE")).toHaveLength(1);
		expect(help.contains(document.activeElement)).toBe(true);

		await press("Escape", { repeat: true });
		expect(help.isConnected).toBe(true);
		help.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
		await press("Escape");
		expect(help.isConnected).toBe(false);
	});

	it("returns the keyboard to Add Host when its SSH test is still waiting", async () => {
		const { hub } = await oneTerminal();
		const add = document.querySelector<HTMLButtonElement>('button[title="Add host"]');
		if (!add) throw new Error("no Add host button");
		add.focus();
		add.click();
		await settle();
		const host = document.querySelector(".host-modal");
		const hostname = host?.querySelector<HTMLInputElement>('input[placeholder="192.168.1.100"]');
		const auth = host
			?.querySelector<HTMLOptionElement>('option[value="password"]')
			?.closest("select");
		if (!host || !hostname || !auth) throw new Error("no SSH connection form");
		hostname.value = "test.example";
		hostname.dispatchEvent(new Event("input", { bubbles: true }));
		auth.value = "password";
		auth.dispatchEvent(new Event("change", { bubbles: true }));
		await settle();
		const test = button("Test Connection", host);
		test?.focus();
		await click("Test Connection", host);
		await vi.waitFor(() => expect(hub.frames("TEST_CONNECT")).toHaveLength(1));
		const request = hub.frames("TEST_CONNECT")[0];
		if (!request) throw new Error("no SSH test request");
		expect(request).toMatchObject({ hostname: "test.example", sshAuth: "password" });
		expect(test?.matches(":disabled")).toBe(true);

		hub.hear({
			type: "AUTH_PROMPT",
			hostId: request.hostId,
			promptType: "password",
			message: "Password for test.example",
			promptId: "test-connection-password",
			deliveryEpoch: 0,
		});
		await settle();
		expect(document.activeElement?.classList.contains("apd-input")).toBe(true);
		await press("Escape");
		expect(hub.frames("AUTH_PROMPT_RESPONSE")).toEqual([
			{
				type: "AUTH_PROMPT_RESPONSE",
				hostId: request.hostId,
				promptId: "test-connection-password",
				deliveryEpoch: 0,
				secret: null,
				rememberSession: false,
			},
		]);
		expect(test?.matches(":disabled")).toBe(true);
		expect(host.contains(document.activeElement)).toBe(true);
		expect(document.activeElement).toBe(host.querySelector(".dialog-frame__close"));
		await press("Escape");
		expect(host.isConnected).toBe(false);
		expect(document.activeElement).toBe(add);
	});

	it.each([
		["Escape", "\u001b"],
		["Enter", "\r"],
	] as const)(
		"returns to the active pane and guards a held %s after the last SSH prompt",
		async (key, input) => {
			const { hub } = await mountWindow({
				channels: [live("T1"), live("T2")],
				layout: {
					tabs: [
						{
							id: "TAB1",
							root: split("vertical", term("T1", "P1"), term("T2", "P2")),
							activePane: "P2",
						},
					],
				},
			});
			const terminal = focusPane("P2");
			await press("/", { ctrl: true });
			expect(dialogs()).toContain("Keyboard shortcuts");
			hub.hear({
				type: "AUTH_PROMPT",
				hostId: HOST_A,
				promptType: "password",
				message: "Password for this SSH host",
				promptId: "password-over-help",
				deliveryEpoch: 0,
			});
			await settle();
			const password = document.activeElement;
			expect(password?.classList.contains("apd-input")).toBe(true);
			await press("/", { ctrl: true });
			expect(dialogs()).not.toContain("Keyboard shortcuts");
			expect(document.activeElement).toBe(password);
			await press(key);
			expect(hub.frames("AUTH_PROMPT_RESPONSE")).toHaveLength(1);
			expect(document.activeElement).toBe(terminal);
			expect(dialogs()).toEqual([]);

			await press(key, { repeat: true });
			expect(typed(hub, "T1")).toEqual([]);
			expect(typed(hub, "T2")).toEqual([]);
			terminal.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
			await press(key);
			expect(typed(hub, "T2")).toEqual([input]);
		},
	);

	it("gives the teleported SSH key picker the keyboard, then returns it to Browse", async () => {
		const { hub } = await mountWindow({ hosts: [ALPHA, BRAVO] });
		hub.answers.set("GET /api/ssh-keys", () => json({ path: "/home/me/.ssh", entries: [] }));
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${BRAVO.id}"]`));
		await click("Edit Host");
		const browse = document.querySelector<HTMLButtonElement>(".browse-btn");
		expect(browse).not.toBeNull();
		if (!browse) return;
		browse.focus();

		browse.click();
		await settle();

		expect(document.querySelector(".ssh-picker-dialog")).not.toBeNull();
		expect(document.activeElement?.closest(".ssh-picker-dialog")).not.toBeNull();
		await press("Escape");
		await settle();
		expect(document.querySelector(".ssh-picker-dialog")).toBeNull();
		expect(dialogs()).toContain("Edit Host");
		expect(document.activeElement).toBe(browse);

		await press("Escape");
		expect(dialogs()).not.toContain("Edit Host");
	});

	it("returns to the pane when help closes below an SSH trust question", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("/", { ctrl: true });
		const hostVerify = useHostVerifyStore();
		hostVerify.handleHostVerify(
			"host-1",
			"build.example",
			"SHA256:new",
			"SHA256",
			"",
			"prompt-1",
			true,
		);
		await settle(4);
		expect(document.activeElement?.closest(".hkw-card")).not.toBeNull();

		await press("/", { ctrl: true });
		await settle(4);
		expect(dialogs()).not.toContain("Keyboard shortcuts");
		expect(document.activeElement?.closest(".hkw-card")).not.toBeNull();

		await press("Escape");
		await settle(4);
		expect(hostVerify.currentPrompt).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("starts a profile on Ctrl+Shift+1 outside a terminal, but not while a modal dialog has the keyboard", async () => {
		await oneTerminal();
		const start = vi.spyOn(useProfilesStore(), "spawnNthHostProfile").mockResolvedValue();
		document.querySelector<HTMLElement>('.tab-bar [role="tab"]')?.focus();

		await press("1", { ctrl: true, shift: true });
		expect(start).toHaveBeenCalledTimes(1);

		await press("P", { ctrl: true, shift: true });
		expect(document.activeElement).toBe(document.querySelector(".palette-input"));
		await press("1", { ctrl: true, shift: true });

		expect(start).toHaveBeenCalledTimes(1);
	});

	// A dialog's own chord closes it from inside: the palette's, Settings' and the overlay's.
	it("closes a modal dialog on its own chord from inside it", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("/", { ctrl: true });
		expect(dialogs()).toContain("Keyboard shortcuts");
		expect(document.activeElement?.closest('[aria-modal="true"]')).not.toBeNull();

		await press("/", { ctrl: true });
		expect(dialogs()).not.toContain("Keyboard shortcuts");

		await press("P", { ctrl: true, shift: true });
		expect(document.activeElement).toBe(document.querySelector(".palette-input"));
		await press("P", { ctrl: true, shift: true });
		expect(dialogs()).toEqual([]);

		await press(",", { ctrl: true });
		expect(document.activeElement?.closest(".settings-panel")).not.toBeNull();
		await press(",", { ctrl: true });
		await vi.waitFor(() => expect(dialogs()).toEqual([]));
	});

	// The shortcuts overlay opens over a dialog and runs nothing behind it (#639); the palette
	// could run anything there, so it waits.
	it("opens the shortcuts overlay from inside Settings, not the palette", async () => {
		await oneTerminal();
		focusPane("P1");
		await press(",", { ctrl: true });
		expect(document.activeElement?.closest(".settings-panel")).not.toBeNull();

		await press("P", { ctrl: true, shift: true });
		expect(dialogs()).toEqual(["Settings"]);

		await press("/", { ctrl: true });
		expect([...dialogs()].sort()).toEqual(["Keyboard shortcuts", "Settings"]);
	});

	it("leaves Ctrl+K to the shell", async () => {
		const { hub } = await oneTerminal();
		focusPane("P1");

		const event = await press("k", { ctrl: true });

		expect(event.defaultPrevented).toBe(false);
		expect(dialogs()).toEqual([]);
		expect(typed(hub, "T1")).toEqual(["\u000b"]);
	});

	it("keeps a resized pane and its input stable until the arrow is freshly pressed", async () => {
		const { hub } = await threeTabs();
		focusPane("P1");
		const right = { code: "ArrowRight" };
		await press("ArrowRight", { ...right, alt: true, shift: true });
		expect(shareOf("P1")).toBeCloseTo(55);
		await press("ArrowRight", { ...right, alt: true, shift: true, repeat: true });
		expect(shareOf("P1")).toBeCloseTo(60);
		await press("Shift", { alt: true, code: "ShiftLeft", phase: "keyup" });
		await press("ArrowRight", { ...right, alt: true, repeat: true });
		expect(paneWithKeyboard()).toBe("P1");
		await press("Shift", { alt: true, shift: true, code: "ShiftLeft" });
		await press("ArrowRight", { ...right, alt: true, shift: true, repeat: true });
		expect(shareOf("P1")).toBeCloseTo(60);
		await press("Shift", { alt: true, code: "ShiftLeft", phase: "keyup" });
		await press("Alt", { code: "AltLeft", phase: "keyup" });
		await press("ArrowRight", { ...right, repeat: true });
		expect(shareOf("P1")).toBeCloseTo(60);
		expect(typed(hub, "T1")).toEqual([]);
		expect((await press("ArrowRight", { ...right, phase: "keyup" })).defaultPrevented).toBe(true);
		await press("ArrowRight", right);
		expect(typed(hub, "T1")).toEqual(["\u001b[C"]);
	});

	it("keeps a remapped editing key available inside the foreground dialog", async () => {
		await oneTerminal({
			ui: { keybindings: { overrides: { "palette.open": "ctrl+left" }, diagnostic: null } },
		});
		await press(",", { ctrl: true });
		await press("/", { ctrl: true });
		const input = document.querySelector<HTMLElement>(".shortcuts-search-input");
		expect(input).not.toBeNull();
		input?.focus();
		expect((await press("ArrowLeft", { ctrl: true, code: "ArrowLeft" })).defaultPrevented).toBe(
			false,
		);
		expect(document.activeElement).toBe(input);
		expect(dialogs()).not.toContain("Command Palette");
	});

	it.each(["pane.close", "pane.focusLeft", "pane.resizeLeft"] as const)(
		"opens the palette when the overlapping %s shortcut has no target",
		async (overlap) => {
			const { hub } = await oneTerminal({
				ui: { keybindings: { overrides: {}, diagnostic: null } },
			});
			if (overlap === "pane.close") {
				await runPaletteRow("Close Tab");
				expect(tabs()).toHaveLength(0);
				const back = await press("ArrowLeft", { alt: true, code: "ArrowLeft" });
				expect(back.defaultPrevented).toBe(false);
			} else {
				expect(panesShown()).toEqual(["P1"]);
			}
			hub.ui.keybindings = {
				overrides: { "palette.open": "alt+/", [overlap]: "alt+shift+7" },
				diagnostic: null,
			};
			hub.hear({ type: "CONFIG_CHANGED", scope: "ui", uiSection: "keybindings" });
			await settle();
			await press("/", { alt: true, shift: true, code: "Digit7" });
			expect(dialogs()).toContain("Command Palette");
		},
	);

	it.each([
		{
			binding: "alt+/",
			key: "/",
			code: "Digit7",
			mods: { alt: true, shift: true },
			transition: "Shift",
		},
		{
			binding: "ctrl+right",
			key: "ArrowRight",
			code: "ArrowRight",
			mods: { ctrl: true },
			transition: "AltGraph",
		},
	])(
		"requires a fresh resize press after $transition even when modifiers return before a repeat",
		async ({ binding, key, code, mods, transition }) => {
			const { hub } = await threeTabs({
				ui: { keybindings: { overrides: { "pane.resizeRight": binding }, diagnostic: null } },
			});
			focusPane("P1");
			await press(key, { ...mods, code });
			await press(key, { ...mods, code, repeat: true });
			expect(shareOf("P1")).toBeCloseTo(60);
			if (transition === "Shift") {
				await press("Shift", { alt: true, code: "ShiftLeft", phase: "keyup" });
				await press("Shift", { ...mods, code: "ShiftLeft" });
			} else {
				await press("AltGraph", { ctrl: true, alt: true, altGraph: true, code: "AltRight" });
				await press("AltGraph", { ctrl: true, code: "AltRight", phase: "keyup" });
			}
			expect((await press(key, { ...mods, code, repeat: true })).defaultPrevented).toBe(true);
			expect(shareOf("P1")).toBeCloseTo(60);
			expect(typed(hub, "T1")).toEqual([]);
			await press(key, { code, phase: "keyup" });
			await press(key, { ...mods, code });
			expect(shareOf("P1")).toBeCloseTo(65);
		},
	);

	it("loads a saved chord and gives the former chord back to the current terminal", async () => {
		const { hub } = await threeTabs({
			ui: { keybindings: { overrides: { "pane.focusLeft": "ctrl+alt+left" }, diagnostic: null } },
		});
		focusPane("P2");
		const before = hub.frames("ATTACH").length;
		await press("ArrowLeft", { alt: true, code: "ArrowLeft" });
		expect(paneWithKeyboard()).toBe("P2");
		expect(typed(hub, "T2")).toEqual(["\u001b[1;3D"]);
		await press("ArrowLeft", { code: "ArrowLeft", phase: "keyup" });
		await press("ArrowLeft", { ctrl: true, alt: true, code: "ArrowLeft" });
		expect(paneWithKeyboard()).toBe("P1");
		expect(typed(hub, "T2")).toEqual(["\u001b[1;3D"]);
		expect(hub.frames("ATTACH")).toHaveLength(before);
	});

	it("keeps the later live chord when an earlier save receipt arrives after reconnect", async () => {
		const { hub } = await oneTerminal({ ui: { keybindings: { overrides: {}, diagnostic: null } } });
		const receipt = held();
		onTestFinished(() => receipt.release());
		hub.answers.set("PUT /api/config/keybindings", async () => {
			await receipt.promise;
			return json({ ok: true });
		});
		const publish = (binding: string) => {
			hub.ui.keybindings = { overrides: { "palette.open": binding }, diagnostic: null };
			hub.hear({ type: "CONFIG_CHANGED", scope: "ui", uiSection: "keybindings" });
		};
		focusPane("P1");
		await press(",", { ctrl: true });
		await click("Keybindings");
		const label = (name: string) => button(`${name} shortcut: Command Palette`);
		const caps = () =>
			[...(label("Change")?.closest(".keybinding-row")?.querySelectorAll("kbd") ?? [])].map(
				(cap) => cap.textContent,
			);
		label("Change")?.focus();
		label("Change")?.click();
		await settle();
		await press("Y", { ctrl: true, shift: true, code: "KeyY" });
		expect(caps()).toEqual(["Ctrl", "Shift", "P"]);
		expect(
			hub.rest.some((call) => call.method === "PUT" && call.path === "/api/config/keybindings"),
		).toBe(false);
		await click("Save", document.querySelector(".keybinding-recorder") ?? document);
		expect(hub.rest.find((call) => call.path === "/api/config/keybindings")?.body).toEqual({
			id: "palette.open",
			value: "ctrl+shift+y",
		});
		expect(caps()).toEqual(["Ctrl", "Shift", "P"]);
		publish("ctrl+shift+y");
		await vi.waitFor(() => expect(caps()).toEqual(["Ctrl", "Shift", "Y"]));
		expect(document.querySelector(".keybinding-recorder")?.textContent).toContain(
			"Saving shortcut",
		);
		publish("ctrl+shift+j");
		await vi.waitFor(() => expect(caps()).toEqual(["Ctrl", "Shift", "J"]));
		hub.drop();
		await hub.reconnect();
		await vi.waitFor(() => expect(caps()).toEqual(["Ctrl", "Shift", "J"]));
		receipt.release();
		await vi.waitFor(() => expect(document.querySelector(".keybinding-recorder")).toBeNull());
		expect(caps()).toEqual(["Ctrl", "Shift", "J"]);
		await press(",", { ctrl: true });
		focusPane("P1");
		await press("J", { ctrl: true, shift: true, code: "KeyJ" });
		expect(dialogs()).toContain("Command Palette");
	});

	it("records QWERTZ slash and dead Equal and keeps a preview when a keypad arrow is pressed", async () => {
		const { hub } = await oneTerminal({ ui: { keybindings: { overrides: {}, diagnostic: null } } });
		const values: unknown[] = [];
		hub.answers.set("PUT /api/config/keybindings", () => {
			values.push(hub.rest.at(-1)?.body);
			return json({ ok: true });
		});
		const recorder = () => document.querySelector<HTMLElement>(".keybinding-recorder");
		const expectPreview = (caps: string[]) =>
			expect(
				[...(recorder()?.querySelectorAll(".keybinding-preview kbd") ?? [])].map(
					(cap) => cap.textContent,
				),
			).toEqual(caps);
		await press(",", { ctrl: true });
		await click("Keybindings");
		await click("Change shortcut: Command Palette");
		await press("/", { alt: true, shift: true, code: "Digit7" });
		expectPreview(["Alt", "/"]);
		await press("ArrowLeft", { ctrl: true, alt: true, code: "Numpad4" });
		expectPreview(["Alt", "/"]);
		await press("1", { alt: true, code: "Numpad1" });
		expectPreview(["Alt", "/"]);
		expect((await press("Escape", { composing: true })).defaultPrevented).toBe(false);
		expectPreview(["Alt", "/"]);
		const saveButton = button("Save", recorder() ?? document);
		expect(saveButton).not.toBeNull();
		saveButton?.focus();
		expect((await press("Enter", { shift: true, code: "Enter" })).defaultPrevented).toBe(true);
		expect((await press(" ", { shift: true, code: "Space" })).defaultPrevented).toBe(true);
		expect(values).toEqual([]);
		expectPreview(["Alt", "/"]);
		await click("Save", recorder() ?? document);
		await click("Change shortcut: Split Right");
		await press("Dead", { alt: true, shift: true, code: "Equal" });
		expectPreview(["Alt", "Shift", "="]);
		await click("Save", recorder() ?? document);
		expect(values).toEqual([
			{ id: "palette.open", value: "alt+/" },
			{ id: "pane.splitRight", value: "alt+shift+=" },
		]);
	});

	it("restores Change focus and reconciles a lost save after socket reconnect", async () => {
		const { hub } = await oneTerminal({ ui: { keybindings: { overrides: {}, diagnostic: null } } });
		const receipt = held();
		const reconciled = held();
		onTestFinished(() => {
			receipt.release();
			reconciled.release();
		});
		hub.answers.set("PUT /api/config/keybindings", async () => {
			await receipt.promise;
			throw new Error("Shortcut receipt was lost");
		});
		await press(",", { ctrl: true });
		await click("Keybindings");
		const change = button("Change shortcut: Command Palette");
		expect(change).not.toBeNull();
		change?.focus();
		change?.click();
		await settle();
		await press("J", { alt: true, code: "KeyJ" });
		await click("Save", document.querySelector(".keybinding-recorder") ?? document);
		expect(hub.calls("PUT", "/api/config/keybindings")).toHaveLength(1);
		expect(change?.getAttribute("aria-disabled")).toBe("true");
		await press("Escape", { code: "Escape" });
		expect(document.activeElement).toBe(change);
		hub.drop();
		await hub.reconnect();
		await settle();
		let reread = false;
		hub.answers.set("GET /api/config/ui?keybindings=1", async () => {
			reread = true;
			await reconciled.promise;
			return json({
				onChannelDead: "readonly",
				keybindings: { overrides: { "palette.open": "alt+j" }, diagnostic: null },
			});
		});
		receipt.release();
		await vi.waitFor(() => expect(reread).toBe(true));
		expect(change?.getAttribute("aria-disabled")).toBe("true");
		expect(document.querySelector(".keybinding-recorder")).toBeNull();
		reconciled.release();
		await vi.waitFor(() => expect(change?.getAttribute("aria-disabled")).toBeNull());
		expect(change?.closest(".keybinding-row")?.textContent).toContain("unknown");
		expect(hub.calls("PUT", "/api/config/keybindings")).toHaveLength(1);
	});

	// What a terminal's key handler lets through, xterm sends its program; the chords of the table
	// it keeps (utils/terminal-keys.ts), whatever the window did with them. Each chord here is one
	// xterm turns into input. Left out, those it sends nothing for even let through (xtermInput):
	// Ctrl+Shift+P, T, W and E (palette.open, tab.new, pane.close, files.toggle), Ctrl+/
	// (help.shortcuts) and Ctrl+, (settings.open). Their actions are run on their chords above.
	it.each([
		["tab.next", "Tab", { ctrl: true }],
		["tab.previous", "Tab", { ctrl: true, shift: true }],
		["tab.goTo1", "1", { ctrl: true, alt: true, code: "Digit1" }],
		["tab.goTo2", "2", { ctrl: true, alt: true, code: "Digit2" }],
		["tab.goTo3", "3", { ctrl: true, alt: true, code: "Digit3" }],
		["tab.goTo4", "4", { ctrl: true, alt: true, code: "Digit4" }],
		["tab.goTo5", "5", { ctrl: true, alt: true, code: "Digit5" }],
		["tab.goTo6", "6", { ctrl: true, alt: true, code: "Digit6" }],
		["tab.goTo7", "7", { ctrl: true, alt: true, code: "Digit7" }],
		["tab.goTo8", "8", { ctrl: true, alt: true, code: "Digit8" }],
		["tab.goTo9", "9", { ctrl: true, alt: true, code: "Digit9" }],
		["pane.splitRight", "+", { alt: true, shift: true, code: "Equal" }],
		["pane.splitDown", "_", { alt: true, shift: true, code: "Minus" }],
		["pane.focusLeft", "ArrowLeft", { alt: true, code: "ArrowLeft" }],
		["pane.focusRight", "ArrowRight", { alt: true, code: "ArrowRight" }],
		["pane.focusUp", "ArrowUp", { alt: true, code: "ArrowUp" }],
		["pane.focusDown", "ArrowDown", { alt: true, code: "ArrowDown" }],
		["pane.resizeLeft", "ArrowLeft", { alt: true, shift: true, code: "ArrowLeft" }],
		["pane.resizeRight", "ArrowRight", { alt: true, shift: true, code: "ArrowRight" }],
		["pane.resizeUp", "ArrowUp", { alt: true, shift: true, code: "ArrowUp" }],
		["pane.resizeDown", "ArrowDown", { alt: true, shift: true, code: "ArrowDown" }],
		["zone.next", "F6", { ctrl: true }],
		["zone.previous", "F6", { ctrl: true, shift: true }],
	] as const)("keeps the chord of %s from the shell", async (_id, key, mods) => {
		const { hub } = await oneTerminal();
		focusPane("P1");

		await press(key, mods);

		expect(typed(hub, "T1")).toEqual([]);
	});
});

// Each action of the table, run on its chord as the tab bar and the panes run it: the tab bar's
// "+", a pane's split and its "Close Pane" are the same handlers. Which pane and which divider the
// keys reach is tested in utils/pane-geometry.spec.ts, the tabs in utils/tab-switch.spec.ts, and
// the zones' order in utils/focus-zones.spec.ts (#631, #637).
describe("each action of the shortcut table, on its chord", () => {
	/** Ctrl+Alt+`n`, from the tab at index `from` of ten: the tab `shown` comes to the front. */
	const goTo = (n: number, from: number, shown: string) => async () => {
		await tenTabs(from);
		focusPane(`P${from + 1}`);
		await press(String(n), { ctrl: true, alt: true, code: `Digit${n}` });
		expect(tabShown()).toBe(shown);
		expect(paneWithKeyboard()).toBe(`P${shown.slice(1)}`);
	};

	const SCENARIOS: Record<AppActionId, () => Promise<void>> = {
		"palette.open": async () => {
			await oneTerminal();
			focusPane("P1");
			await press("P", { ctrl: true, shift: true });
			expect(dialogs()).toEqual(["Command Palette"]);
		},
		"settings.open": async () => {
			await oneTerminal();
			focusPane("P1");
			await press(",", { ctrl: true });
			expect(dialogs()).toEqual(["Settings"]);
		},
		"help.shortcuts": async () => {
			await oneTerminal();
			focusPane("P1");
			await press("/", { ctrl: true });
			expect(dialogs()).toEqual(["Keyboard shortcuts"]);
		},
		"tab.new": async () => {
			await oneTerminal();
			focusPane("P1");
			await press("T", { ctrl: true, shift: true });
			expect(tabs()).toHaveLength(2);
			expect(tabs()[1]?.selected).toBe(true);
			expect(emptyPaneShown()).not.toBeNull();
		},
		"tab.next": async () => {
			await threeTabs();
			focusPane("P1");
			await press("Tab", { ctrl: true });
			expect(tabShown()).toBe("T4");
			expect(paneWithKeyboard()).toBe("P4");
		},
		"tab.previous": async () => {
			await threeTabs();
			focusPane("P1");
			await press("Tab", { ctrl: true, shift: true });
			expect(tabShown()).toBe("T5");
			expect(paneWithKeyboard()).toBe("P5");
		},
		"tab.goTo1": goTo(1, 9, "T1"),
		"tab.goTo2": goTo(2, 9, "T2"),
		"tab.goTo3": goTo(3, 9, "T3"),
		"tab.goTo4": goTo(4, 9, "T4"),
		"tab.goTo5": goTo(5, 9, "T5"),
		"tab.goTo6": goTo(6, 9, "T6"),
		"tab.goTo7": goTo(7, 9, "T7"),
		"tab.goTo8": goTo(8, 9, "T8"),
		// The ninth is the last tab, however many there are.
		"tab.goTo9": goTo(9, 0, "T10"),
		// The pane holding the keyboard, P2, not the tab's active one, P1.
		"pane.splitRight": async () => {
			await threeTabs();
			focusPane("P2");
			await press("+", { alt: true, shift: true, code: "Equal" });
			expect(splitAround("P2")).toEqual({ direction: "vertical", halves: [["P2"], ["empty"]] });
			expect(splitAround("P1")).toEqual({
				direction: "vertical",
				halves: [["P1"], ["P2", "empty", "P3"]],
			});
		},
		"pane.splitDown": async () => {
			await threeTabs();
			focusPane("P2");
			await press("_", { alt: true, shift: true, code: "Minus" });
			expect(splitAround("P2")).toEqual({ direction: "horizontal", halves: [["P2"], ["empty"]] });
			expect(splitAround("P1")).toEqual({
				direction: "vertical",
				halves: [["P1"], ["P2", "empty", "P3"]],
			});
		},
		"pane.close": async () => {
			const { hub } = await threeTabs();
			focusPane("P1");
			await press("W", { ctrl: true, shift: true });
			expect(panesShown()).toEqual(["P2", "P3"]);
			expect(deleted(hub)).toEqual([]);
		},
		"pane.focusLeft": async () => {
			await threeTabs();
			focusPane("P2");
			await press("ArrowLeft", { alt: true, code: "ArrowLeft" });
			expect(paneWithKeyboard()).toBe("P1");
		},
		"pane.focusRight": async () => {
			await threeTabs();
			focusPane("P1");
			await press("ArrowRight", { alt: true, code: "ArrowRight" });
			expect(paneWithKeyboard()).toBe("P2");
		},
		"pane.focusUp": async () => {
			await threeTabs();
			focusPane("P3");
			await press("ArrowUp", { alt: true, code: "ArrowUp" });
			expect(paneWithKeyboard()).toBe("P2");
		},
		"pane.focusDown": async () => {
			await threeTabs();
			focusPane("P2");
			await press("ArrowDown", { alt: true, code: "ArrowDown" });
			expect(paneWithKeyboard()).toBe("P3");
		},
		"pane.resizeLeft": async () => {
			await threeTabs();
			focusPane("P1");
			await press("ArrowLeft", { alt: true, shift: true, code: "ArrowLeft" });
			expect(shareOf("P1")).toBeCloseTo(45);
		},
		"pane.resizeRight": async () => {
			await threeTabs();
			focusPane("P1");
			await press("ArrowRight", { alt: true, shift: true, code: "ArrowRight" });
			expect(shareOf("P1")).toBeCloseTo(55);
		},
		"pane.resizeUp": async () => {
			await threeTabs();
			focusPane("P2");
			await press("ArrowUp", { alt: true, shift: true, code: "ArrowUp" });
			expect(shareOf("P2")).toBeCloseTo(45);
			expect(shareOf("P1")).toBeCloseTo(50);
		},
		"pane.resizeDown": async () => {
			await threeTabs();
			focusPane("P2");
			await press("ArrowDown", { alt: true, shift: true, code: "ArrowDown" });
			expect(shareOf("P2")).toBeCloseTo(55);
			expect(shareOf("P1")).toBeCloseTo(50);
		},
		"zone.next": async () => {
			await threeTabs();
			focusPane("P1");
			await press("F6", { ctrl: true });
			expect(zoneWithKeyboard()).toBe("rail");
		},
		"zone.previous": async () => {
			await threeTabs();
			focusPane("P1");
			await press("F6", { ctrl: true, shift: true });
			expect(zoneWithKeyboard()).toBe("tabs");
		},
		"files.toggle": async () => {
			await oneTerminal();
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			expect(document.getElementById("files-panel")).not.toBeNull();
			expect(zoneWithKeyboard()).toBe("files");
		},
		"panels.toggle": async () => {
			await oneTerminal();
			focusPane("P1");
			await press("B", { ctrl: true, shift: true });
			const hidden = (panel: string) =>
				document.querySelector<HTMLElement>(panel)?.style.display === "none";
			expect([hidden(".host-rail"), hidden(".channel-sidebar")]).toEqual([true, true]);
		},
	};

	it("has a scenario for every action of the table", () => {
		expect(Object.keys(SCENARIOS).sort()).toEqual(Object.keys(APP_SHORTCUTS).sort());
	});

	it.each(Object.keys(SCENARIOS) as AppActionId[])("runs %s", async (id) => {
		await SCENARIOS[id]();
	});

	it("splits a terminal from its pane's menu as its chord does", async () => {
		await threeTabs();
		await rightClick(pane("P2")?.querySelector(".terminal-pane"));

		await click("Split Right");

		expect(splitAround("P2")).toEqual({ direction: "vertical", halves: [["P2"], ["empty"]] });
	});

	it.each([
		["in the Windows desktop", true],
		["elsewhere", false],
	])("keeps a held Escape out of the terminal after its menu closes, %s", async (_, windows) => {
		const desktop = vi.spyOn(tauriRuntime, "isWindowsDesktop").mockReturnValue(windows);
		onTestFinished(() => desktop.mockRestore());
		await oneTerminal();
		const input = focusPane("P1");
		await rightClick(pane("P1")?.querySelector(".terminal-pane"));
		const menu = document.querySelector(".context-menu");
		expect(menu?.contains(document.activeElement)).toBe(true);

		await press("Escape");
		expect(document.querySelector(".context-menu")).toBeNull();
		expect(document.activeElement).toBe(input);
		expect((await press("Escape", { repeat: true })).defaultPrevented).toBe(true);

		input.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
		expect((await press("Escape")).defaultPrevented).toBe(false);
	});

	it("leaves the question unanswered while the Enter that chose Paste is held", async () => {
		const desktop = vi.spyOn(tauriRuntime, "isWindowsDesktop").mockReturnValue(true);
		const read = vi.spyOn(navigator.clipboard, "readText").mockResolvedValue("one\ntwo");
		onTestFinished(() => {
			desktop.mockRestore();
			read.mockRestore();
		});
		const { hub } = await oneTerminal();
		focusPane("P1");
		await rightClick(pane("P1")?.querySelector(".terminal-pane"));
		expect(document.activeElement?.textContent?.trim()).toBe("Paste");
		await press("Enter");
		const card = await vi.waitFor(() => {
			const shown = document.querySelector<HTMLElement>(".paste-confirm");
			if (shown === null) throw new Error("no question");
			return shown;
		});
		const paste = button("Paste", card) as HTMLElement;
		paste.focus();
		// Happy DOM does not click a native button as the default action of Enter.
		const held = await press("Enter", { repeat: true });
		if (!held.defaultPrevented) paste.click();
		await settle();
		expect(card.isConnected).toBe(true);
		expect(hub.frames("INPUT")).toEqual([]);

		paste.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
		expect((await press("Enter")).defaultPrevented).toBe(false);
		paste.click();
		await settle();
		expect(document.querySelector(".paste-confirm")).toBeNull();
		expect(hub.frames("INPUT")).toHaveLength(1);
	});

	it("keeps the Enter that chose Paste from the terminal once the question has gone", async () => {
		const desktop = vi.spyOn(tauriRuntime, "isWindowsDesktop").mockReturnValue(true);
		const read = vi.spyOn(navigator.clipboard, "readText").mockResolvedValue("one\ntwo");
		onTestFinished(() => {
			desktop.mockRestore();
			read.mockRestore();
		});
		await oneTerminal();
		focusPane("P1");
		await rightClick(pane("P1")?.querySelector(".terminal-pane"));
		await press("Enter");
		await vi.waitFor(() => expect(document.querySelector(".paste-confirm")).not.toBeNull());
		button("Cancel", document.querySelector(".paste-confirm") as Element)?.click();
		await settle();
		expect(document.querySelector(".paste-confirm")).toBeNull();
		focusPane("P1");
		expect((await press("Enter", { repeat: true })).defaultPrevented).toBe(true);
	});

	it("leaves the question unanswered while the Enter that chose Delete Host is held", async () => {
		const { hub } = await mountWindow({
			hosts: [
				{ id: HOST_A, label: "alpha", type: "local" },
				{ id: HOST_B, label: "beta", type: "ssh" },
			],
		});
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${HOST_B}"]`));
		await press("End");
		expect(document.activeElement?.textContent?.trim()).toBe("Delete");
		await press("Enter");
		const dialog = await vi.waitFor(() => {
			const shown = document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
			if (shown === null) throw new Error("no question");
			return shown;
		});
		const remove = [...dialog.querySelectorAll("button")].find((el) =>
			/delete/i.test(el.textContent ?? ""),
		) as HTMLElement;
		remove.focus();
		const held = await press("Enter", { repeat: true });
		if (!held.defaultPrevented) remove.click();
		await settle();
		expect(hub.calls("DELETE", `/api/hosts/${HOST_B}`)).toHaveLength(0);

		remove.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
		expect((await press("Enter")).defaultPrevented).toBe(false);
		remove.click();
		await vi.waitFor(() => expect(hub.calls("DELETE", `/api/hosts/${HOST_B}`)).toHaveLength(1));
	});

	it("closes a host's menu when the host goes", async () => {
		await mountWindow({
			hosts: [
				{ id: HOST_A, label: "alpha", type: "local" },
				{ id: HOST_B, label: "beta", type: "ssh" },
			],
		});
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${HOST_B}"]`));
		expect(document.querySelector(".ctx-menu")).not.toBeNull();
		const hosts = useHostsStore();
		hosts.hosts = hosts.hosts.filter(({ id }) => id !== HOST_B);
		await settle();
		expect(document.querySelector(".ctx-menu")).toBeNull();
	});

	it("splits the tab's terminal from the tab's menu", async () => {
		await oneTerminal();
		await rightClick(document.querySelector('.tab-bar [role="tab"]'));

		await click("Split Right");

		expect(splitAround("P1")).toEqual({ direction: "vertical", halves: [["P1"], ["empty"]] });
	});

	// The split is the focused pane's, and only a terminal's: an empty pane has none.
	it("splits nothing while the keyboard is in an empty pane", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});
		focusEmptyPane();

		await press("+", { alt: true, shift: true, code: "Equal" });

		expect(panesShown()).toEqual(["P1", "V1"]);
	});
});

// The palette's rows for those actions run them as their chords do (#631, #639).
describe("the palette's rows for the window's actions", () => {
	it("opens a new tab from New Channel as Ctrl+Shift+T does", async () => {
		await oneTerminal();

		await runPaletteRow("New Channel");

		expect(tabs()).toHaveLength(2);
		expect(emptyPaneShown()).not.toBeNull();
	});

	it("closes the focused pane from Close Pane", async () => {
		await threeTabs();

		await runPaletteRow("Close Pane");

		expect(panesShown()).toEqual(["P2", "P3"]);
	});

	it("splits the focused pane from Split Right", async () => {
		await threeTabs();

		await runPaletteRow("Split Right");

		expect(splitAround("P1")).toEqual({ direction: "vertical", halves: [["P1"], ["empty"]] });
	});

	it("splits the focused pane from Split Down", async () => {
		await threeTabs();

		await runPaletteRow("Split Down");

		expect(splitAround("P1")).toEqual({ direction: "horizontal", halves: [["P1"], ["empty"]] });
	});

	// No chord closes a whole tab any more; the palette's row still does, as its × does.
	it("closes the tab shown from Close Tab, deleting its ended terminal", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
		});

		await runPaletteRow("Close Tab");

		expect(tabs().map((tab) => tab.label)).toEqual(["T2"]);
		await vi.waitFor(() => expect(deleted(hub)).toEqual(["T1"]));
	});

	// The palette's Keyboard Shortcuts row opens the overlay Ctrl+/ toggles (#639).
	it("opens the shortcuts overlay from Keyboard Shortcuts", async () => {
		await oneTerminal();

		await runPaletteRow("Keyboard Shortcuts");

		expect(dialogs()).toEqual(["Keyboard shortcuts"]);
	});

	// The overlay opens over the palette; the palette no longer opens over the overlay (#1220).
	it("leaves the shortcuts overlay open when Keyboard Shortcuts is chosen under it", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("P", { ctrl: true, shift: true });
		await press("/", { ctrl: true });
		expect(dialogs()).toContain("Keyboard shortcuts");

		await choosePaletteRow("Keyboard Shortcuts");

		expect(dialogs()).toEqual(["Keyboard shortcuts"]);
	});
});

// The strip for the rail, the list and the tab bar (#639). Which keys it names, and when it shows,
// is tested in utils/key-hints.spec.ts and components/KeyHintStrip.spec.ts; where it sits, in
// App.browser.spec.ts.
describe("the key hints of the window's zones", () => {
	const strips = () => [...document.querySelectorAll(".key-hint-strip")];
	/** Each hint of the one strip, its keys then what they do. */
	const hints = () =>
		[...(strips()[0]?.querySelectorAll(".key-hint") ?? [])].map(
			(hint) => hint.textContent?.replace(/\s+/g, " ").trim() ?? "",
		);

	it("name the keys of the rail while the keyboard is in it, in one strip", async () => {
		await oneTerminal();
		focusPane("P1");

		await press("F6", { ctrl: true });

		expect(zoneWithKeyboard()).toBe("rail");
		expect(strips()).toHaveLength(1);
		expect(hints()).toEqual(["←→↑↓ hosts", "Enter select", "F6 next area"]);
	});

	it("name the keys of the terminal list while the keyboard is in it", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("F6", { ctrl: true });

		await press("F6", { ctrl: true });

		expect(zoneWithKeyboard()).toBe("sidebar");
		expect(strips()).toHaveLength(1);
		expect(hints()).toEqual(["↑↓ terminals", "Enter open", "F6 next area"]);
	});

	it("name the keys of the tab bar while the keyboard is in it", async () => {
		await oneTerminal();
		focusPane("P1");

		await press("F6", { ctrl: true, shift: true });

		expect(zoneWithKeyboard()).toBe("tabs");
		expect(strips()).toHaveLength(1);
		expect(hints()).toEqual(["←→ tabs", "Enter open", "Delete close", "F6 next area"]);
	});
});

// Windows Terminal's: the tab closes with its last pane (#637).
describe("closing the focused pane", () => {
	// An ended terminal goes as the setting says, as its tab's × does.
	it("closes the tab with its last pane, deleting its ended terminal", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
		});
		(await cardIn("P1")).focus();

		await press("W", { ctrl: true, shift: true });

		expect(tabs().map((tab) => tab.label)).toEqual(["T2"]);
		await vi.waitFor(() => expect(deleted(hub)).toEqual(["T1"]));
	});

	// The pane closed had the keyboard: it goes to the one that takes its place.
	it("gives the keyboard to the pane that takes the closed one's place", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		focusPane("P1");

		await press("W", { ctrl: true, shift: true });

		expect(paneWithKeyboard()).toBe("P2");
	});

	// An empty pane gives its room to its neighbour, as its own "Close pane" does.
	it("gives an empty pane's room to its neighbour", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});
		focusEmptyPane();

		await press("W", { ctrl: true, shift: true });

		expect(panesShown()).toEqual(["P1"]);
		expect(tabs()).toHaveLength(1);
	});

	it("gives an empty pane's room to its neighbour from its own Close pane", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")) }] },
		});

		await click("Close pane", pane("V1") ?? document);

		expect(panesShown()).toEqual(["P1"]);
	});
});

// The palette's write-access command took the terminal last selected, not the one in the active
// pane, which a click or a key moves (#1379).
describe("the terminal the window's commands act on", () => {
	function twoPanes(second: PaneNode = term("T2", "P2"), channels = [live("T1"), live("T2")]) {
		return mountWindow({
			channels,
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), second), activePane: "P1" }],
			},
		});
	}

	const released = (hub: FakeHub) => hub.frames("WRITE_RELEASE").map((frame) => frame.channelId);
	const row = (id: string) =>
		document.querySelector<HTMLElement>(`.channel-item[data-channel-id="${id}"]`);
	const activity = (id: string) => row(id)?.querySelector(".channel-item__activity-dot") ?? null;

	it("releases write access on the terminal of the pane clicked", async () => {
		const { hub } = await twoPanes();

		await mouseDown(pane("P2"));
		await runPaletteRow("Release Write Lock");

		expect(released(hub)).toEqual(["T2"]);
		expect(hub.frames("WRITE_CLAIM")).toEqual([]);
		expect(row("T2")?.classList).toContain("channel-item--selected");
	});

	it("claims write access on the terminal of the pane reached by the keyboard", async () => {
		const { hub } = await twoPanes(term("T2", "P2"), [
			live("T1"),
			{ ...live("T2"), writer: "another window" },
		]);
		focusPane("P1");
		await press("ArrowRight", { alt: true, code: "ArrowRight" });

		await runPaletteRow("Claim Write Lock");

		expect(hub.frames("WRITE_CLAIM").map((frame) => frame.channelId)).toEqual(["T2"]);
		expect(released(hub)).toEqual([]);
	});

	it("releases write access on a window's only terminal", async () => {
		const { hub } = await oneTerminal();

		await runPaletteRow("Release Write Lock");

		expect(released(hub)).toEqual(["T1"]);
	});

	const writeRows = () =>
		[...document.querySelectorAll(".palette-item-label")]
			.map((label) => label.textContent?.trim() ?? "")
			.filter((label) => label.endsWith("Write Lock"));

	it.each([
		[
			"reached by the keyboard",
			async () => {
				focusPane("P1");
				await press("ArrowRight", { alt: true, code: "ArrowRight" });
			},
		],
		["clicked", () => mouseDown(pane("V1"))],
	])("offers no write-access command on an empty pane %s", async (_how, reach) => {
		await twoPanes(vacant("V1"));
		await reach();

		await press("P", { ctrl: true, shift: true });

		expect(document.querySelector(".palette-item")).not.toBeNull();
		expect(writeRows()).toEqual([]);
	});

	// The sidebar keeps the terminal last used, not the tab's first one.
	it("keeps the selection while the active pane is empty", async () => {
		await twoPanes(split("horizontal", term("T2", "P2"), vacant("V1")));
		await mouseDown(pane("P2"));

		await mouseDown(pane("V1"));

		expect(row("T2")?.classList).toContain("channel-item--selected");
	});

	it("asks no write access on an ended terminal", async () => {
		const { hub } = await twoPanes(term("T2", "P2"), [live("T1"), ended("T2")]);
		await mouseDown(pane("P2"));

		await runPaletteRow("Claim Write Lock");

		expect(hub.frames("WRITE_CLAIM")).toEqual([]);
		expect(released(hub)).toEqual([]);
	});

	it("makes a terminal's pane the active one when another tab holds it", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1"), live("T2"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T3", "P3") },
					{
						id: "TAB2",
						root: split("vertical", term("T1", "P1"), term("T2", "P2")),
						activePane: "P1",
					},
				],
			},
		});

		await runPaletteRow("T2");

		await vi.waitFor(() => expect(paneWithKeyboard()).toBe("P2"));
		await runPaletteRow("Release Write Lock");

		expect(released(hub)).toEqual(["T2"]);
	});

	// The first terminal already stands for its tab while an empty pane is active.
	it("makes the pane of a terminal chosen in the palette the active one", async () => {
		const { hub } = await twoPanes(vacant("V1"));
		await mouseDown(pane("V1"));

		await runPaletteRow("T1");

		await vi.waitFor(() => expect(paneWithKeyboard()).toBe("P1"));
		await runPaletteRow("Release Write Lock");
		expect(released(hub)).toEqual(["T1"]);
	});

	// The sidebar gives the terminal the keyboard: its pane is then the active one.
	it("makes the pane of a terminal chosen in the sidebar the active one", async () => {
		const { hub } = await twoPanes();

		row("T2")?.click();
		await settle();
		await runPaletteRow("Release Write Lock");

		expect(released(hub)).toEqual(["T2"]);
	});

	it("marks no new activity on the terminal of the active pane", async () => {
		const { hub } = await twoPanes();
		await mouseDown(pane("P2"));

		hub.hear({ type: "OUTPUT", channelId: "T2", data: "done\r\n" });
		hub.hear({ type: "OUTPUT", channelId: "T1", data: "done\r\n" });

		await vi.waitFor(() => expect(activity("T1")).not.toBeNull());
		expect(row("T2")).not.toBeNull();
		expect(activity("T2")).toBeNull();
	});
});

// Which pane and which divider the keys reach is tested in utils/pane-geometry.spec.ts, the tabs
// in utils/tab-switch.spec.ts, and the zones' order in utils/focus-zones.spec.ts (#637).
describe("the keyboard among tabs, panes and zones", () => {
	// The divider stops where the mouse can drag it.
	it("stops a divider moved from the keyboard where the mouse can drag it", async () => {
		await threeTabs();
		focusPane("P1");

		for (let i = 0; i < 10; i++)
			await press("ArrowRight", { alt: true, shift: true, code: "ArrowRight" });

		expect(shareOf("P1")).toBeCloseTo(90);
	});

	it("switches among the tabs the bar shows where it shows one host's tabs", async () => {
		await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1"), live("T2", HOST_B), live("T3")],
			ui: { tabs: { scope: "perHost" } },
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
					{ id: "TAB3", root: term("T3", "P3") },
				],
			},
		});
		focusPane("P1");

		await press("Tab", { ctrl: true });

		expect(tabShown()).toBe("T3");
		expect(paneWithKeyboard()).toBe("P3");
	});

	// A terminal takes the keyboard itself when it becomes the selected one; an empty pane does not.
	it("takes the keyboard into the empty pane of the tab it switches to", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: vacant("V2") },
				],
			},
		});
		focusPane("P1");

		await press("Tab", { ctrl: true });

		expect(tabs()[1]?.selected).toBe(true);
		expect(document.activeElement).toBe(emptyPaneShown()?.querySelector(".picker-input"));
	});

	it("goes back to the pane on Esc from the tab bar", async () => {
		await oneTerminal();
		document.querySelector<HTMLElement>('.tab-bar [role="tab"]')?.focus();

		const event = await press("Escape");

		expect(event.defaultPrevented).toBe(true);
		expect(paneWithKeyboard()).toBe("P1");
	});

	// A text field there, such as a terminal being renamed in the list, keeps its own Esc.
	it("leaves Esc to a terminal being renamed in the list", async () => {
		await oneTerminal();
		document
			.querySelector('.channel-sidebar [data-channel-id="T1"] .channel-item__label')
			?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		await settle(4);
		const field = document.querySelector<HTMLInputElement>(".channel-rename-input");
		field?.focus();
		expect(document.activeElement).toBe(field);

		const event = await press("Escape");

		expect(event.defaultPrevented).toBe(false);
		expect(paneWithKeyboard()).toBeNull();
	});

	// Each pane is marked, so that Alt+arrows start from the pane holding the keyboard, whichever
	// the tab last made active.
	it("moves the focus from the terminal pane holding the keyboard", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split("vertical", term("T1", "P1"), term("T2", "P2")),
						activePane: "P1",
					},
				],
			},
		});
		focusPane("P2");

		await press("ArrowLeft", { alt: true, code: "ArrowLeft" });

		expect(paneWithKeyboard()).toBe("P1");
	});

	it("moves the focus from the empty pane holding the keyboard", async () => {
		await mountWindow({
			channels: [live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", vacant("V1"), term("T2", "P2")), activePane: "P2" },
				],
			},
		});
		focusEmptyPane();

		await press("ArrowRight", { alt: true, code: "ArrowRight" });

		expect(paneWithKeyboard()).toBe("P2");
	});

	// Settings' own Esc goes from its detail back to its menu (components/settings/SettingsPanel.spec.ts).
	it("leaves Esc inside Settings to Settings", async () => {
		await oneTerminal();
		focusPane("P1");
		await press(",", { ctrl: true });
		const detail = document.querySelector<HTMLElement>(".settings-content");
		detail?.focus();

		await press("Escape");

		expect(dialogs()).toEqual(["Settings"]);
	});

	it("closes Settings on an Esc from outside it", async () => {
		await oneTerminal();
		focusPane("P1");
		await press(",", { ctrl: true });

		await press("Escape", {}, document.body);

		expect(dialogs()).toEqual([]);
	});

	// Opened from the palette, the shortcuts overlay has nothing to give the keyboard back to (#639).
	it("gives the keyboard to the pane when the shortcuts overlay closes with nowhere to give it back", async () => {
		await oneTerminal();
		await runPaletteRow("Keyboard Shortcuts");

		await click("Close keyboard shortcuts");

		expect(dialogs()).toEqual([]);
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("opens a terminal from the list on Enter, with the keyboard in its pane", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		document.querySelector<HTMLElement>('.channel-sidebar [data-channel-id="T2"]')?.focus();

		await press("Enter");

		expect(tabShown()).toBe("T2");
		expect(
			document.activeElement?.closest(".terminal-pane")?.querySelector(".pane-title")?.textContent,
		).toBe("T2");
	});

	it("takes the keyboard into the pane of the terminal already shown on Enter in the list", async () => {
		await oneTerminal();
		const row = document.querySelector<HTMLElement>('.channel-sidebar [data-channel-id="T1"]');
		row?.focus();
		expect(document.activeElement).toBe(row);

		await press("Enter");

		expect(paneWithKeyboard()).toBe("P1");
	});
});

// The files panel beside the panes (#836). What it decides is tested in utils/files-panel.spec.ts,
// its state in stores/files-panel.spec.ts, and the panel itself in components/files/*.spec.ts;
// whether it docks or floats, in App.browser.spec.ts; here, how the window holds it.
describe("the files panel in the window", () => {
	const panel = () => document.getElementById("files-panel");
	const part = () =>
		document.activeElement?.closest("[data-files-part]")?.getAttribute("data-files-part") ?? null;

	it("shows the panel it was left open in", async () => {
		await mountWindow({
			channels: [live("T1")],
			storage: { "lasterm:files:open": "true" },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});

		expect(panel()).not.toBeNull();
	});

	it("follows the chord assigned to Files while the window was disconnected", async () => {
		const { hub } = await oneTerminal({ ui: { keybindings: { overrides: {}, diagnostic: null } } });
		hub.drop();
		hub.answers.set("GET /api/config/ui", () => json({}, 503));
		hub.answers.set("GET /api/config/ui?keybindings=1", () => json(hub.ui));
		hub.ui.keybindings = { overrides: { "files.toggle": "alt+j" }, diagnostic: null };
		await hub.reconnect();
		await settle();
		focusPane("P1");
		expect((await press("E", { ctrl: true, shift: true })).defaultPrevented).toBe(false);
		expect(panel()).toBeNull();
		expect((await press("J", { alt: true, code: "KeyJ" })).defaultPrevented).toBe(true);
		expect(panel()).not.toBeNull();
	});

	// The panes and the panel share the row under the tab bar; the panes keep their zone.
	it("shows the panel below the tab bar, beside the panes", async () => {
		await oneTerminal();
		focusPane("P1");

		await press("E", { ctrl: true, shift: true });

		const row = panel()?.parentElement;
		expect(row?.classList.contains("terminal-body")).toBe(true);
		expect(row?.querySelector(":scope > .pane-area")).not.toBeNull();
		expect(row?.previousElementSibling?.querySelector(":scope > .tab-bar")).not.toBeNull();
	});

	it("opens on Ctrl+Shift+E with the keyboard in its Files part", async () => {
		await oneTerminal();
		focusPane("P1");

		await press("E", { ctrl: true, shift: true });

		expect(part()).toBe("files");
	});

	// With the keyboard in it, the chord closes it back to the pane.
	it("closes on Ctrl+Shift+E from inside it, and the keyboard goes back to the pane", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });

		await press("E", { ctrl: true, shift: true });

		expect(panel()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	// Open, the chord takes the keyboard into it.
	it("takes the keyboard into the open panel on Ctrl+Shift+E from a pane", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		focusPane("P1");

		await press("E", { ctrl: true, shift: true });

		expect(panel()).not.toBeNull();
		expect(part()).toBe("files");
	});

	it("opens from the palette's Files row with the keyboard in it", async () => {
		await oneTerminal();

		await runPaletteRow("Files: Show panel");

		expect(part()).toBe("files");
	});

	it("picks files for the focused terminal from the palette's upload row", async () => {
		await oneTerminal();
		const pick = vi.spyOn(useTransfersStore(), "pickAndUpload").mockResolvedValue();

		await runPaletteRow("Files: Upload to this terminal's directory…");

		expect(pick).toHaveBeenCalledExactlyOnceWith("files", {
			channelId: "T1",
			paneId: "P1",
			dir: null,
			place: "pane",
		});
	});

	it("closes from its own close button, and the keyboard goes back to the pane", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });

		await click("Close the files panel");

		expect(panel()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});

	it("attaches the panel to the terminal of the focused pane", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split("vertical", term("T1", "P1"), term("T2", "P2")),
						activePane: "P1",
					},
				],
			},
		});
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		expect(panel()?.querySelector(".files-header__title")?.textContent).toBe("T1");

		await mouseDown(pane("P2"));

		expect(panel()?.querySelector(".files-header__title")?.textContent).toBe("T2");
	});

	// An empty pane has no terminal: the panel says so.
	it("says there is no terminal while an empty pane has the focus", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("V1")), activePane: "V1" },
				],
			},
		});
		focusEmptyPane();

		await press("E", { ctrl: true, shift: true });

		expect(panel()?.textContent).toContain("No terminal. Select one to see its files.");
	});

	// An entry point naming a terminal whose pane is not the focused one: its pane takes the focus.
	it("focuses the pane of the terminal a pane's Files button names", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split("vertical", term("T1", "P1"), term("T2", "P2")),
						activePane: "P1",
					},
				],
			},
		});
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });

		await click("Files (Ctrl+Shift+E)", pane("P2") ?? document);

		expect(panel()?.querySelector(".files-header__title")?.textContent).toBe("T2");
	});

	// F6 inside the panel goes from Files to Transfers before it leaves it.
	it("moves F6 from the panel's Files part to its Transfers part, then out of it", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });

		await press("F6", { ctrl: true });
		expect(part()).toBe("transfers");

		await press("F6", { ctrl: true });
		expect(zoneWithKeyboard()).toBe("rail");
	});

	it("moves Shift+F6 from the panel's Transfers part back to its Files part", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		await press("F6", { ctrl: true });
		expect(part()).toBe("transfers");

		await press("F6", { ctrl: true, shift: true });

		expect(part()).toBe("files");
	});

	// The panel's zone comes where it sits: on the left, before the panes.
	it("puts the panel in the F6 order where it sits", async () => {
		await oneTerminal({ ui: { transfer: { panelSide: "left" } } });
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		document.querySelector<HTMLElement>('.tab-bar [role="tab"]')?.focus();

		await press("F6", { ctrl: true });

		expect(zoneWithKeyboard()).toBe("files");
	});

	it("goes back to the pane on Esc in the panel", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });

		const event = await press("Escape");

		expect(event.defaultPrevented).toBe(true);
		expect(paneWithKeyboard()).toBe("P1");
	});

	// A question that Esc cancels keeps its Esc: the panel's "Keep this for".
	it("leaves Esc to a question of the panel that Esc cancels", async () => {
		await oneTerminal();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		const toggle = panel()?.querySelector<HTMLElement>(".files-options__toggle");
		toggle?.click();
		await settle();
		const option = panel()?.querySelector<HTMLInputElement>('.files-option input[type="checkbox"]');
		option?.click();
		await settle();
		const question = panel()?.querySelector<HTMLElement>("[data-own-escape]");
		question?.querySelector<HTMLElement>("button")?.focus();
		expect(document.activeElement?.closest("[data-own-escape]")).not.toBeNull();
		// Where the keyboard goes on the way: a terminal given it, even for a moment, tells its
		// program (focus reporting).
		const visited: string[] = [];
		const visit = (event: FocusEvent) =>
			visited.push(
				(event.target as Element).closest("[data-focus-zone]")?.getAttribute("data-focus-zone") ??
					"none",
			);
		document.addEventListener("focusin", visit);

		await press("Escape");

		document.removeEventListener("focusin", visit);
		expect(panel()?.querySelector("[data-own-escape]")).toBeNull();
		expect(zoneWithKeyboard()).toBe("files");
		expect(visited).not.toContain("pane");
	});
});

// The rail's Create, Rename and Delete group dialogs, refused (#734): each stays open and says why
// beside its buttons, and closes once the hub did it. What the reason is — the hub's, or that it
// did not answer — is tested in utils/hub-answer.spec.ts; how the dialog shows it, in
// GroupActionDialog.spec.ts.
describe("the host-group dialogs when the hub refuses", () => {
	const OPS: HostRow = {
		id: "01HZZZZZZZZZZZZZZZZZZZZHC3",
		label: "charlie",
		type: "ssh",
		host_group_id: "G1",
	};

	interface GroupDialog {
		title: string;
		request: string;
		open(): Promise<void>;
		confirm(): Promise<void>;
	}

	/** Type into the dialog's name field. */
	function typeName(name: string): void {
		const field = document.querySelector<HTMLInputElement>(".group-action-dialog .field-input");
		if (field === null) throw new Error("no name field");
		field.value = name;
		field.dispatchEvent(new Event("input", { bubbles: true }));
	}

	const DIALOGS: GroupDialog[] = [
		{
			title: "Create Group",
			request: "POST /api/host-groups",
			async open() {
				await rightClick(document.querySelector(".rail-hosts"));
				await click("Add new group");
			},
			async confirm() {
				typeName("dev");
				await settle(2);
				await click("Create", document.querySelector(".group-action-dialog") ?? document);
			},
		},
		{
			title: "Rename Group",
			request: "PUT /api/host-groups/G1",
			async open() {
				await rightClick(document.querySelector(".group-header"));
				await click("Rename Group");
			},
			async confirm() {
				typeName("dev");
				await settle(2);
				await click("Rename", document.querySelector(".group-action-dialog") ?? document);
			},
		},
		{
			title: "Delete Group",
			request: "DELETE /api/host-groups/G1",
			async open() {
				await rightClick(document.querySelector(".group-header"));
				await click("Delete Group");
			},
			async confirm() {
				await click("Delete", document.querySelector(".group-action-dialog") ?? document);
			},
		},
	];

	const groupWindow = () =>
		mountWindow({ hosts: [ALPHA, OPS], hostGroups: [{ id: "G1", name: "ops" }] });
	const dialogShown = () =>
		document.querySelector(".group-action-dialog h2")?.textContent?.trim() ?? null;
	const refusalShown = () =>
		document.querySelector('.group-action-dialog [role="alert"]')?.textContent?.trim() ?? null;
	const refuse = (hub: FakeHub, request: string) =>
		hub.answers.set(request, () =>
			json(
				{ error: { code: "GROUP_REFUSED", message: "The hub keeps that group as it is." } },
				409,
			),
		);

	it.each(DIALOGS)("keeps $title open with the hub's reason when it refuses", async (dialog) => {
		const { hub } = await groupWindow();
		refuse(hub, dialog.request);
		await dialog.open();

		await dialog.confirm();

		expect(dialogShown()).toBe(dialog.title);
		expect(refusalShown()).toBe("The hub keeps that group as it is.");
	});

	it.each(DIALOGS)("says a second refusal of $title only once it has come", async (dialog) => {
		const { hub } = await groupWindow();
		refuse(hub, dialog.request);
		await dialog.open();
		await dialog.confirm();
		expect(refusalShown()).toBe("The hub keeps that group as it is.");

		let answer: () => void = () => {};
		hub.answers.set(
			dialog.request,
			() =>
				new Promise<Response>((resolve) => {
					answer = () => resolve(json({ error: { code: "X", message: "Still not." } }, 409));
				}),
		);
		await dialog.confirm();
		expect(refusalShown()).toBeNull();
		answer();
		await vi.waitFor(() => expect(refusalShown()).toBe("Still not."));
	});

	it("requires a fresh Enter before deleting a group revealed by an SSH password response", async () => {
		const { hub } = await groupWindow();
		await rightClick(document.querySelector(".group-header"));
		await click("Delete Group");
		const dialog = document.querySelector(".group-action-dialog");
		const remove = dialog && button("Delete", dialog);
		if (!remove) throw new Error("no Delete Group confirmation");
		remove.focus();
		hub.hear({
			type: "AUTH_PROMPT",
			hostId: HOST_A,
			promptType: "password",
			message: "Password for this SSH host",
			promptId: "password-over-delete",
			deliveryEpoch: 0,
		});
		await settle();
		expect(document.activeElement?.classList.contains("apd-input")).toBe(true);
		await press("Enter");
		expect(hub.frames("AUTH_PROMPT_RESPONSE")).toHaveLength(1);
		expect(document.activeElement).toBe(remove);

		// Happy DOM does not click a native button as the default action of Enter.
		const repeat = await press("Enter", { repeat: true });
		if (!repeat.defaultPrevented) remove.click();
		await settle();
		expect(hub.calls("DELETE", "/api/host-groups/G1")).toHaveLength(0);

		remove.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
		const next = await press("Enter");
		if (!next.defaultPrevented) remove.click();
		await vi.waitFor(() => expect(hub.calls("DELETE", "/api/host-groups/G1")).toHaveLength(1));
	});

	it.each(DIALOGS)("closes $title once the hub did it", async (dialog) => {
		const { hub } = await groupWindow();
		await dialog.open();

		await dialog.confirm();

		await vi.waitFor(() => expect(dialogShown()).toBeNull());
		expect(hub.rest.some((c) => `${c.method} ${c.path}` === dialog.request)).toBe(true);
	});

	// Closed only after the answer, never before it.
	it.each(DIALOGS)("keeps $title open until the hub answers", async (dialog) => {
		const { hub } = await groupWindow();
		let answer: (response: Response) => void = () => {};
		hub.answers.set(dialog.request, () => new Promise<Response>((resolve) => (answer = resolve)));
		await dialog.open();

		await dialog.confirm();
		expect(dialogShown()).toBe(dialog.title);

		answer(json({ ok: true }));
		await vi.waitFor(() => expect(dialogShown()).toBeNull());
	});

	it.each(DIALOGS)("opens $title without the last refusal", async (dialog) => {
		const { hub } = await groupWindow();
		refuse(hub, dialog.request);
		await dialog.open();
		await dialog.confirm();
		expect(refusalShown()).not.toBeNull();
		await click("Cancel", document.querySelector(".group-action-dialog") ?? document);
		expect(dialogShown()).toBeNull();

		await dialog.open();

		expect(dialogShown()).toBe(dialog.title);
		expect(refusalShown()).toBeNull();
	});
});

// A pane opened for a new terminal keeps its pending id in the saved layout, while the spawn it
// owed was kept in memory only: after a reload it attached to that id and said its terminal was
// gone (#992). The spawn is kept for the next page now. That page starts nothing by itself: a
// SPAWN that went out may have left a terminal, so the pane says where it would be listed. One
// that never went out started nothing, and the pane offers to start it (the idea of keeping
// whether it went out is lx3133584's, #1032).
it("discards a binary approval from the disconnected hub socket", async () => {
	const { hub } = await mountWindow({ hosts: [ALPHA, BRAVO] });
	const question = {
		type: "AGENT_BINARY_VERIFY",
		promptId: "before-disconnect",
		hostId: BRAVO.id,
		hostname: "bravo",
		remotePath: "/usr/local/bin/lasterm-agent",
		remoteSha256: "a".repeat(64),
		os: "linux",
		arch: "x64",
		mismatch: false,
	};
	hub.hear(question);
	await settle();
	expect(document.querySelector(".abv-hash-value")?.textContent?.trim()).toBe("a".repeat(64));
	hub.drop();
	await hub.reconnect();
	await settle();
	expect(document.querySelector(".abv-card")).toBeNull();

	hub.hear({ ...question, promptId: "after-reconnect", remoteSha256: "b".repeat(64) });
	await settle();
	expect(document.querySelector(".abv-hash-value")?.textContent?.trim()).toBe("b".repeat(64));
});

describe("a new terminal's pane after a reload", () => {
	const PENDING_KEY = "lasterm:pending-spawns";
	const UNCONFIRMED = "The window reloaded before this terminal's start was confirmed.";
	const NEVER_STARTED = "This terminal was never started.";

	/** What `lasterm:pending-spawns` holds now. */
	function stored(): Record<string, { hostId: string; sent: boolean }> | null {
		const raw = localStorage.getItem(PENDING_KEY);
		return raw === null ? null : JSON.parse(raw);
	}

	/** The pending ids the saved layout's leaves hold, in the order of its tabs. */
	function savedLeafIds(): string[] {
		return savedLeaves().map((leaf) => leaf.channelId);
	}

	/** The saved layout's terminal leaves, in the order of its tabs. */
	function savedLeaves(): Array<{ channelId: string; paneId: string }> {
		const raw = localStorage.getItem("lasterm:layout");
		if (raw === null) return [];
		const ids: Array<{ channelId: string; paneId: string }> = [];
		const walk = (node: PaneNode | null | undefined): void => {
			if (node === null || node === undefined) return;
			if (node.type === "terminal") ids.push({ channelId: node.channelId, paneId: node.paneId });
			if (node.type === "split") {
				walk(node.first);
				walk(node.second);
			}
		};
		const saved = JSON.parse(raw) as { tabs: { id: string }[]; layouts: Record<string, PaneNode> };
		for (const tab of saved.tabs) walk(saved.layouts[tab.id]);
		return ids;
	}

	/** Pick a host in the empty pane shown, as a click on its row does. */
	async function pickInEmptyPane(label: string, within: ParentNode = document): Promise<void> {
		const row = [...within.querySelectorAll<HTMLElement>('.vacant-pane [role="option"]')].find(
			(option) => option.querySelector(".host-pick-row__label")?.textContent?.trim() === label,
		);
		if (row === undefined) throw new Error(`no host "${label}" in the picker`);
		row.click();
		await settle();
	}

	/** The error boxes on screen, each as its lines and its buttons. */
	function boxes(): Array<{ lines: string[]; buttons: string[] }> {
		return [...document.querySelectorAll(".terminal-error__box")].map((box) => ({
			lines: [...box.querySelectorAll(":scope > span")].map((s) => s.textContent?.trim() ?? ""),
			buttons: [...box.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? ""),
		}));
	}

	function box(): { lines: string[]; buttons: string[] } {
		const shown = boxes();
		expect(shown).toHaveLength(1);
		return shown[0] as { lines: string[]; buttons: string[] };
	}

	/** The button of the error box shown (in `within`), once the box shows it. */
	async function boxButton(name: string, within: ParentNode = document): Promise<HTMLElement> {
		return vi.waitFor(() => {
			const button = [...within.querySelectorAll<HTMLElement>(".terminal-error__box button")].find(
				(b) => b.textContent?.trim() === name,
			);
			if (button === undefined) throw new Error(`no "${name}" in the pane's box`);
			return button;
		});
	}

	/** Click a button of the error box shown. */
	async function clickInBox(name: string): Promise<void> {
		(await boxButton(name)).click();
		await settle();
	}

	function hostInView(): string | null {
		return (
			document.querySelector('.host-rail [aria-pressed="true"]')?.getAttribute("aria-label") ?? null
		);
	}

	async function selectHost(label: string): Promise<void> {
		const button = document.querySelector<HTMLElement>(`.host-rail [aria-label="${label}"]`);
		if (button === null) throw new Error(`no "${label}" in the rail`);
		button.click();
		await settle();
		expect(hostInView()).toBe(label);
	}

	/**
	 * Drop the socket and bring it back, and check the window took the reconnection to its end:
	 * the session store reads the profile last, then counts it, which the panes watch.
	 */
	async function reconnectFully(hub: FakeHub): Promise<void> {
		const profileReads = hub.calls("GET", "/api/config/cascade").length;
		hub.drop();
		await hub.reconnect();
		await settle();
		expect(hub.calls("GET", "/api/config/cascade").length).toBeGreaterThan(profileReads);
	}

	/** The frames of a type sent for one id. */
	function sentFor(hub: FakeHub, type: string, id: string): unknown[] {
		return hub.frames(type).filter((f) => f.channelId === id);
	}

	/** Answer a SPAWN the hub has not answered with an ERROR, as a hub refusing it would. */
	function refuse(hub: FakeHub, spawn: Record<string, unknown> | undefined): void {
		hub.hear({
			type: "ERROR",
			code: "SPAWN_FAILED",
			message: "The shell could not start.",
			hostId: spawn?.hostId,
			requestId: spawn?.requestId,
		});
	}

	/**
	 * Reload the window: what the first one saved is read, the window is unmounted, which ends its
	 * SPAWNs still waiting so nothing of it writes after (a real reload leaves no such writer), and
	 * a new window is mounted over what was read, against a hub holding `setup`.
	 */
	async function reload(setup: WindowSetup = {}): Promise<FakeHub> {
		const storage: Record<string, string> = {};
		for (const key of ["lasterm:layout", PENDING_KEY]) {
			const value = localStorage.getItem(key);
			if (value !== null) storage[key] = value;
		}
		await unmountWindow();
		const next = await mountWindow({ ...setup, storage: { ...storage, ...setup.storage } });
		return next.hub;
	}

	/** A new terminal picked on alpha in an empty pane, its SPAWN left unanswered. */
	async function startingOnAlpha(
		setup: WindowSetup = {},
	): Promise<{ hub: FakeHub; pendingId: string }> {
		const { hub } = await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
			...setup,
		});
		hub.answersSpawns = false;
		await pickInEmptyPane("alpha");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		const [pendingId] = savedLeafIds();
		if (pendingId === undefined) throw new Error("no pending leaf saved");
		return { hub, pendingId };
	}

	const BOTH: WindowSetup = { hosts: [ALPHA, BRAVO] };

	it("does not say the terminal is gone after a reload while its spawn ran", async () => {
		const first = await startingOnAlpha();
		expect(stored()?.[first.pendingId]).toEqual({ hostId: HOST_A, sent: true });

		const hub = await reload();

		await vi.waitFor(() =>
			expect(box()).toEqual({
				lines: [UNCONFIRMED, "If it started, it is listed under alpha."],
				buttons: ["Retry", "Close"],
			}),
		);
		expect(sentFor(hub, "ATTACH", first.pendingId)).toEqual([]);
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("names the spawn's host while another host is in view after a reload", async () => {
		const first = await startingOnAlpha(BOTH);

		const hub = await reload(BOTH);
		await selectHost("bravo");

		await vi.waitFor(() =>
			expect(box().lines).toEqual([UNCONFIRMED, "If it started, it is listed under alpha."]),
		);
		expect(sentFor(hub, "ATTACH", first.pendingId)).toEqual([]);
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("names the spawn's host once the hosts list has it", async () => {
		await startingOnAlpha(BOTH);

		const hub = await reload({ hosts: [BRAVO] });
		await vi.waitFor(() =>
			expect(box().lines).toEqual([UNCONFIRMED, "If it started, it is listed under this host."]),
		);

		hub.hosts = [ALPHA, BRAVO];
		hub.hear({ type: "HOSTS_CHANGED" });
		await vi.waitFor(() =>
			expect(box().lines).toEqual([UNCONFIRMED, "If it started, it is listed under alpha."]),
		);
	});

	it("restores a terminal opened in a new tab from the palette the same way", async () => {
		const { hub: firstHub } = await mountWindow({
			...BOTH,
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		firstHub.answersSpawns = false;
		await runPaletteRow("alpha");
		await vi.waitFor(() => expect(firstHub.frames("SPAWN")).toHaveLength(1));
		const pendingId = savedLeafIds().find((id) => id !== "T1");
		if (pendingId === undefined) throw new Error("no pending leaf saved");

		const hub = await reload({ ...BOTH, channels: [live("T1")] });
		await press("2", { ctrl: true, alt: true, code: "Digit2" });

		await vi.waitFor(() =>
			expect(box().lines).toEqual([UNCONFIRMED, "If it started, it is listed under alpha."]),
		);
		expect(sentFor(hub, "ATTACH", pendingId)).toEqual([]);
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("does not say the terminal is gone after a reload once its spawn failed", async () => {
		const first = await startingOnAlpha();
		refuse(first.hub, first.hub.frames("SPAWN")[0]);
		await settle();
		await vi.waitFor(() =>
			expect(box().lines).toEqual(["SPAWN_FAILED: The shell could not start."]),
		);

		const hub = await reload();

		await vi.waitFor(() =>
			expect(box()).toEqual({
				lines: [UNCONFIRMED, "If it started, it is listed under alpha."],
				buttons: ["Retry", "Close"],
			}),
		);
		expect(sentFor(hub, "ATTACH", first.pendingId)).toEqual([]);
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("starts the terminal on its host when Retry is clicked after a reload", async () => {
		const first = await startingOnAlpha(BOTH);
		const hub = await reload(BOTH);
		await selectHost("bravo");
		hub.answersSpawns = false;

		// Clicked twice, on the button as it was, before the hub answers: one attempt.
		const retry = await boxButton("Retry");
		retry.click();
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		// The box is gone by then; the button as it was still answers a click.
		retry.click();
		await settle();

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		await settle();
		expect(hub.frames("SPAWN")).toHaveLength(1);
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_A });

		// A record without a folder (#1236) starts as before: no directory named.
		expect(hub.frames("SPAWN")[0]).not.toHaveProperty("cwd");
		expect(hub.frames("SPAWN")[0]).not.toHaveProperty("localOnly");

		accept(hub, hub.frames("SPAWN")[0], "R1");
		await vi.waitFor(() => expect(savedLeafIds()).toEqual(["R1"]));
		expect(stored()?.[first.pendingId]).toBeUndefined();
	});

	it("forgets the terminal's start when its pane is closed after a reload", async () => {
		const first = await startingOnAlpha();
		await reload();

		await clickInBox("Close");

		expect(document.querySelector(".vacant-pane")).not.toBeNull();
		expect(stored()?.[first.pendingId]).toBeUndefined();
	});

	it("forgets a recorded start that no pane shows at load", async () => {
		await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: term("P1", "L1") }] },
			storage: {
				[PENDING_KEY]: JSON.stringify({
					P1: { hostId: HOST_A, sent: true },
					P2: { hostId: HOST_A, sent: true },
				}),
			},
		});

		expect(stored()).toEqual({ P1: { hostId: HOST_A, sent: true } });
	});

	it("forgets every recorded start when the saved layout holds no panes", async () => {
		await mountWindow({
			storage: {
				"lasterm:layout": "{}",
				[PENDING_KEY]: JSON.stringify({ P1: { hostId: HOST_A, sent: true } }),
			},
		});

		expect(stored()).toEqual({});
	});

	it("keeps a recorded start whose pane is in a split of a tab not shown", async () => {
		const { hub } = await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "L1") },
					{ id: "TAB2", root: split("vertical", term("T2", "L2"), term("P1", "L3")) },
				],
			},
			storage: { [PENDING_KEY]: JSON.stringify({ P1: { hostId: HOST_A, sent: true } }) },
		});

		expect(stored()).toEqual({ P1: { hostId: HOST_A, sent: true } });
		await press("2", { ctrl: true, alt: true, code: "Digit2" });
		await vi.waitFor(() =>
			expect(box().lines).toEqual([UNCONFIRMED, "If it started, it is listed under alpha."]),
		);
		expect(sentFor(hub, "ATTACH", "P1")).toEqual([]);
	});

	// A window the test closed with its spawn unanswered must leave nothing behind: that spawn's
	// deadline would end it 15 s later, and its store would write its pending spawns into the
	// storage of whichever window is open by then (#1052).
	it("leaves nothing of a closed window's spawn to write into the next window's storage", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		await startingOnAlpha();

		await unmountWindow();
		localStorage.setItem(PENDING_KEY, "the next window's");
		await vi.advanceTimersByTimeAsync(16_000);

		expect(localStorage.getItem(PENDING_KEY)).toBe("the next window's");
	});

	it("keeps no recorded start once the terminal has started", async () => {
		const first = await startingOnAlpha();

		accept(first.hub, first.hub.frames("SPAWN")[0], "R1");
		await vi.waitFor(() => expect(savedLeafIds()).toEqual(["R1"]));

		expect(stored()?.[first.pendingId]).toBeUndefined();
	});

	it.each([
		[
			"success",
			(hub: FakeHub, spawn: Record<string, unknown> | undefined) => accept(hub, spawn, "R1"),
		],
		["an error", refuse],
	])("keeps no recorded start once a closed pane's spawn ends with %s", async (_, answer) => {
		const first = await startingOnAlpha();
		await runPaletteRow("Close Pane");
		expect(savedLeafIds()).toEqual([]);

		answer(first.hub, first.hub.frames("SPAWN")[0]);
		await settle();

		expect(stored()?.[first.pendingId]).toBeUndefined();
	});

	it("keeps one terminal's recorded start when another's is forgotten", async () => {
		const { hub: firstHub } = await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: split("vertical", vacant("V1"), vacant("V2")) }] },
		});
		firstHub.answersSpawns = false;
		const [left, right] = [...document.querySelectorAll(".vacant-pane")];
		await pickInEmptyPane("alpha", left?.parentElement ?? document);
		await pickInEmptyPane("alpha", right?.parentElement ?? document);
		await vi.waitFor(() => expect(firstHub.frames("SPAWN")).toHaveLength(2));
		const [one, other] = savedLeaves();
		if (one === undefined || other === undefined) throw new Error("two pending leaves expected");
		expect(Object.keys(stored() ?? {}).sort()).toEqual([one.channelId, other.channelId].sort());

		// Both refused, then one pane closed by its box's Close: its record goes, the other's stays,
		// held by its pane.
		for (const spawn of firstHub.frames("SPAWN")) refuse(firstHub, spawn);
		await settle();
		const onePane = pane(one.paneId);
		if (onePane === null) throw new Error("no pane for the first pending leaf");
		(await boxButton("Close", onePane)).click();
		await settle();

		expect(Object.keys(stored() ?? {})).toEqual([other.channelId]);
		const hub = await reload();
		await vi.waitFor(() => expect(box().lines[0]).toBe(UNCONFIRMED));
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("keeps the recorded starts of two new terminals opened one after the other", async () => {
		// Their panes wait for the connection, so nothing but their registrations writes the key.
		const { hub } = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		hub.drop();
		hub.dialing = () => new Promise<void>(() => {});

		await runPaletteRow("alpha");
		await runPaletteRow("alpha");
		await vi.waitFor(() => expect(savedLeafIds()).toHaveLength(3));

		expect(hub.frames("SPAWN")).toEqual([]);
		const pending = savedLeafIds().filter((id) => id !== "T1");
		expect(Object.keys(stored() ?? {}).sort()).toEqual(pending.sort());
	});

	it("waits for Retry when the connection comes back after a reload", async () => {
		const first = await startingOnAlpha();
		const hub = await reload();

		await reconnectFully(hub);

		expect(hub.frames("SPAWN")).toEqual([]);
		expect(sentFor(hub, "ATTACH", first.pendingId)).toEqual([]);
		await vi.waitFor(() =>
			expect(box()).toEqual({
				lines: [UNCONFIRMED, "If it started, it is listed under alpha."],
				buttons: ["Retry", "Close"],
			}),
		);
	});

	it("waits for Retry when the connection comes back after a Retry failed", async () => {
		await startingOnAlpha();
		const hub = await reload();
		hub.answersSpawns = false;
		await clickInBox("Retry");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		refuse(hub, hub.frames("SPAWN")[0]);
		await settle();
		await vi.waitFor(() =>
			expect(box().lines).toEqual(["SPAWN_FAILED: The shell could not start."]),
		);

		await reconnectFully(hub);

		expect(hub.frames("SPAWN")).toHaveLength(1);
	});

	it("waits for Retry when the connection comes back after its pane was split", async () => {
		const first = await startingOnAlpha();
		const hub = await reload();

		await runPaletteRow("Split Right");
		await settle();
		await reconnectFully(hub);

		expect(hub.frames("SPAWN")).toEqual([]);
		expect(sentFor(hub, "ATTACH", first.pendingId)).toEqual([]);
	});

	it("keeps the terminal's start when Retry cannot reach the hub, and waits for the next", async () => {
		const first = await startingOnAlpha();
		const hub = await reload();
		hub.drop();
		hub.dialing = () => Promise.reject(new Error("the hub cannot be reached"));

		await clickInBox("Retry");

		expect(hub.frames("SPAWN")).toEqual([]);
		expect(stored()?.[first.pendingId]).toEqual({ hostId: HOST_A, sent: true });
		hub.dialing = null;
		await reconnectFully(hub);
		expect(hub.frames("SPAWN")).toEqual([]);

		await runPaletteRow("Split Right");
		await settle();
		expect(hub.frames("SPAWN")).toEqual([]);
		// The pane mounted over the id shows the attempt's failure, not the restored lines.
		await vi.waitFor(() =>
			expect(box()).toEqual({ lines: ["the hub cannot be reached"], buttons: ["Retry", "Close"] }),
		);
		// The pane mounted over the id after the split waits for a click too.
		await reconnectFully(hub);
		expect(hub.frames("SPAWN")).toEqual([]);

		hub.answersSpawns = false;
		await clickInBox("Retry");
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
	});

	it("sends the spawn once the connection a Retry waits on opens", async () => {
		await startingOnAlpha();
		const hub = await reload();
		hub.drop();
		let open: () => void = () => {};
		hub.dialing = () =>
			new Promise<void>((resolve) => {
				open = resolve;
			});
		hub.answersSpawns = false;

		await clickInBox("Retry");
		expect(hub.frames("SPAWN")).toEqual([]);

		open();
		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_A });
	});

	it("keeps the terminal's start across a failed Retry and another reload", async () => {
		const first = await startingOnAlpha();
		const second = await reload();
		second.answersSpawns = false;
		await clickInBox("Retry");
		await vi.waitFor(() => expect(second.frames("SPAWN")).toHaveLength(1));
		refuse(second, second.frames("SPAWN")[0]);
		await settle();

		const hub = await reload();

		await vi.waitFor(() =>
			expect(box()).toEqual({
				lines: [UNCONFIRMED, "If it started, it is listed under alpha."],
				buttons: ["Retry", "Close"],
			}),
		);
		expect(sentFor(hub, "ATTACH", first.pendingId)).toEqual([]);
	});

	/**
	 * Make `localStorage` refuse the pending spawns' key: the writes numbered in `refused`, counted
	 * from 1, and every removal if `removeToo`.
	 */
	function refuseWrites(refused: number[], removeToo = false): void {
		let writes = 0;
		const setItem = localStorage.setItem.bind(localStorage);
		const writing = vi
			.spyOn(localStorage, "setItem")
			.mockImplementation((key: string, value: string) => {
				if (key === PENDING_KEY && refused.includes(++writes)) {
					throw new DOMException("full", "QuotaExceededError");
				}
				setItem(key, value);
			});
		// Restored with the test, failed or not: the next test's window writes the key too.
		onTestFinished(() => writing.mockRestore());
		if (removeToo) {
			const removing = vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
				throw new DOMException("refused", "SecurityError");
			});
			onTestFinished(() => removing.mockRestore());
		}
	}

	it("starts a new terminal when its start cannot be recorded", async () => {
		const { hub } = await mountWindow({ layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] } });
		refuseWrites([1, 2, 3, 4, 5, 6]);

		await pickInEmptyPane("alpha");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		await vi.waitFor(() => expect(savedLeafIds()[0]?.startsWith("NEW")).toBe(true));
	});

	it("does not say never started when the write saying the spawn went out is refused", async () => {
		const { hub: firstHub } = await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});
		firstHub.answersSpawns = false;
		refuseWrites([2]);
		let atSpawn: ReturnType<typeof stored> | undefined;
		firstHub.onSpawn = () => {
			atSpawn = stored();
		};

		await pickInEmptyPane("alpha");
		await vi.waitFor(() => expect(firstHub.frames("SPAWN")).toHaveLength(1));
		const [pendingId] = savedLeafIds();
		expect(atSpawn?.[pendingId ?? ""]).toBeUndefined();

		vi.restoreAllMocks();
		const hub = await reload();
		// Nothing recorded for it: the pane attaches its id, as before #992, and says nothing of a
		// start.
		await vi.waitFor(() => expect(sentFor(hub, "ATTACH", pendingId ?? "")).toHaveLength(1));
		expect(boxes().flatMap((b) => b.lines)).not.toContain(NEVER_STARTED);
		expect(stored()?.[pendingId ?? ""]).toBeUndefined();
	});

	it("records the start again when a later Retry can write it", async () => {
		const { hub: firstHub } = await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] },
		});
		firstHub.answersSpawns = false;
		refuseWrites([2]);
		await pickInEmptyPane("alpha");
		await vi.waitFor(() => expect(firstHub.frames("SPAWN")).toHaveLength(1));
		const [pendingId] = savedLeafIds();
		expect(stored()?.[pendingId ?? ""]).toBeUndefined();
		refuse(firstHub, firstHub.frames("SPAWN")[0]);
		await settle();

		await clickInBox("Retry");
		await vi.waitFor(() => expect(firstHub.frames("SPAWN")).toHaveLength(2));
		expect(stored()?.[pendingId ?? ""]).toEqual({ hostId: HOST_A, sent: true });

		await reload();
		await vi.waitFor(() => expect(box().lines[0]).toBe(UNCONFIRMED));
	});

	it("removes the whole record when neither write is accepted", async () => {
		const { hub } = await mountWindow({ layout: { tabs: [{ id: "TAB1", root: vacant("V1") }] } });
		hub.answersSpawns = false;
		refuseWrites([2, 3]);
		let atSpawn: string | null | undefined;
		hub.onSpawn = () => {
			atSpawn = localStorage.getItem(PENDING_KEY);
		};

		await pickInEmptyPane("alpha");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(atSpawn).toBeNull();
	});

	it("offers to start a terminal whose spawn never went out", async () => {
		const { hub } = await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: term("P1", "L1") }] },
			storage: { [PENDING_KEY]: JSON.stringify({ P1: { hostId: HOST_A, sent: false } }) },
		});
		await vi.waitFor(() =>
			expect(box()).toEqual({ lines: [NEVER_STARTED], buttons: ["Start", "Close"] }),
		);
		expect(sentFor(hub, "ATTACH", "P1")).toEqual([]);
		expect(hub.frames("SPAWN")).toEqual([]);
		hub.answersSpawns = false;
		let atSpawn: ReturnType<typeof stored> | undefined;
		hub.onSpawn = () => {
			atSpawn = stored();
		};

		await clickInBox("Start");

		await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));
		expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_A });
		expect(atSpawn?.P1).toEqual({ hostId: HOST_A, sent: true });
	});

	it("says never started for a terminal the reload caught before its spawn went out", async () => {
		// Enter on a host in the palette: its pane asks for the connection before its SPAWN, and the
		// reload comes while it waits. (The empty pane's picker connects a host that is not live its
		// own way, without a pending id.)
		const { hub: firstHub } = await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		firstHub.drop();
		firstHub.dialing = () => new Promise<void>(() => {});

		await runPaletteRow("alpha");
		await vi.waitFor(() => expect(savedLeafIds()).toHaveLength(2));
		expect(firstHub.frames("SPAWN")).toEqual([]);

		await reload({ channels: [live("T1")] });
		expect(tabs()).toHaveLength(2);
		await press("2", { ctrl: true, alt: true, code: "Digit2" });
		await vi.waitFor(() =>
			expect(box()).toEqual({ lines: [NEVER_STARTED], buttons: ["Start", "Close"] }),
		);
	});

	it("reads a recorded start whose sent is not a boolean as one that may have gone out", async () => {
		await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: term("P1", "L1") }] },
			storage: { [PENDING_KEY]: JSON.stringify({ P1: { hostId: HOST_A, sent: "no" } }) },
		});

		await vi.waitFor(() =>
			expect(box().lines).toEqual([UNCONFIRMED, "If it started, it is listed under alpha."]),
		);
	});

	it.each([
		["not JSON", "not json"],
		["null", "null"],
		["an array", "[]"],
		["an entry that is a string", JSON.stringify({ P1: "x" })],
		["a host that is a number", JSON.stringify({ P1: { hostId: 42, sent: true } })],
		["an empty host", JSON.stringify({ P1: { hostId: "", sent: true } })],
	])("ignores a recorded start it cannot read: %s", async (_, value) => {
		const { hub } = await mountWindow({
			layout: { tabs: [{ id: "TAB1", root: term("P1", "L1") }] },
			storage: { [PENDING_KEY]: value },
		});

		await vi.waitFor(() => expect(sentFor(hub, "ATTACH", "P1")).toHaveLength(1));
		expect(boxes()).toEqual([]);
	});

	it.each([
		["no layout was saved", undefined],
		["the saved layout cannot be read", "not json"],
	])("keeps the recorded starts when %s", async (_, layout) => {
		const entries = JSON.stringify({ P1: { hostId: HOST_A, sent: true } });
		await mountWindow({
			storage: {
				[PENDING_KEY]: entries,
				...(layout === undefined ? {} : { "lasterm:layout": layout }),
			},
		});

		expect(localStorage.getItem(PENDING_KEY)).toBe(entries);
	});
});

describe("the window wallpaper's fade (#194)", () => {
	// A replaced wallpaper's blob is released once the layer fading it out has
	// gone, timed by the same constant; the layer must fade by it too.
	it("fades each layer by the constant the wallpaper's release is timed by", async () => {
		await mountWindow({
			answers: {
				"GET /api/config/cascade": () =>
					json({
						appearance: DEFAULT_APPEARANCE,
						terminal: {
							resolved: { ...DEFAULT_PROFILE, backgroundMode: "image", wallpaper: "a.png" },
						},
					}),
			},
		});

		const layer = await vi.waitFor(() => {
			const found = document.querySelector<HTMLElement>(".window-wallpaper__bg");
			if (found === null) throw new Error("no wallpaper layer yet");
			return found;
		});
		expect(layer.style.transitionDuration).toBe(`${WALLPAPER_FADE_MS}ms`);
	});
});

describe("keeping the agent left on a host, from its menu (#701)", () => {
	const LEFT: HostRow = {
		id: "01HZZZZZZZZZZZZZZZZZZZZK01",
		label: "kilo",
		type: "ssh",
		os: "linux",
		ssh_remote_daemon: false,
	};

	it("posts connect with daemon_only and this window's id", async () => {
		const { hub } = await mountWindow({ hosts: [ALPHA, LEFT] });
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${LEFT.id}"]`));
		await click("Keep the agent left here and connect");
		expect(
			hub.rest.filter((c) => c.method === "POST" && c.path === `/api/hosts/${LEFT.id}/connect`),
		).toEqual([expect.objectContaining({ body: { daemon_only: true, client_id: CLIENT_HERE } })]);
	});
});

it("opens SSH ports for the host that owns the menu", async () => {
	const root = `/api/hosts/${BRAVO.id}/ssh-ports`;
	const row = {
		id: "rule",
		enabled: true,
		local_port: 5522,
		remote_host: "localhost",
		remote_port: 8080,
		status: "listening",
	};
	const { hub } = await mountWindow({
		hosts: [ALPHA, BRAVO],
		answers: {
			[`GET ${root}`]: () => json([row]),
			[`POST ${root}/rule/test`]: () =>
				json({
					result: "failed",
					diagnostic: "destination_failed",
					checked_at: "2026-12-01T10:00:00Z",
				}),
		},
	});
	useHostsStore().selectHost(ALPHA.id);
	await settle();
	const searchShortcut = vi.fn();
	const backgroundSearch = (event: KeyboardEvent) => {
		if (event.altKey && event.key === "r") searchShortcut();
	};
	document.addEventListener("keydown", backgroundSearch);
	onTestFinished(() => document.removeEventListener("keydown", backgroundSearch));
	await press("r", { alt: true }, document.body);
	expect(searchShortcut).toHaveBeenCalledTimes(1);
	const badge = document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${BRAVO.id}"]`);
	await rightClick(badge);
	await click("SSH Ports…");
	expect(dialogs()).toContain("SSH Ports · bravo");
	expect(document.activeElement).toBe(document.querySelector(".ports-add"));
	await press("Escape");
	expect(dialogs()).not.toContain("SSH Ports · bravo");
	expect(document.activeElement).toBe(badge);
	await rightClick(badge);
	await click("SSH Ports…");
	expect(useHostsStore().selectedHostId).toBe(ALPHA.id);
	expect(document.querySelector(".ports-list")?.textContent).toContain("127.0.0.1:5522");
	expect(document.querySelector(".ports-list")?.textContent).toContain("localhost:8080");
	await click("Test connection");
	expect(document.querySelector(".ports-result")?.textContent).toContain(
		"Destination connection failed",
	);
	expect(document.querySelector("[data-status='listening']")).not.toBeNull();
	const before = hub.sent.filter((msg) => msg.type === "SPAWN").length;
	await press("1", { ctrl: true, shift: true, code: "Digit1" }, document.body);
	expect(hub.sent.filter((msg) => msg.type === "SPAWN")).toHaveLength(before);
	await press("r", { alt: true });
	await press("r", { alt: true }, document.body);
	expect(searchShortcut).toHaveBeenCalledTimes(1);
	hub.hear({
		type: "AUTH_PROMPT",
		hostId: ALPHA.id,
		promptType: "password",
		message: "Password for another connection",
		promptId: "ssh-password",
		deliveryEpoch: 1,
	});
	await settle();
	const password = document.querySelector<HTMLInputElement>('.apd-card input[type="password"]');
	expect(password).not.toBeNull();
	expect(document.activeElement).toBe(password);
	if (!password) throw new Error("Missing SSH password prompt.");
	const submit = button("Submit");
	expect(submit).toBeDefined();
	expect((await press("Tab", { shift: true })).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(submit);
	expect((await press("Tab")).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(password);
	password.value = "fixture-password";
	password.dispatchEvent(new Event("input", { bubbles: true }));
	await press("Enter");
	expect(hub.frames("AUTH_PROMPT_RESPONSE")).toEqual([
		{
			type: "AUTH_PROMPT_RESPONSE",
			hostId: ALPHA.id,
			promptId: "ssh-password",
			deliveryEpoch: 1,
			secret: "fixture-password",
			rememberSession: false,
		},
	]);
	expect(dialogs()).toContain("SSH Ports · bravo");
	await click("Close", document.querySelector(".ports-dialog") ?? document);
	expect(document.activeElement).toBe(badge);
});

it("gives the keyboard to the terminal in front when SSH Ports closes with its host gone", async () => {
	await mountWindow({
		hosts: [ALPHA, BRAVO],
		answers: { [`GET /api/hosts/${BRAVO.id}/ssh-ports`]: () => json([]) },
	});
	await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${BRAVO.id}"]`));
	await click("SSH Ports…");
	expect(dialogs()).toContain("SSH Ports · bravo");
	const hostsStore = useHostsStore();
	hostsStore.hosts = hostsStore.hosts.filter(({ id }) => id !== BRAVO.id);
	await settle();
	expect(dialogs()).not.toContain("SSH Ports · bravo");
	expect(document.activeElement?.closest(".terminal-pane")).not.toBeNull();
});

it("closes a host's menu when a password prompt takes the keyboard", async () => {
	const { hub } = await mountWindow({
		hosts: [ALPHA, BRAVO],
	});
	const badge = document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${BRAVO.id}"]`);
	await rightClick(badge);
	hub.hear({
		type: "AUTH_PROMPT",
		hostId: BRAVO.id,
		promptType: "password",
		message: "Password for bravo",
		promptId: "ssh-password",
		deliveryEpoch: 1,
	});
	await settle();
	const password = document.querySelector('.apd-card input[type="password"]');
	expect(password).not.toBeNull();
	expect(document.activeElement).toBe(password);

	expect(document.querySelector(".ctx-menu")).toBeNull();
	await press("Tab", {}, document.body);
	expect(document.activeElement).toBe(password);
});

it("keeps the host-key decision above a standalone password prompt and restores its keyboard", async () => {
	const { hub } = await mountWindow({ hosts: [ALPHA, BRAVO] });
	hub.hear({
		type: "AUTH_PROMPT",
		hostId: BRAVO.id,
		promptType: "password",
		message: "Password for bravo",
		promptId: "standalone-password",
		deliveryEpoch: 1,
	});
	await settle();
	const password = document.querySelector<HTMLElement>('.apd-card input[type="password"]');
	expect(password).not.toBeNull();
	expect(document.activeElement).toBe(password);

	hub.hear({
		type: "HOST_VERIFY",
		hostId: ALPHA.id,
		fingerprint: "SHA256:standalone-key",
		algorithm: "ssh-ed25519",
		promptId: "standalone-key",
		firstConnect: true,
	});
	await settle();
	expect(document.activeElement).toBe(button("Reject"));
	expect(password?.closest(".apd-card")?.parentElement?.inert).toBe(true);
	expect((await press("Tab", {}, document.body)).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(button("SHA256:standalone-key"));
	await press("Enter", {}, password);
	expect(hub.frames("AUTH_PROMPT_RESPONSE")).toEqual([]);
	await press("Enter", {}, button("Reject"));
	await click("Reject");
	expect(hub.frames("HOST_VERIFY_RESPONSE")).toEqual([
		{
			type: "HOST_VERIFY_RESPONSE",
			hostId: ALPHA.id,
			action: "reject",
			promptId: "standalone-key",
		},
	]);
	expect(document.activeElement).toBe(password);
	expect((await press("Enter", { repeat: true })).defaultPrevented).toBe(true);
	expect(hub.frames("AUTH_PROMPT_RESPONSE")).toEqual([]);
	expect((await press("Tab", { shift: true })).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(button("Submit"));
});

it("blocks a held Enter until release when submitting closes the last prompt", async () => {
	const { hub } = await mountWindow({ hosts: [BRAVO] });
	hub.hear({
		type: "AUTH_PROMPT",
		hostId: BRAVO.id,
		promptType: "password",
		message: "Password for bravo",
		promptId: "last-password",
		deliveryEpoch: 1,
	});
	await settle();
	await press("Enter");
	expect(dialogs()).toEqual([]);
	expect(hub.frames("AUTH_PROMPT_RESPONSE")).toHaveLength(1);
	expect((await press("Enter", { repeat: true }, document.body)).defaultPrevented).toBe(true);

	document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
	expect((await press("Enter", {}, document.body)).defaultPrevented).toBe(false);
});

it("gives the keyboard to the host-key decision that covers SSH Ports", async () => {
	const { hub } = await mountWindow({
		hosts: [ALPHA, BRAVO],
		answers: { [`GET /api/hosts/${BRAVO.id}/ssh-ports`]: () => json([]) },
	});
	const badge = document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${BRAVO.id}"]`);
	await rightClick(badge);
	await click("SSH Ports…");
	const add = button("Add port");
	expect(document.activeElement).toBe(add);
	hub.hear({
		type: "HOST_VERIFY",
		hostId: ALPHA.id,
		fingerprint: "SHA256:test",
		algorithm: "ssh-ed25519",
		promptId: "ssh-host-key",
		firstConnect: true,
	});
	await settle();
	const reject = button("Reject");
	const trust = button("Trust Permanently");
	const fingerprint = button("SHA256:test");
	expect(document.activeElement).toBe(reject);
	await press("/", { ctrl: true });
	expect(document.querySelector(".shortcuts-dialog")).toBeNull();
	expect(document.activeElement).toBe(reject);
	const backgroundKey = vi.fn();
	document.addEventListener("keydown", backgroundKey);
	onTestFinished(() => document.removeEventListener("keydown", backgroundKey));
	await press("r", { alt: true });
	expect(backgroundKey).not.toHaveBeenCalled();
	expect((await press("Tab", {}, document.body)).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(fingerprint);
	expect((await press("Tab", { shift: true })).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(trust);
	expect((await press("Tab")).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(fingerprint);
	hub.hear({
		type: "HOST_VERIFY",
		hostId: BRAVO.id,
		fingerprint: "SHA256:other",
		algorithm: "ssh-ed25519",
		promptId: "ssh-host-key-other",
		firstConnect: true,
	});
	await click("Reject");
	expect(document.activeElement).toBe(button("Reject"));
	expect(hub.frames("HOST_VERIFY_RESPONSE")).toHaveLength(1);
	expect((await press("Enter", { repeat: true })).defaultPrevented).toBe(true);
	expect(hub.frames("HOST_VERIFY_RESPONSE")).toHaveLength(1);
	await click("Reject");
	expect(document.activeElement).toBe(add);
	expect((await press("Enter", { repeat: true })).defaultPrevented).toBe(true);
	expect((await press("Enter")).defaultPrevented).toBe(false);
});

it.each([
	{
		title: "Verify Remote Agent",
		selector: ".abv-card",
		decision: "Reject",
		message: {
			type: "AGENT_BINARY_VERIFY",
			hostId: ALPHA.id,
			hostname: "alpha",
			promptId: "verify-agent",
			remotePath: "/tmp/lasterm-agent",
			remoteSha256: "abc123",
			os: "linux",
			arch: "x64",
			mismatch: false,
		} as const,
	},
	{
		title: "Agent binary not available",
		selector: ".adf-card",
		decision: "Close",
		message: {
			type: "ERROR",
			code: "AGENT_NOT_AVAILABLE",
			message: "Agent binary not available",
			hostId: ALPHA.id,
		} as const,
	},
])(
	"gives $title the keyboard while it covers SSH Ports",
	async ({ title, selector, decision, message }) => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			answers: { [`GET /api/hosts/${BRAVO.id}/ssh-ports`]: () => json([]) },
		});
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${BRAVO.id}"]`));
		await click("SSH Ports…");
		hub.hear(message);
		await settle();
		expect(dialogs()).toContain(title);
		const dialog = document.querySelector(selector);
		if (dialog === null) throw new Error(`Missing ${title} dialog.`);
		expect(document.activeElement).toBe(button(decision, dialog));
		await click(decision, dialog);
		expect(document.activeElement).toBe(button("Add port"));
	},
);

it("keeps a native close request pending while the SSH password prompt has focus", async () => {
	const listeners = new Map<string, tauriEvent.EventCallback<unknown>>();
	const listen = vi.mocked(tauriEvent.listen).mockImplementation(async (event, handler) => {
		listeners.set(event, handler);
		return () => listeners.delete(event);
	});
	const invoke = vi.mocked(tauriCore.invoke).mockResolvedValue(undefined);
	onTestFinished(() => {
		listen.mockReset();
		invoke.mockReset();
	});
	const { hub } = await mountWindow({
		hosts: [ALPHA, BRAVO],
		answers: { [`GET /api/hosts/${BRAVO.id}/ssh-ports`]: () => json([]) },
	});
	const badge = document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${BRAVO.id}"]`);
	await rightClick(badge);
	await click("SSH Ports…");
	const ports = document.querySelector(".ports-dialog");
	if (!ports) throw new Error("Missing SSH Ports dialog.");
	await click("Add port", ports);
	const portsControl = [...ports.querySelectorAll("label")]
		.find((label) => label.textContent?.trim() === "Local port")
		?.querySelector("input");
	if (!portsControl) throw new Error("Missing SSH Ports local port field.");
	portsControl.value = "5523";
	portsControl.dispatchEvent(new Event("input", { bubbles: true }));
	const requestClose = listeners.get("desktop-close-requested");
	if (!requestClose) throw new Error("Missing native close listener.");
	const closeDialog = () => document.querySelector(".close-dialog");

	portsControl.focus();
	requestClose({ event: "desktop-close-requested", id: 0, payload: { attemptId: 40 } });
	await settle();
	const closeCancel = () => closeDialog()?.querySelector(".close-cancel");
	expect(closeCancel()).toBeDefined();
	expect(document.activeElement).toBe(closeCancel());
	const quit = button("Quit completely");
	expect(quit).toBeDefined();
	const first = closeDialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
	first?.focus();
	expect((await press("Tab", { shift: true })).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(quit);
	expect((await press("Tab")).defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(first);
	await press("Escape");
	expect(invoke).toHaveBeenCalledWith("cancel_desktop_close", { attemptId: 40 });
	expect(document.activeElement).toBe(portsControl);

	const askForPassword = (promptId: string) =>
		hub.hear({
			type: "AUTH_PROMPT",
			hostId: BRAVO.id,
			promptType: "password",
			message: "Password for bravo",
			promptId,
			deliveryEpoch: 1,
		});
	askForPassword("ssh-password");
	await settle();
	const password = document.querySelector('.apd-card input[type="password"]');
	expect(password).not.toBeNull();
	expect(document.activeElement).toBe(password);
	await press("Tab", { shift: true });
	expect(document.activeElement).toBe(button("Submit"));

	requestClose({ event: "desktop-close-requested", id: 0, payload: { attemptId: 41 } });
	await settle();
	expect(invoke).toHaveBeenCalledWith("acknowledge_desktop_close", { attemptId: 41 });
	expect(document.activeElement).toBe(button("Submit"));
	expect(closeDialog()).toBeNull();

	await press("Escape");
	expect(hub.frames("AUTH_PROMPT_RESPONSE")).toEqual([
		{
			type: "AUTH_PROMPT_RESPONSE",
			hostId: BRAVO.id,
			promptId: "ssh-password",
			deliveryEpoch: 1,
			secret: null,
			rememberSession: false,
		},
	]);
	expect(closeCancel()).toBeDefined();
	expect(document.activeElement).toBe(closeCancel());
	await press("Escape");
	expect(invoke).toHaveBeenCalledWith("cancel_desktop_close", { attemptId: 41 });
	expect(closeDialog()).toBeNull();
	expect(document.activeElement).toBe(portsControl);

	requestClose({ event: "desktop-close-requested", id: 0, payload: { attemptId: 42 } });
	await settle();
	expect(closeCancel()).toBeDefined();
	expect(document.activeElement).toBe(closeCancel());
	const rememberChoice = () =>
		closeDialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
	const remember = rememberChoice();
	if (!remember) throw new Error("Missing Remember this choice checkbox.");
	remember.click();
	expect(remember.checked).toBe(true);
	askForPassword("another-ssh-password");
	await settle();
	const nextPassword = document.querySelector<HTMLInputElement>('.apd-card input[type="password"]');
	if (!nextPassword) throw new Error("Missing SSH password prompt.");
	expect(document.activeElement).toBe(nextPassword);
	expect(closeDialog()).toBeNull();
	nextPassword.value = "fixture-password";
	nextPassword.dispatchEvent(new Event("input", { bubbles: true }));

	hub.hear({
		type: "HOST_VERIFY",
		hostId: ALPHA.id,
		fingerprint: "SHA256:test",
		algorithm: "ssh-ed25519",
		promptId: "ssh-host-key",
		firstConnect: true,
	});
	await settle();
	expect(nextPassword.closest(".apd-card")?.parentElement?.inert).toBe(true);
	const responses = hub.frames("AUTH_PROMPT_RESPONSE").length;
	// An Enter that was targeted at the password before the key warning arrived must not submit it.
	await press("Enter", {}, nextPassword);
	expect(hub.frames("AUTH_PROMPT_RESPONSE")).toHaveLength(responses);
	expect(document.activeElement).toBe(button("Reject"));
	expect(dialogs()).toContain("First SSH Connection");
	expect(closeDialog()).toBeNull();
	await click("Reject");
	expect(hub.frames("HOST_VERIFY_RESPONSE")).toEqual([
		{
			type: "HOST_VERIFY_RESPONSE",
			hostId: ALPHA.id,
			action: "reject",
			promptId: "ssh-host-key",
		},
	]);
	expect(document.activeElement).toBe(nextPassword);
	expect(nextPassword.value).toBe("fixture-password");
	expect(closeDialog()).toBeNull();
	await press("Escape");
	expect(closeCancel()).toBeDefined();
	expect(document.activeElement).toBe(closeCancel());
	expect(rememberChoice()?.checked).toBe(true);
	await press("Escape");
	expect(invoke).toHaveBeenCalledWith("cancel_desktop_close", { attemptId: 42 });
	expect(document.activeElement).toBe(portsControl);
	expect(portsControl.value).toBe("5523");

	requestClose({ event: "desktop-close-requested", id: 0, payload: { attemptId: 43 } });
	await settle();
	const newRemember = rememberChoice();
	if (!newRemember) throw new Error("Missing Remember this choice checkbox.");
	expect(newRemember.checked).toBe(false);
	newRemember.click();
	await settle();
	await click("Minimize to tray");
	expect(invoke).toHaveBeenCalledWith("answer_desktop_close", {
		attemptId: 43,
		action: "tray",
		remember: true,
	});

	askForPassword("covering-ssh-password");
	requestClose({ event: "desktop-close-requested", id: 0, payload: { attemptId: 44 } });
	await settle();
	expect(invoke).toHaveBeenCalledWith("acknowledge_desktop_close", { attemptId: 44 });
	expect(closeDialog()).toBeNull();
	const expire = listeners.get("desktop-close-expired");
	if (!expire) throw new Error("Missing native close expiry listener.");
	expire({ event: "desktop-close-expired", id: 0, payload: { attemptId: 44 } });
	await settle();
	await press("Escape");
	expect(closeDialog()).toBeNull();
	expect(document.activeElement).toBe(portsControl);

	await click("Close", ports);
	askForPassword("password-beneath-expired-close");
	hub.hear({
		type: "HOST_VERIFY",
		hostId: ALPHA.id,
		fingerprint: "SHA256:before-expiry",
		algorithm: "ssh-ed25519",
		promptId: "ssh-key-before-expiry",
		firstConnect: true,
	});
	requestClose({ event: "desktop-close-requested", id: 0, payload: { attemptId: 45 } });
	await settle();
	const waitingPassword = document.querySelector<HTMLElement>('.apd-card input[type="password"]');
	expect(waitingPassword).not.toBeNull();
	expect(document.activeElement).toBe(button("Reject"));
	expire({ event: "desktop-close-expired", id: 0, payload: { attemptId: 45 } });
	await settle();
	expect(document.activeElement).toBe(button("Reject"));
	await click("Reject");
	expect(document.activeElement).toBe(waitingPassword);
	await press("Escape");
	expect(closeDialog()).toBeNull();

	await rightClick(badge);
	await click("SSH Ports…");
	const hubExit = listeners.get("hub-exited");
	if (!hubExit) throw new Error("Missing native hub exit listener.");
	hubExit({ event: "hub-exited", id: 0, payload: { code: 1 } });
	await settle();
	expect(document.activeElement).toBe(button("Restart the hub"));
});

it("asks the user to correct an unusable SSH route before reconnecting its ports", async () => {
	const root = `/api/hosts/${BRAVO.id}/ssh-ports`;
	const chainedHost = { ...BRAVO, ssh_proxy_spec: "first.example,second.example" };
	await mountWindow({
		hosts: [ALPHA, chainedHost],
		answers: {
			[`GET ${root}`]: () =>
				json([
					{
						id: "rule",
						enabled: true,
						local_port: 5522,
						remote_host: "localhost",
						remote_port: 8080,
						status: "reconnect_required",
					},
				]),
		},
	});
	const badge = document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${BRAVO.id}"]`);
	await rightClick(badge);
	await click("SSH Ports…");
	expect(document.querySelector(".ports-warning")?.textContent).toContain(
		"Choose a working SSH bastion",
	);
});

describe("updating an older agent, from the host's menu (#1185)", () => {
	const PI: HostRow = {
		id: "01HZZZZZZZZZZZZZZZZZZZZP01",
		label: "pi",
		type: "ssh",
		os: "linux",
		ssh_remote_daemon: true,
	};
	const REPLACE = `POST /api/hosts/${PI.id}/agent/replace`;
	const replaces = (hub: FakeHub) =>
		hub.rest.filter((c) => c.method === "POST" && c.path === `/api/hosts/${PI.id}/agent/replace`);
	const toasts = () =>
		[...document.querySelectorAll(".toast-item")].map((el) => [
			[...el.classList].find((name) => name.startsWith("toast-item--")),
			el.querySelector(".toast-text")?.textContent?.trim(),
		]);

	async function openUpdateAgent(): Promise<FakeHub> {
		const { hub } = await mountWindow({ hosts: [ALPHA, PI] });
		useHostsStore().rememberOutdatedAgent(PI.id, { running: "0.15.2", expected: "0.22.1" });
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${PI.id}"]`));
		await click("Update agent…");
		return hub;
	}

	it("asks first, naming the host and its terminals, and sends nothing on Cancel", async () => {
		const hub = await openUpdateAgent();
		expect(document.querySelector(".confirm-dialog h2")?.textContent).toBe(
			"Update the agent on pi?",
		);
		expect(document.querySelector(".confirm-message")?.textContent).toBe(
			"pi is served by agent 0.15.2; this Lasterm carries 0.22.1. Updating stops that agent and ends every terminal it is holding.",
		);

		await click("Cancel");

		expect(replaces(hub)).toEqual([]);
	});

	// The window's shortcuts wait behind the question (#1220).
	it("opens a usable shortcuts overlay above the question and closes no pane behind it", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, PI],
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		useHostsStore().rememberOutdatedAgent(PI.id, { running: "0.15.2", expected: "0.22.1" });
		await rightClick(document.querySelector(`.badge-wrapper[data-host-id="${PI.id}"]`));
		await click("Update agent…");
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");

		const event = await press("W", { ctrl: true, shift: true });
		expect(event.defaultPrevented).toBe(true);
		expect(panesShown()).toEqual(["P1", "P2"]);
		expect(asking()).toBe(true);

		await press("/", { ctrl: true });
		const overlay = document.querySelector(".shortcuts-dialog")?.parentElement;
		const confirmation = document.querySelector(".confirm-dialog")?.parentElement;
		if (!overlay || !confirmation) throw new Error("both dialogs must be open");
		expect(document.activeElement?.closest(".shortcuts-dialog")).not.toBeNull();
		expect(Number(getComputedStyle(overlay).zIndex)).toBeGreaterThan(
			Number(getComputedStyle(confirmation).zIndex),
		);

		await press("Escape");
		expect(asking()).toBe(true);
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		expect(panesShown()).toEqual(["P1", "P2"]);

		await click("Cancel");
		expect(asking()).toBe(false);
		expect(replaces(hub)).toEqual([]);
	});

	it("puts the keyboard on Cancel, and Escape cancels, sending nothing (#1189)", async () => {
		const hub = await openUpdateAgent();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		expect(document.querySelector(".confirm-dialog")?.getAttribute("aria-modal")).toBe("true");

		await press("Escape");

		expect(asking()).toBe(false);
		expect(replaces(hub)).toEqual([]);
	});

	it("posts the replacement once confirmed, and says what the hub answered", async () => {
		const hub = await openUpdateAgent();
		hub.answers.set(REPLACE, () => json({ replaced: true, message: "The agent was replaced." }));

		await click("Update agent");

		expect(replaces(hub)).toEqual([
			expect.objectContaining({ body: { force: false, stop_transfers: false } }),
		]);
		expect(toasts()).toEqual([["toast-item--info", "The agent was replaced."]]);
	});

	it("shows a refusal of the hub as an error", async () => {
		const hub = await openUpdateAgent();
		hub.answers.set(REPLACE, () =>
			json({ error: { code: "AGENT_NOT_REPLACED", message: "The agent is busy." } }, 409),
		);

		await click("Update agent");

		expect(toasts()).toEqual([["toast-item--error", "The agent is busy."]]);
	});
});

// A paste of several lines waiting on its card holds the pane's keyboard
// (#1015): coming back to the pane gives it to the card, not to the terminal
// behind it, where Tab and Escape would reach the program.
describe("a paste waiting on its card keeps the pane's keyboard (#1015)", () => {
	it("gives the keyboard to the card when its tab is shown again", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
		});
		focusPane("P1");
		const textarea = pane("P1")?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
		const event = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "clipboardData", { value: { getData: () => "a\nb" } });
		textarea?.dispatchEvent(event);
		await vi.waitFor(() => expect(pane("P1")?.querySelector(".paste-confirm")).not.toBeNull());

		await press("Tab", { ctrl: true });
		expect(paneWithKeyboard()).toBe("P2");
		await press("Tab", { ctrl: true });

		await vi.waitFor(() =>
			expect(document.activeElement).toBe(pane("P1")?.querySelector(".paste-confirm")),
		);
	});

	// Within one tab no pane is selected again, so only the window's own choice of
	// where a pane's keyboard goes can find the card.
	it("gives the keyboard to the card when focus moves back to its pane", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2")],
			layout: {
				tabs: [{ id: "TAB1", root: split("vertical", term("T1", "P1"), term("T2", "P2")) }],
			},
		});
		focusPane("P1");
		const textarea = pane("P1")?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
		const event = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "clipboardData", { value: { getData: () => "a\nb" } });
		textarea?.dispatchEvent(event);
		await vi.waitFor(() => expect(pane("P1")?.querySelector(".paste-confirm")).not.toBeNull());

		focusPane("P2");
		await press("ArrowLeft", { alt: true, code: "ArrowLeft" });

		expect(document.activeElement).toBe(pane("P1")?.querySelector(".paste-confirm"));
	});
});

it.each(["live event", "reconnect snapshot"] as const)(
	"keeps a split with saved output after a %s when Close removes normally ended tabs",
	async (source) => {
		const { hub } = await mountWindow({
			hosts: [BRAVO],
			ui: { onChannelDead: "close" },
			channels: [live("OLD", HOST_B), live("SIBLING", HOST_B), live("CONTROL", HOST_B)],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", term("OLD", "P1"), term("SIBLING", "P2")) },
					{ id: "TAB2", root: term("CONTROL", "P3") },
				],
			},
		});
		expect(tabs().map((tab) => tab.label)).toEqual(["OLD", "CONTROL"]);
		hub.hear({ type: "CHANNEL_STATE", channelId: "CONTROL", sessionId: "SESSION", status: "dead" });
		await settle();
		expect(tabs().map((tab) => tab.label)).toEqual(["OLD"]);

		const archive = {
			channelId: "OLD",
			sessionId: "SESSION",
			status: "dead",
			endReason: "ssh_daemon_detached",
		};
		if (source === "reconnect snapshot") {
			let release!: () => void;
			const staleResponse = new Promise<void>((resolve) => {
				release = resolve;
			});
			const fetching = vi.fn(async () => {
				await staleResponse;
				return undefined;
			});
			hub.answers.set("GET /api/channels", fetching);
			hub.drop();
			const reconnect = hub.reconnect();
			try {
				await vi.waitFor(() => expect(fetching).toHaveBeenCalled());
				hub.hear({
					type: "STATE_SYNC",
					sessions: [{ hostId: HOST_B, sessionId: "SESSION", status: "active" }],
					channels: [
						archive,
						{ channelId: "SIBLING", sessionId: "SESSION", status: "live" },
						{ channelId: "CONTROL", sessionId: "SESSION", status: "dead" },
					],
				});
				await settle();
				expect(tabs().map((tab) => tab.label)).toEqual(["OLD"]);
			} finally {
				release();
				await reconnect;
			}
		} else {
			hub.hear({ type: "CHANNEL_STATE", ...archive });
			await settle();
		}
		hub.hear({ type: "CHANNEL_STATE", channelId: "SIBLING", sessionId: "SESSION", status: "dead" });
		await settle();
		expect(tabs().map((tab) => tab.label)).toEqual(["OLD"]);
		expect(pane("P1")).not.toBeNull();
		expect(pane("P2")).not.toBeNull();

		document
			.querySelector('.channel-item[data-channel-id="OLD"]')
			?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
		await settle();
		const items = [...document.querySelectorAll(".channel-context-menu button")].map((item) =>
			item.textContent?.trim(),
		);
		expect(items).toContain("Delete");
		expect(items).not.toContain("Restart");
		expect(items).not.toContain("Configure Command");
	},
);

it("reads the channel-death preference again after reconnect", async () => {
	const { hub } = await oneTerminal({ ui: { onChannelDead: "close" } });
	expect(tabs().map(({ label }) => label)).toEqual(["T1"]);
	hub.drop();
	hub.ui.onChannelDead = "readonly";
	await hub.reconnect();
	await settle();
	hub.hear({ type: "CHANNEL_STATE", channelId: "T1", sessionId: "SESSION", status: "dead" });
	await settle();
	expect(tabs().map(({ label }) => label)).toEqual(["T1"]);
});

// "Delete all dead channels" closes a tab once the hub has deleted every terminal it shows: the
// ids its answer names, not the ones the window saw ended before asking (#1117).
describe("deleting every ended terminal from the sidebar", () => {
	const question = () => document.querySelector<HTMLElement>(".confirm-dialog");
	const answer = (words: string) => click(words, question() ?? document);
	const clearAll = async () => {
		await click("Delete all dead channels");
		await answer("Delete");
	};
	const said = () => [
		question()?.querySelector("h2, h3")?.textContent?.trim(),
		question()?.querySelector(".confirm-message")?.textContent?.trim(),
	];
	const state = (channelId: string, status: string, endId?: string) => ({
		type: "CHANNEL_STATE",
		channelId,
		sessionId: "SESSION",
		status,
		...(endId !== undefined && { endId }),
	});

	// Wrong implementation: the delete sent on the click, as before (#1479).
	it.each([
		["one", [ended("T1")], "Delete 1 ended terminal?", "Its history will be lost for good."],
		[
			"several",
			[ended("T1"), ended("T2")],
			"Delete 2 ended terminals?",
			"Their history will be lost for good.",
		],
	])("asks first, for %s, and Cancel deletes nothing", async (_, dead, title, message) => {
		const { hub } = await mountWindow({ channels: [...dead, live("T3")] });

		await click("Delete all dead channels");

		expect(said()).toEqual([title, message]);
		expect(
			[...(question()?.querySelectorAll("button") ?? [])].map((b) => b.textContent?.trim()),
		).toEqual(["Cancel", "Delete"]);
		expect(question()?.querySelector(".app-button--danger")?.textContent?.trim()).toBe("Delete");
		await answer("Cancel");
		await settle();
		expect(question()).toBeNull();
		expect(deleted(hub)).toEqual([]);
		expect(listed("T1")).toBe(true);
	});

	// Wrong implementations: the ended terminals looked up again on Delete (T4 goes); every
	// counted one sent (T1 or T2 goes, restarted meanwhile); their state alone read again (T2
	// goes: it ran since the question, and ended once more); the end left out of the request (the
	// hub cannot tell a restart this window did not hear of).
	it("deletes the terminals counted, not one restarted nor one ended while it asks", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), ended("T2"), ended("T3"), live("T4")],
		});
		hub.hear(state("T2", "dead", "END1"));
		hub.hear(state("T3", "dead", "END0"));
		await settle();
		await click("Delete all dead channels");
		expect(said()[0]).toBe("Delete 3 ended terminals?");

		hub.hear(state("T1", "live"));
		hub.hear(state("T2", "live"));
		hub.hear(state("T2", "dead", "END2"));
		hub.hear(state("T4", "dead", "END3"));
		await settle();
		await answer("Delete");

		await vi.waitFor(() => expect(listed("T3")).toBe(false));
		expect(deleted(hub)).toEqual(["T3"]);
		expect(hub.rest.find((c) => c.path === "/api/channels/dead/named")?.body).toEqual({
			channels: [{ id: "T3", end_id: "END0" }],
		});
		expect(["T1", "T2", "T4"].map(listed)).toEqual([true, true, true]);
	});

	// T1 may have run and ended again unheard, and this window knows no end of it to give the hub,
	// which can check T2's. Wrong implementation: both sent.
	it("keeps a terminal of no known end when the connection was cut while it asks", async () => {
		const { hub } = await mountWindow({ channels: [ended("T1"), ended("T2"), live("T3")] });
		hub.hear(state("T2", "dead", "END2"));
		await settle();
		await click("Delete all dead channels");

		hub.drop();
		await hub.reconnect();
		await settle();
		await answer("Delete");

		await vi.waitFor(() => expect(listed("T2")).toBe(false));
		expect(hub.rest.find((c) => c.path === "/api/channels/dead/named")?.body).toEqual({
			channels: [{ id: "T2", end_id: "END2" }],
		});
		expect(listed("T1")).toBe(true);
	});

	// Wrong implementation: "Delete" sent although nothing is left of what was counted.
	it("asks the hub nothing when every terminal counted was restarted", async () => {
		const { hub } = await mountWindow({ channels: [ended("T1"), live("T3")] });
		await click("Delete all dead channels");
		hub.hear(state("T1", "live"));
		await settle();

		await answer("Delete");
		await settle();

		expect(deleted(hub)).toEqual([]);
		expect(listed("T1")).toBe(true);
	});

	// Wrong implementations: a group's entry deletes on the click; or takes every group's.
	it("asks the same for a group, and deletes its own", async () => {
		const { hub } = await mountWindow({
			channels: [{ ...ended("T1"), group: "OPS" }, ended("T2"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
			answers: {
				"GET /api/groups": () =>
					json([{ id: "OPS", host_id: HOST_A, name: "ops", sort_order: 0, collapsed: 0 }]),
			},
		});

		await rightClick(document.querySelector(".group-header"));
		await click("Clean Up Dead Terminals");
		expect(said()).toEqual(["Delete 1 ended terminal?", "Its history will be lost for good."]);
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		expect(deleted(hub)).toEqual([]);
		await answer("Delete");

		await vi.waitFor(() => expect(tabs().map((tab) => tab.label)).toEqual(["T3"]));
		expect(deleted(hub)).toEqual(["T1"]);
		expect(listed("T2")).toBe(true);
	});

	// Wrong implementation: the terminals of no group looked up under the group's own key (none).
	it("asks the same for General, and deletes only those of no group", async () => {
		const { hub } = await mountWindow({
			channels: [{ ...ended("T1"), group: "OPS" }, ended("T2"), ended("T4"), live("T3")],
			answers: {
				"GET /api/groups": () =>
					json([{ id: "OPS", host_id: HOST_A, name: "ops", sort_order: 0, collapsed: 0 }]),
			},
		});

		await rightClick([...document.querySelectorAll(".group-header")].at(-1) ?? null);
		await click("Clean Up Dead Terminals");
		expect(said()).toEqual(["Delete 2 ended terminals?", "Their history will be lost for good."]);
		await answer("Delete");

		await vi.waitFor(() => expect(listed("T2")).toBe(false));
		expect(deleted(hub)).toEqual(["T2", "T4"]);
		expect(listed("T1")).toBe(true);
	});

	it("closes the tabs whose terminals the hub deleted, and keeps a tab with a live one", async () => {
		await mountWindow({
			channels: [ended("T1"), ended("T2"), live("T3"), live("T4")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
					{ id: "TAB3", root: split("vertical", term("T2", "P2"), term("T4", "P4")) },
				],
			},
		});

		await clearAll();

		await vi.waitFor(() => expect(tabs()).toHaveLength(2));
		expect(tabs().map((tab) => tab.label)).not.toContain("T1");
		expect(listed("T1")).toBe(false);
		expect(listed("T2")).toBe(false);
	});

	// Wrong implementations: close the tabs over the terminals seen ended before the DELETE; ask an
	// older hub, which knows no named purge, to delete every ended terminal instead.
	it.each([500, 404])("keeps every tab when the hub answers the purge %i", async (status) => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});
		hub.answers.set("DELETE /api/channels/dead/named", () =>
			json({ error: { code: "INTERNAL", message: "no" } }, status),
		);

		await clearAll();
		await settle();

		expect(deleted(hub)).toEqual(["T1"]);
		expect(tabs().map((tab) => tab.label)).toEqual(["T1", "T3"]);
		expect(listed("T1")).toBe(true);
	});

	// Wrong implementation: the same, for a terminal brought back before the hub chose what to delete.
	it("keeps the tab of a terminal the hub did not delete", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), ended("T2"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
					{ id: "TAB3", root: term("T3", "P3") },
				],
			},
		});
		hub.answers.set("DELETE /api/channels/dead/named", () =>
			json({ ok: true, purged: 1, purged_ids: ["T1"] }),
		);

		await clearAll();

		await vi.waitFor(() => expect(tabs().map((tab) => tab.label)).toEqual(["T2", "T3"]));
		expect(listed("T2")).toBe(true);
	});

	// The sidebar's Delete on one ended terminal waits for the hub the same way. Wrong
	// implementation: close its tab before the DELETE is answered.
	it("keeps the tab of an ended terminal whose Delete the hub refuses", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});
		hub.answers.set("DELETE /api/channels/dead/named", () =>
			json({ ok: true, purged: 0, purged_ids: [] }),
		);

		await rightClick(document.querySelector('.channel-sidebar [data-channel-id="T1"]'));
		await click("Delete");
		await settle();

		expect(deleted(hub)).toEqual(["T1"]);
		expect(tabs().map((tab) => tab.label)).toEqual(["T1", "T3"]);
		expect(listed("T1")).toBe(true);
	});

	it("closes the tab of an ended terminal once the hub deleted it", async () => {
		const { hub } = await mountWindow({
			channels: [ended("T1"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});

		await rightClick(document.querySelector('.channel-sidebar [data-channel-id="T1"]'));
		await click("Delete");

		await vi.waitFor(() => expect(tabs().map((tab) => tab.label)).toEqual(["T3"]));
		expect(deleted(hub)).toEqual(["T1"]);
		expect(listed("T1")).toBe(false);
	});
});

// What a [ui] setting changes where it acts, in the window mounted with it (#937). Each setting
// has its opposite beside it, with a value the code would not have by default.
describe("the settings the window reads", () => {
	const confirmationAsked = () => document.querySelector(".confirm-dialog") !== null;
	const toasts = () =>
		[...document.querySelectorAll(".toast-item .toast-text")].map((el) => el.textContent?.trim());
	const panel = () => document.getElementById("files-panel");
	const tabsT1T2T3 = (ui?: Record<string, unknown>) =>
		mountWindow({
			channels: [live("T1"), live("T2"), live("T3")],
			...(ui === undefined ? {} : { ui }),
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
					{ id: "TAB3", root: term("T3", "P3") },
				],
			},
		});

	describe("tabs.confirmCloseAll", () => {
		it("closes every tab at once, asking nothing, when set to false", async () => {
			await tabsT1T2T3({ tabs: { confirmCloseAll: false } });
			await rightClick(document.querySelector('.tab-bar [role="tab"]'));

			await click("Close All");

			expect(confirmationAsked()).toBe(false);
			expect(tabs()).toEqual([]);
		});

		it("asks first, and keeps the tabs until confirmed, by default", async () => {
			await tabsT1T2T3();
			await rightClick(document.querySelector('.tab-bar [role="tab"]'));

			await click("Close All");

			expect(confirmationAsked()).toBe(true);
			expect(document.querySelector(".confirm-dialog")?.textContent).toContain("Close 3 tabs?");
			expect(tabs()).toHaveLength(3);
			await click("Close", document.querySelector(".confirm-dialog") ?? document);
			expect(tabs()).toEqual([]);
		});
	});

	describe("tabs.confirmCloseOthers", () => {
		it("closes the other tabs at once, asking nothing, when set to false", async () => {
			await tabsT1T2T3({ tabs: { confirmCloseOthers: false } });
			// Neither the first nor the one in front.
			await rightClick(document.querySelector('[data-tab-id="TAB2"]'));

			await click("Close Others");

			expect(confirmationAsked()).toBe(false);
			expect(tabs().map(({ label }) => label)).toEqual(["T2"]);
		});

		it("asks first, and keeps the tabs until confirmed, by default", async () => {
			await tabsT1T2T3();
			// Neither the first nor the one in front.
			await rightClick(document.querySelector('[data-tab-id="TAB2"]'));

			await click("Close Others");

			expect(confirmationAsked()).toBe(true);
			expect(document.querySelector(".confirm-dialog")?.textContent).toContain(
				"Close 2 other tabs?",
			);
			expect(tabs()).toHaveLength(3);
			await click("Close", document.querySelector(".confirm-dialog") ?? document);
			expect(tabs().map(({ label }) => label)).toEqual(["T2"]);
		});
	});

	describe("panes.maxPanes", () => {
		it("refuses a third pane, and says so, with a limit of 2", async () => {
			await oneTerminal({ ui: { panes: { maxPanes: 2 } } });
			await runPaletteRow("Split Right");
			expect(panesShown()).toHaveLength(2);
			expect(toasts()).toEqual([]);

			await runPaletteRow("Split Right");

			expect(panesShown()).toHaveLength(2);
			expect(toasts()).toEqual([
				"A tab holds at most 2 panes. Close one, or raise Max Panes in Settings › Panes.",
			]);
		});

		it("splits a third time with a limit of 3", async () => {
			await oneTerminal({ ui: { panes: { maxPanes: 3 } } });
			await runPaletteRow("Split Right");
			await runPaletteRow("Split Right");

			expect(panesShown()).toHaveLength(3);
			expect(toasts()).toEqual([]);
		});
	});

	describe("startup.autoOpenWelcome", () => {
		const welcomed = (ui?: Record<string, unknown>) =>
			mountWindow({
				channels: [{ ...live("T1"), welcome: true }],
				...(ui === undefined ? {} : { ui }),
			});

		it("opens no tab for an alive welcome terminal when set to false", async () => {
			await welcomed({ startup: { autoOpenWelcome: false } });

			expect(tabs()).toEqual([]);
		});

		it("opens a tab for an alive welcome terminal by default", async () => {
			await welcomed();

			expect(tabs().map((t) => t.label)).toEqual(["T1"]);
		});
	});

	describe("title.windowTitle", () => {
		it("leaves the window's title as the app's name when set to false", async () => {
			await oneTerminal({ ui: { title: { windowTitle: false } } });
			// The title follows the terminal after a 100 ms debounce: wait it out.
			await new Promise((resolve) => setTimeout(resolve, 300));

			expect(document.title).toBe("lasterm");
		});

		it("titles the window after the active terminal by default", async () => {
			await oneTerminal();

			await vi.waitFor(() => expect(document.title).toBe("lasterm - alpha - T1"));
		});
	});

	describe("transfer.openOnDrag", () => {
		async function dragFilesIn(): Promise<void> {
			focusPane("P1");
			const event = new Event("dragenter", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"] } });
			window.dispatchEvent(event);
			await settle();
		}

		it("keeps the files panel closed when files are dragged in with it set to false", async () => {
			await oneTerminal({ ui: { transfer: { openOnDrag: false } } });

			await dragFilesIn();

			expect(panel()).toBeNull();
		});

		it("opens the files panel when files are dragged in, by default", async () => {
			await oneTerminal();

			await dragFilesIn();

			expect(panel()).not.toBeNull();
		});
	});

	describe("transfer.panelSide", () => {
		const body = () => document.querySelector(".terminal-body");
		const sideClasses = () =>
			[...(panel()?.classList ?? [])].filter((name) => name.startsWith("files-panel--"));

		it("docks the panel on the left when set to left", async () => {
			await oneTerminal({ ui: { transfer: { panelSide: "left" } } });
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });

			expect(body()?.classList.contains("terminal-body--files-left")).toBe(true);
			expect(sideClasses()).toContain("files-panel--left");
		});

		it("docks the panel on the right when set to right", async () => {
			await oneTerminal({ ui: { transfer: { panelSide: "right" } } });
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });

			expect(body()?.classList.contains("terminal-body--files-left")).toBe(false);
			expect(sideClasses()).toContain("files-panel--right");
			expect(sideClasses()).not.toContain("files-panel--left");
		});
	});
});

// The rail's Recordings button and a tab's REC dot, as the window binds them from the hub's list
// (#80). What the rail and the tab bar draw from their props is tested in HostRail.spec.ts and
// TabBar.spec.ts; here, which of the window's values reach those props.
describe("the recordings the window shows (#80)", () => {
	const GiB = 1024 * 1024 * 1024;

	function recording(id: string, channelId: string, endedAt: string | null) {
		return {
			id,
			channel_id: channelId,
			host_label: "alpha",
			title: channelId,
			started_at: "2026-11-01T00:00:00.000Z",
			ended_at: endedAt,
			end_reason: endedAt === null ? null : "exited",
			cols: 80,
			rows: 24,
			duration_ms: 0,
			bytes: 10,
		};
	}

	/** The hub's list: T2 recording now, and one waiting from a terminal that has ended. */
	const listing = (usedBytes: number) => () =>
		json({
			recordings: [recording("R2", "T2", null), recording("R9", "T9", "2026-11-01T00:01:00.000Z")],
			used_bytes: usedBytes,
			cap_bytes: GiB,
		});

	const recordingsButton = () => document.querySelector<HTMLElement>(".host-rail .rail-rec-btn");
	const badge = () => recordingsButton()?.querySelector(".rail-rec-badge")?.textContent?.trim();
	const tab = (tabId: string) => document.querySelector(`.tab-bar [data-tab-id="${tabId}"]`);

	// Mutation caught: the badge bound to the open recordings (1) instead of the rows listed (2).
	it("counts every recording listed on the rail's Recordings button", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
			answers: { "GET /api/recordings": listing(1000) },
		});

		await vi.waitFor(() => expect(badge()).toBe("2"));
		expect(recordingsButton()?.getAttribute("aria-label")).toBe("Recordings, 2 waiting");
	});

	// Mutation caught: "full" never bound, or only past the cap (used_bytes > cap_bytes).
	it("reads full once the recordings take all the space allowed", async () => {
		await mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
			answers: { "GET /api/recordings": listing(GiB) },
		});

		await vi.waitFor(() => expect(badge()).toBe("full"));
		expect(recordingsButton()?.getAttribute("aria-label")).toBe("Recordings, full");
	});

	// Mutation caught: the tab's terminals taken as its focused pane's alone.
	it("dots a tab whose recorded terminal is in a pane out of focus, in a tab not shown", async () => {
		await mountWindow({
			channels: [live("T1"), live("T2"), live("T3")],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{
						id: "TAB2",
						root: split("vertical", term("T3", "P3"), term("T2", "P2")),
						activePane: "P3",
					},
				],
			},
			answers: { "GET /api/recordings": listing(1000) },
		});

		await vi.waitFor(() => expect(tab("TAB2")?.querySelector(".tab__rec-dot")).not.toBeNull());
		expect(tab("TAB1")?.querySelector(".tab__rec-dot")).toBeNull();
		expect(tabs().map((t) => t.selected)).toEqual([true, false]);
	});
});

// ─── Folders from File Explorer (#1236) ─────────────────────────────────────

describe("folders from File Explorer", () => {
	const L2 = "01ARZ3NDEKTSV4RRFFQ69G5FL2";
	const S = HOST_B;
	const D = "C:\\Users\\me\\sub\\..\\dossier é 漢 x";
	const D2 = "C:\\Work\\second dir";
	const PENDING_KEY = "lasterm:pending-spawns";
	const HOSTS: HostRow[] = [
		{ id: HOST_A, label: "alpha", type: "local" },
		{ id: L2, label: "alpha-old", type: "local" },
		{ id: S, label: "bravo", type: "ssh", connected: true },
	];

	function reset(): void {
		desktopFolders.available = true;
		desktopFolders.queue = [];
		desktopFolders.last = null;
		desktopFolders.takes = [];
		desktopFolders.hasRejectsOnce = false;
		desktopFolders.takeRejectsOnce = false;
		desktopFolders.listenRejects = false;
		desktopFolders.hold = null;
		desktopFolders.hasHold = null;
		desktopFolders.listener = null;
	}

	afterEach(() => {
		desktopFolders.available = false;
	});

	/** The SPAWN frames the hub received, without their request ids. */
	function spawns(hub: FakeHub): Array<Record<string, unknown>> {
		return hub.frames("SPAWN").map(({ requestId: _id, cols: _c, rows: _r, ...rest }) => rest);
	}

	const selectedTab = () => tabs().find((t) => t.selected)?.label;

	it("publishes hub-confirmed Explorer profiles and reconciles missed changes on reconnect", async () => {
		const windows = vi.spyOn(tauriRuntime, "isWindowsDesktop").mockReturnValue(true);
		const invoke = vi.spyOn(tauriCore, "invoke").mockImplementation(async (command: string) => {
			if (command === "get_explorer_profile_publisher") return 1 as never;
			if (command === "begin_explorer_profile_refresh") return true as never;
			return undefined as never;
		});
		const slow = held();
		const hostsAfterReconnect = held();
		onTestFinished(() => {
			slow.release();
			hostsAfterReconnect.release();
			windows.mockRestore();
			invoke.mockRestore();
		});
		const id = "01ARZ3NDEKTSV4RRFFQ69G5FPA";
		const path = `GET /api/hosts/${HOST_A}/explorer-profiles`;
		const publications = () =>
			invoke.mock.calls
				.filter(([command]) => command === "publish_explorer_profiles")
				.map(([, args]) => (args as { profiles: unknown }).profiles);
		const { hub } = await mountWindow({
			answers: { [path]: () => Response.json([]) },
		});
		await vi.waitFor(() => expect(publications()).toEqual([[]]));
		hub.answers.set(path, () => Response.json([{ id, name: "Discovered" }]));
		hub.hear({ type: "LAUNCH_PROFILES_CHANGED" });
		await vi.waitFor(() => expect(publications()).toEqual([[], [{ id, name: "Discovered" }]]));

		let requested = false;
		hub.answers.set(path, async () => {
			requested = true;
			await slow.promise;
			return Response.json([{ id, name: "Obsolete" }]);
		});
		hub.hear({ type: "LAUNCH_PROFILES_CHANGED" });
		await vi.waitFor(() => expect(requested).toBe(true));
		hub.answers.set(path, () => new Response(null, { status: 503 }));
		hub.hear({ type: "LAUNCH_PROFILES_CHANGED" });
		await vi.waitFor(() => expect(hub.calls("GET", path.slice(4))).toHaveLength(4));
		slow.release();
		await settle();
		expect(publications()).toEqual([[], [{ id, name: "Discovered" }]]);

		hub.answers.set(path, () => Response.json([{ id, name: "Partial" }], { status: 206 }));
		hub.hear({ type: "LAUNCH_PROFILES_CHANGED" });
		await vi.waitFor(() => expect(hub.calls("GET", path.slice(4))).toHaveLength(5));
		await settle();
		expect(publications()).toEqual([[], [{ id, name: "Discovered" }]]);

		hub.drop();
		hub.answers.set(path, () => Response.json([{ id, name: "Renamed during disconnect" }]));
		let readingHosts = false;
		hub.answers.set("GET /api/hosts", async () => {
			readingHosts = true;
			await hostsAfterReconnect.promise;
			return undefined;
		});
		const reconnect = hub.reconnect();
		await vi.waitFor(() => expect(readingHosts).toBe(true));
		await settle();
		expect(hub.calls("GET", path.slice(4))).toHaveLength(5);
		hostsAfterReconnect.release();
		await reconnect;
		await vi.waitFor(() =>
			expect(publications().at(-1)).toEqual([{ id, name: "Renamed during disconnect" }]),
		);
	});

	it("opens a folder the desktop was started with in a local tab, instead of the default one", async () => {
		reset();
		desktopFolders.queue = [D];
		const { hub } = await mountWindow({ hosts: HOSTS });

		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(spawns(hub)).toEqual([{ type: "SPAWN", hostId: HOST_A, cwd: D, localOnly: true }]);
		await vi.waitFor(() => expect(selectedTab()).toMatch(/^NEW/));
		expect(tabs()).toHaveLength(1);
	});

	it("takes the folder waiting at startup with a single take", async () => {
		reset();
		desktopFolders.queue = [D];
		// Only the startup's read of the list answers: a list published later (the host rail reads
		// it again once the window shows) is a request of its own, held here.
		const later = held();
		let hostReads = 0;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			answers: {
				"GET /api/hosts": async () => {
					hostReads += 1;
					if (hostReads > 1) await later.promise;
					return undefined;
				},
			},
		});

		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(hostReads).toBe(2);
		expect(desktopFolders.takes).toHaveLength(1);
		expect(spawns(hub)).toEqual([{ type: "SPAWN", hostId: HOST_A, cwd: D, localOnly: true }]);
		later.release();
		await settle();
	});

	it("opens no welcome tab at startup when a folder waits", async () => {
		reset();
		desktopFolders.queue = [D];
		const { hub } = await mountWindow({
			hosts: HOSTS,
			channels: [{ id: "T1", hostId: HOST_A, status: "live", title: "T1", welcome: true }],
		});

		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(tabs().map((t) => t.label)).not.toContain("T1");
		await vi.waitFor(() => expect(selectedTab()).toMatch(/^NEW/));
	});

	it("leaves the welcome tab to a later selection when another host was in view", async () => {
		reset();
		desktopFolders.queue = [D];
		const { hub } = await mountWindow({
			hosts: HOSTS,
			ui: { tabs: { scope: "global" } },
			channels: [{ id: "T1", hostId: HOST_A, status: "live", title: "T1", welcome: true }],
			session: { "lasterm:selected-host": S },
		});

		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toMatchObject({ hostId: HOST_A, cwd: D });
		expect(useHostsStore().selectedHostId).toBe(S);

		useHostsStore().selectHost(HOST_A);
		await vi.waitFor(() => expect(tabs().map((t) => t.label)).toContain("T1"));
	});

	it("waits for the first batch when it cannot tell whether a folder waits", async () => {
		reset();
		desktopFolders.queue = [D];
		desktopFolders.hasRejectsOnce = true;
		const take = held();
		desktopFolders.hold = take.promise;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			channels: [{ id: "T1", hostId: HOST_A, status: "live", title: "T1", welcome: true }],
		});
		// The local host's channel list has come; the take is still held.
		await settle();
		expect(spawns(hub)).toEqual([]);
		expect(tabs()).toEqual([]);

		take.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(spawns(hub)).toHaveLength(1);
		expect(spawns(hub)[0]).toMatchObject({ hostId: HOST_A, cwd: D });
		expect(tabs().map((t) => t.label)).not.toContain("T1");
	});

	it("opens the default tab once when the batch it waited for is empty", async () => {
		reset();
		desktopFolders.hasRejectsOnce = true;
		const take = held();
		desktopFolders.hold = take.promise;
		const { hub } = await mountWindow({ hosts: HOSTS });
		await settle();
		expect(spawns(hub)).toEqual([]);

		take.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(spawns(hub)).toEqual([{ type: "SPAWN", hostId: HOST_A }]);
	});

	it("opens a folder once at startup when it cannot listen for folders", async () => {
		reset();
		desktopFolders.listenRejects = true;
		desktopFolders.queue = [D];
		const { hub } = await mountWindow({ hosts: HOSTS });

		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(spawns(hub)).toHaveLength(1);
		expect(spawns(hub)[0]).toMatchObject({ cwd: D });
	});

	for (const scope of ["perHost", "global"] as const) {
		it(`opens a folder sent by a second start in a new local tab (${scope})`, async () => {
			reset();
			const warn = vi.spyOn(console, "warn");
			onTestFinished(() => warn.mockRestore());
			const { hub } = await mountWindow({
				hosts: HOSTS,
				ui: { tabs: { scope } },
				session: { "lasterm:selected-host": S },
			});
			await settle();
			expect(spawns(hub)).toEqual([]);
			expect(desktopFolders.listener).not.toBeNull();
			// Outside Tauri, the close listener registered before the folders' one rejects.
			expect(warn).toHaveBeenCalledWith(
				"[desktop] failed to register close presentations:",
				expect.anything(),
			);

			desktopFolders.queue = [D2];
			desktopFolders.listener?.();
			await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
			await settle();
			expect(spawns(hub)).toEqual([{ type: "SPAWN", hostId: HOST_A, cwd: D2, localOnly: true }]);
			expect(useHostsStore().selectedHostId).toBe(scope === "perHost" ? HOST_A : S);
			await vi.waitFor(() => expect(selectedTab()).toMatch(/^NEW/));
		});
	}

	it("opens a folder through the interval when it cannot listen for folders", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
			shouldAdvanceTime: true,
		});
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.listenRejects = true;
		const { hub } = await mountWindow({ hosts: HOSTS, session: { "lasterm:selected-host": S } });
		await settle();
		desktopFolders.queue = [D2];
		await vi.advanceTimersByTimeAsync(2_100);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toMatchObject({ hostId: HOST_A, cwd: D2 });
	});

	it("keeps a folder request until the hosts load, and drops it only without a local host", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		let refuse = true;
		desktopFolders.queue = [D];
		const { hub } = await mountWindow({
			hosts: HOSTS,
			answers: {
				"GET /api/hosts": () =>
					refuse ? json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503) : undefined,
			},
		});
		const toasts = () => useToastStore().messages.map((m) => m.text);
		const waitText = "Lasterm is waiting for its hub to open a folder from File Explorer.";
		const rereads = () =>
			hub.rest.filter((call) => call.method === "GET" && call.path === "/api/hosts").length;

		await settle();
		expect(spawns(hub)).toEqual([]);
		expect(desktopFolders.takes).toEqual([]);
		// No event from the desktop: the page says the folder waits, and asks for the list again
		// 5 s later, through the hosts store's protected re-read.
		await vi.waitFor(() => expect(toasts()).toContain(waitText));
		const hosts = useHostsStore();
		const changed = vi.spyOn(hosts, "hubChanged");
		const fetched = vi.spyOn(hosts, "fetchHosts");
		onTestFinished(() => {
			changed.mockRestore();
			fetched.mockRestore();
		});
		const first = rereads();
		await vi.advanceTimersByTimeAsync(5_500);
		expect(rereads()).toBeGreaterThan(first);
		expect(changed).toHaveBeenCalledWith("hosts");
		expect(fetched).not.toHaveBeenCalled();
		expect(desktopFolders.takes).toEqual([]);
		// The notice stays while the folder waits; the page asks for the list again meanwhile.
		const asked = rereads();
		await vi.advanceTimersByTimeAsync(6_000);
		expect(toasts()).toContain(waitText);
		expect(rereads()).toBeGreaterThan(asked);
		expect(spawns(hub)).toEqual([]);

		refuse = false;
		await vi.advanceTimersByTimeAsync(5_500);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toMatchObject({ hostId: HOST_A, cwd: D, localOnly: true });
		await vi.waitFor(() => expect(toasts()).not.toContain(waitText));
	});

	it("takes nothing on a list whose refresh failed, and shows the notice again once closed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		let refuse = false;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			answers: {
				"GET /api/hosts": () =>
					refuse ? json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503) : undefined,
			},
		});
		await settle();
		const opened = spawns(hub).length;
		const toasts = useToastStore();
		const waitText = "Lasterm is waiting for its hub to open a folder from File Explorer.";
		const notice = () => toasts.messages.find((m) => m.text === waitText);
		// A refresh fails after a list was published: that list is stale.
		refuse = true;
		useHostsStore().hubChanged("hosts");
		await vi.advanceTimersByTimeAsync(500);
		await vi.waitFor(() => expect(useHostsStore().error).not.toBeNull());
		const taken = desktopFolders.takes.length;

		desktopFolders.queue = [D2];
		desktopFolders.listener?.();
		await vi.waitFor(() => expect(notice()).toBeDefined());
		expect(desktopFolders.takes).toHaveLength(taken);

		// The user closes the notice; a second folder waits: the notice is back.
		const shown = notice();
		if (shown !== undefined) toasts.close(shown.id);
		expect(notice()).toBeUndefined();
		desktopFolders.queue.push(D);
		desktopFolders.listener?.();
		await vi.waitFor(() => expect(notice()).toBeDefined());
		expect(desktopFolders.takes).toHaveLength(taken);

		refuse = false;
		await vi.advanceTimersByTimeAsync(5_500);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(opened + 2));
		expect(spawns(hub).slice(opened)).toMatchObject([{ cwd: D2 }, { cwd: D }]);
		await vi.waitFor(() => expect(notice()).toBeUndefined());
	});

	it("opens a folder waiting at startup only once the preferences have loaded", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.queue = [D];
		const prefs = held();
		let prefsAsked = false;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			ui: { tabs: { scope: "perHost" } },
			session: { "lasterm:selected-host": S },
			noWait: true,
			answers: {
				"GET /api/config/ui": async () => {
					prefsAsked = true;
					await prefs.promise;
					return undefined;
				},
			},
		});
		await vi.waitFor(() => expect(prefsAsked).toBe(true));
		// The preferences stay unanswered past the opener's 5 s re-read: the folder stays queued,
		// untaken, so it is not opened before `tabs.scope` is known.
		await vi.advanceTimersByTimeAsync(6_000);
		expect(desktopFolders.queue).toEqual([D]);
		expect(desktopFolders.takes).toEqual([]);
		expect(spawns(hub)).toEqual([]);

		prefs.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toMatchObject({ hostId: HOST_A, cwd: D });
		await vi.waitFor(() => expect(useHostsStore().selectedHostId).toBe(HOST_A));
	});

	it("takes no folder before the preferences when it cannot listen for folders, and opens it after them", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
			shouldAdvanceTime: true,
		});
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.listenRejects = true;
		desktopFolders.queue = [D];
		const prefs = held();
		let prefsAsked = false;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			ui: { tabs: { scope: "perHost" } },
			session: { "lasterm:selected-host": S },
			noWait: true,
			answers: {
				"GET /api/config/ui": async () => {
					prefsAsked = true;
					await prefs.promise;
					return undefined;
				},
			},
		});
		await vi.waitFor(() => expect(prefsAsked).toBe(true));
		// Past the interval's first pass (2 s) and a 5 s re-read after it: the folder stays queued.
		await vi.advanceTimersByTimeAsync(8_000);
		expect(desktopFolders.takes).toEqual([]);
		expect(desktopFolders.queue).toEqual([D]);
		expect(spawns(hub)).toEqual([]);

		prefs.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toEqual({ type: "SPAWN", hostId: HOST_A, cwd: D, localOnly: true });
		await vi.waitFor(() => expect(useHostsStore().selectedHostId).toBe(HOST_A));
	});

	it("opens a folder sent during the startup once the startup has loaded the preferences", async () => {
		reset();
		const prefs = held();
		let prefsAsked = false;
		// Only the startup's read of the list answers: the host rail's own read, once the window
		// shows, would be a request of its own, held here.
		const later = held();
		let hostReads = 0;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			ui: { tabs: { scope: "perHost" } },
			session: { "lasterm:selected-host": S },
			noWait: true,
			answers: {
				"GET /api/config/ui": async () => {
					prefsAsked = true;
					await prefs.promise;
					return undefined;
				},
				"GET /api/hosts": async () => {
					hostReads += 1;
					if (hostReads > 1) await later.promise;
					return undefined;
				},
			},
		});
		await vi.waitFor(() => expect(prefsAsked).toBe(true));
		// The desktop said no folder waited; one comes now, with its event, the only one.
		desktopFolders.queue = [D2];
		desktopFolders.listener?.();
		await settle();
		expect(desktopFolders.takes).toEqual([]);

		prefs.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toEqual({ type: "SPAWN", hostId: HOST_A, cwd: D2, localOnly: true });
		await vi.waitFor(() => expect(useHostsStore().selectedHostId).toBe(HOST_A));
		expect(hostReads).toBe(2);
		later.release();
		await settle();
	});

	it("keeps a startup folder while the hub refuses the preferences, and opens it once they load", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.queue = [D];
		let refuse = true;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			ui: { tabs: { scope: "perHost" } },
			session: { "lasterm:selected-host": S },
			answers: {
				"GET /api/config/ui": () =>
					refuse ? json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503) : undefined,
			},
		});
		const prefsAsked = () =>
			hub.rest.filter(
				(call) =>
					call.method === "GET" && call.path === "/api/config/ui" && !call.query.has("keybindings"),
			).length;
		await settle();
		expect(prefsAsked()).toBe(1);
		expect(desktopFolders.takes).toEqual([]);
		expect(desktopFolders.queue).toEqual([D]);
		expect(spawns(hub)).toEqual([]);

		refuse = false;
		await vi.advanceTimersByTimeAsync(5_500);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(prefsAsked()).toBe(2);
		expect(spawns(hub)[0]).toEqual({ type: "SPAWN", hostId: HOST_A, cwd: D, localOnly: true });
		await vi.waitFor(() => expect(useHostsStore().selectedHostId).toBe(HOST_A));
	});

	it("asks for the preferences once at a time while a slow read of them runs", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.queue = [D];
		const slow = held();
		onTestFinished(() => slow.release());
		let asked = 0;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			answers: {
				"GET /api/config/ui": async () => {
					asked += 1;
					if (asked === 1) return json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503);
					await slow.promise;
					return undefined;
				},
			},
		});
		await settle();
		expect(asked).toBe(1);
		// The re-read 5 s later asks again; that read does not answer, and later re-reads wait for it.
		await vi.advanceTimersByTimeAsync(16_000);
		expect(asked).toBe(2);
		expect(spawns(hub)).toEqual([]);

		slow.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(spawns(hub)[0]).toMatchObject({ hostId: HOST_A, cwd: D });
	});

	it("keeps a startup folder when the startup failed before the preferences, and opens it once they load", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.queue = [D];
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		onTestFinished(() => logged.mockRestore());
		// The asset token is refused: the startup stops there, before the preferences and the hosts.
		const { hub } = await mountWindow({
			hosts: HOSTS,
			ui: { tabs: { scope: "perHost" } },
			session: { "lasterm:selected-host": S },
			answers: {
				"GET /api/assets/token": () =>
					json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503),
			},
		});
		const toasts = () => useToastStore().messages.map((m) => m.text);
		const waitText = "Lasterm is waiting for its hub to open a folder from File Explorer.";
		const prefsAsked = () =>
			hub.rest.filter(
				(call) =>
					call.method === "GET" && call.path === "/api/config/ui" && !call.query.has("keybindings"),
			).length;
		await settle();
		expect(logged).toHaveBeenCalledWith("[App] startup connect failed:", expect.anything());
		expect(prefsAsked()).toBe(0);
		expect(desktopFolders.takes).toEqual([]);
		expect(toasts()).toContain(waitText);

		await vi.advanceTimersByTimeAsync(5_500);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		expect(prefsAsked()).toBe(1);
		expect(spawns(hub)[0]).toEqual({ type: "SPAWN", hostId: HOST_A, cwd: D, localOnly: true });
		await vi.waitFor(() => expect(useHostsStore().selectedHostId).toBe(HOST_A));
		await vi.waitFor(() => expect(toasts()).not.toContain(waitText));
	});

	it("says a startup folder waits, and asks for the hosts again 5 s later, before the launch profiles load", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.queue = [D];
		const profiles = held();
		let profilesAsked = false;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			noWait: true,
			answers: {
				"GET /api/hosts": () => json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503),
				"GET /api/launch-profiles": async () => {
					profilesAsked = true;
					await profiles.promise;
					return undefined;
				},
			},
		});
		const toasts = () => useToastStore().messages.map((m) => m.text);
		const waitText = "Lasterm is waiting for its hub to open a folder from File Explorer.";
		const hostsAsked = () =>
			hub.rest.filter((call) => call.method === "GET" && call.path === "/api/hosts").length;
		// The startup has tried the host list and now waits for the launch profiles.
		await vi.waitFor(() => expect(profilesAsked).toBe(true));
		expect(hostsAsked()).toBe(1);
		await vi.waitFor(() => expect(toasts()).toContain(waitText));
		await vi.advanceTimersByTimeAsync(5_500);
		expect(hostsAsked()).toBe(2);
		expect(desktopFolders.takes).toEqual([]);

		profiles.release();
		await settle();
	});

	it("shows no notice when it cannot tell whether a folder waits and none does, and opens the default tab once the hosts load", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		desktopFolders.hasRejectsOnce = true;
		let refuse = true;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			answers: {
				"GET /api/hosts": () =>
					refuse ? json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503) : undefined,
			},
		});
		const toasts = () => useToastStore().messages.map((m) => m.text);
		const waitText = "Lasterm is waiting for its hub to open a folder from File Explorer.";
		await settle();
		await vi.advanceTimersByTimeAsync(6_000);
		expect(toasts()).not.toContain(waitText);
		expect(spawns(hub)).toEqual([]);

		refuse = false;
		await click("Retry", document.querySelector(".host-rail") as HTMLElement);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(1));
		await settle();
		expect(spawns(hub)).toEqual([{ type: "SPAWN", hostId: HOST_A }]);
		expect(toasts()).not.toContain(waitText);
	});

	it("drops a folder with a notice when the hub has no local host", async () => {
		reset();
		desktopFolders.queue = [D];
		const { hub } = await mountWindow({ hosts: [{ id: S, label: "bravo", type: "ssh" }] });

		await vi.waitFor(() => expect(desktopFolders.queue).toEqual([]));
		await settle();
		expect(spawns(hub)).toEqual([]);
		expect(useToastStore().messages.map((m) => m.text)).toContain(
			`Lasterm has no local host to open ${D} on.`,
		);
	});

	it("keeps a batch whose take answered after the host list failed, and opens it once later", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		let refuse = false;
		const { hub } = await mountWindow({
			hosts: HOSTS,
			answers: {
				"GET /api/hosts": () =>
					refuse ? json({ error: { code: "UNAVAILABLE", message: "busy" } }, 503) : undefined,
			},
		});
		await settle();
		const opened = spawns(hub).length;
		const base = desktopFolders.takes.length;
		const take = held();
		desktopFolders.hold = take.promise;
		desktopFolders.queue = [D];
		desktopFolders.listener?.();
		await vi.waitFor(() => expect(desktopFolders.takes).toHaveLength(base + 1));
		// A refresh fails while the take is held.
		refuse = true;
		useHostsStore().hubChanged("hosts");
		await vi.advanceTimersByTimeAsync(500);
		await vi.waitFor(() => expect(useHostsStore().error).not.toBeNull());
		take.release();
		desktopFolders.hold = null;
		await settle();
		expect(spawns(hub)).toHaveLength(opened);

		refuse = false;
		await vi.advanceTimersByTimeAsync(5_500);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(opened + 1));
		expect(desktopFolders.takes[base + 1]).toBe(desktopFolders.takes[base]);
		expect(spawns(hub).at(-1)).toMatchObject({ cwd: D });
		await settle();
		expect(spawns(hub)).toHaveLength(opened + 1);
	});

	it("a folder request that arrives during a drain is not left queued, and a failed take is retried with its token", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		reset();
		const { hub } = await mountWindow({ hosts: HOSTS });
		await settle();
		const opened = spawns(hub).length;
		const base = desktopFolders.takes.length;

		const take = held();
		desktopFolders.hold = take.promise;
		desktopFolders.queue = [D];
		desktopFolders.listener?.();
		await vi.waitFor(() => expect(desktopFolders.takes).toHaveLength(base + 1));
		desktopFolders.queue.push(D2);
		desktopFolders.listener?.();
		desktopFolders.hold = null;
		take.release();
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(opened + 2));
		expect(desktopFolders.takes[base + 1]).not.toBe(desktopFolders.takes[base]);
		expect(
			spawns(hub)
				.slice(opened)
				.map((s) => s.cwd),
		).toEqual([D, D2]);

		// The reply of a take is lost after the desktop removed the last folder.
		await settle();
		const lost = desktopFolders.takes.length;
		desktopFolders.queue = [D];
		desktopFolders.takeRejectsOnce = true;
		desktopFolders.listener?.();
		await vi.waitFor(() => expect(desktopFolders.takes).toHaveLength(lost + 1));
		await settle();
		expect(spawns(hub)).toHaveLength(opened + 2);
		await vi.advanceTimersByTimeAsync(2_100);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(opened + 3));
		expect(desktopFolders.takes[lost + 1]).toBe(desktopFolders.takes[lost]);
		expect(spawns(hub).at(-1)).toMatchObject({ cwd: D });
	});

	it("opens a batch taken before a reload once, after it", async () => {
		reset();
		const { hub } = await mountWindow({ hosts: HOSTS });
		await settle();
		const opened = spawns(hub).length;
		const base = desktopFolders.takes.length;
		desktopFolders.queue = [D];
		desktopFolders.takeRejectsOnce = true;
		desktopFolders.listener?.();
		await vi.waitFor(() => expect(desktopFolders.takes).toHaveLength(base + 1));
		await settle();
		expect(spawns(hub)).toHaveLength(opened);
		const token = sessionStorage.getItem(OPEN_FOLDER_TOKEN_KEY);
		expect(token).toBe(desktopFolders.takes[base]);

		await unmountWindow();
		const next = await mountWindow({
			hosts: HOSTS,
			channels: [{ id: "T1", hostId: HOST_A, status: "live", title: "T1", welcome: true }],
			session: { [OPEN_FOLDER_TOKEN_KEY]: token as string },
		});
		await vi.waitFor(() => expect(spawns(next.hub)).toHaveLength(1));
		await settle();
		expect(desktopFolders.takes[base + 1]).toBe(token);
		expect(spawns(next.hub)).toEqual([{ type: "SPAWN", hostId: HOST_A, cwd: D, localOnly: true }]);
		expect(tabs().map((t) => t.label)).not.toContain("T1");
	});

	it("keeps Explorer profile and directory pairs across a reload, for Retry", async () => {
		reset();
		const { hub } = await mountWindow({ hosts: HOSTS });
		await settle();
		hub.answersSpawns = false;
		const first = "01ARZ3NDEKTSV4RRFFQ69G5FPA";
		const second = "01ARZ3NDEKTSV4RRFFQ69G5FPB";
		const secondDirectory = "C:\\Another folder";
		const firstTake = desktopFolders.takes.length;
		const alreadyOpened = spawns(hub).length;
		desktopFolders.queue = [
			{ path: D, profileId: first },
			{ path: secondDirectory, profileId: second },
		];
		desktopFolders.takeRejectsOnce = true;
		desktopFolders.listener?.();
		const expected = [D, secondDirectory].map((cwd, index) => ({
			type: "SPAWN",
			hostId: HOST_A,
			cwd,
			localOnly: true,
			explorerProfile: true,
			launchProfileId: index === 0 ? first : second,
		}));
		await vi.waitFor(() => expect(desktopFolders.takes).toHaveLength(firstTake + 1));
		expect(spawns(hub)).toHaveLength(alreadyOpened);
		await vi.waitFor(() => expect(spawns(hub)).toHaveLength(alreadyOpened + 2), { timeout: 4000 });
		expect(desktopFolders.takes[firstTake + 1]).toBe(desktopFolders.takes[firstTake]);
		expect(spawns(hub).slice(alreadyOpened)).toEqual(expected);
		await settle();
		const storage: Record<string, string> = {};
		for (const key of ["lasterm:layout", PENDING_KEY]) {
			const value = localStorage.getItem(key);
			if (value !== null) storage[key] = value;
		}

		await unmountWindow();
		reset();
		const next = await mountWindow({ hosts: HOSTS, storage });
		await settle();
		expect(spawns(next.hub)).toEqual([]);
		const savedSpawns = JSON.parse(storage[PENDING_KEY]!) as Record<string, { cwd?: string }>;
		const savedTabs = JSON.parse(storage["lasterm:layout"]!).layouts as Record<
			string,
			{ channelId?: string; paneId?: string }
		>;
		for (const [index, spawn] of expected.entries()) {
			const pendingId = Object.keys(savedSpawns).find((id) => savedSpawns[id]?.cwd === spawn.cwd);
			const tab = Object.entries(savedTabs).find(([, pane]) => pane.channelId === pendingId);
			if (!tab?.[1].paneId) throw new Error(`no saved pane for ${spawn.cwd}`);
			document.querySelector<HTMLElement>(`[data-tab-id="${tab[0]}"]`)?.click();
			const retry = await vi.waitFor(() => {
				const pane = document.querySelector(`[data-pane-id="${tab[1].paneId}"]`);
				const found = [
					...(pane?.querySelectorAll<HTMLButtonElement>(".terminal-error__box button") ?? []),
				].find((button) => button.textContent?.trim() === "Retry");
				if (!found) throw new Error(`no Retry for ${spawn.cwd}`);
				return found;
			});
			retry.click();
			await vi.waitFor(() => expect(spawns(next.hub)).toHaveLength(index + 1));
			expect(spawns(next.hub)[index]).toEqual(spawn);
		}
	});

	it("a folder's pending tab does not send its folder to a host that is no longer local", async () => {
		reset();
		const pendingId = "01ARZ3NDEKTSV4RRFFQ69G5FPD";
		const { hub } = await mountWindow({
			hosts: [{ id: HOST_A, label: "alpha", type: "ssh", connected: true }],
			layout: {
				tabs: [{ id: "TAB1", root: { type: "terminal", channelId: pendingId, paneId: "P1" } }],
			},
			storage: {
				[PENDING_KEY]: JSON.stringify({ [pendingId]: { hostId: HOST_A, sent: false, cwd: D } }),
			},
		});
		await settle();
		const start = await vi.waitFor(() => {
			const found = [...document.querySelectorAll<HTMLElement>(".terminal-error__box button")].find(
				(b) => b.textContent?.trim() === "Start",
			);
			if (found === undefined) throw new Error("no Start");
			return found;
		});
		start.click();
		await vi.waitFor(() =>
			expect(document.querySelector(".terminal-error__box")?.textContent).toContain(
				"This folder can only open on this computer's local host.",
			),
		);
		expect(spawns(hub)).toEqual([]);
		expect(JSON.parse(localStorage.getItem(PENDING_KEY) as string)[pendingId]).toMatchObject({
			sent: false,
			cwd: D,
		});
	});
});

describe("the offer to restart for a window background, in the display language (#1349)", () => {
	it.each([
		["none", "Transparent"],
		["mica", "Mica"],
		["acrylic", "Acrylique"],
	])("names %s", async (effect, name) => {
		await mountWindow();
		await useDisplayLanguageStore().choose("fr");
		window.dispatchEvent(new CustomEvent("nt:window-background-restart", { detail: { effect } }));
		await settle();
		expect(document.querySelector(".confirm-dialog")?.textContent).toContain(
			`Redémarrer pour afficher ${name} ?`,
		);
	});
});

// The theme in force is the own theme of the terminal in front, its host's or its own, else the
// global one: a change of the global theme happens behind it (#1382).
describe("a terminal with its own theme", () => {
	const NORD = "#2e3440";
	const MOCHA = "#1e1e2e";
	const DRACULA = "#282a36";
	const GRUVBOX = "#282828";
	const ONE_HALF_LIGHT = "#fafafa";
	/** Where T1's Nord comes from: its host, or itself on a host in another theme. */
	const ORIGINS = [
		{ from: "its host", host: "nord", own: undefined },
		{ from: "the terminal itself", host: "gruvbox-dark", own: "nord" },
	];
	const alphaIn = (theme: string): HostRow => ({
		...ALPHA,
		profile_json: JSON.stringify({ theme }),
	});
	const OF_T1 = `GET /api/config/cascade?host_id=${HOST_A}&channel_id=T1`;

	/** A cascade answer: the global appearance, and the theme the terminal's host or itself names, if any. */
	const cascade = (theme: string, following: boolean, host?: string, own?: string) =>
		json({
			appearance: {
				...DEFAULT_APPEARANCE,
				theme,
				autoSwitch: {
					enabled: following,
					darkTheme: "catppuccin-mocha",
					lightTheme: "one-half-light",
				},
			},
			terminal: {
				resolved: {
					...DEFAULT_PROFILE,
					...(own === undefined && host === undefined ? {} : { theme: own ?? host }),
				},
				host: host === undefined ? null : { theme: host },
				channel: own === undefined ? null : { theme: own },
			},
		});

	/** The window with T1, in Nord, in front, and T2 on a host with no theme. */
	async function t1InFront(global: string, following = false, origin = ORIGINS[0]!) {
		const { hub } = await mountWindow({
			hosts: [alphaIn(origin.host), BRAVO],
			channels: [live("T1"), live("T2", HOST_B)],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
			answers: {
				"GET /api/config/cascade": () => cascade(global, following),
				[OF_T1]: () => cascade(global, following, origin.host, origin.own),
			},
		});
		return { hub };
	}

	/** The background of the window. */
	const windowGround = () => document.documentElement.style.getPropertyValue("--nt-bg");

	async function showTab(index: number): Promise<void> {
		document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[index]?.click();
		await settle();
	}

	/** A system in dark mode; the function returned changes it. */
	function systemInDarkMode(): (dark: boolean) => void {
		const listeners = new Set<(event: MediaQueryListEvent) => void>();
		let dark = true;
		const actual = window.matchMedia.bind(window);
		vi.spyOn(window, "matchMedia").mockImplementation((query) => {
			if (!query.includes("prefers-color-scheme")) return actual(query);
			return {
				get matches() {
					return dark;
				},
				media: query,
				addEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
					listeners.add(listener),
				removeEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
					listeners.delete(listener),
			} as unknown as MediaQueryList;
		});
		return (value) => {
			dark = value;
			for (const listener of listeners) listener({ matches: value } as MediaQueryListEvent);
		};
	}

	it.each(ORIGINS)(
		"keeps the theme of $from when the system changes mode, and the global one changes behind it",
		async (origin) => {
			const setDark = systemInDarkMode();
			await t1InFront("catppuccin-mocha", true, origin);
			expect([windowGround(), terminalGround("P1")]).toEqual([NORD, NORD]);

			setDark(false);
			await settle();

			expect(windowGround()).toBe(NORD);
			expect(terminalGround("P1")).toBe(NORD);
			await showTab(1);
			expect(windowGround()).toBe(ONE_HALF_LIGHT);
			expect(terminalGround("P2")).toBe(ONE_HALF_LIGHT);
		},
	);

	it.each(ORIGINS)(
		"keeps the theme of $from when the settings are read again after a change made elsewhere",
		async (origin) => {
			const { hub } = await t1InFront("catppuccin-mocha", false, origin);
			hub.answers.set("GET /api/config/cascade", () => cascade("dracula", false));
			hub.answers.set(OF_T1, () => cascade("dracula", false, origin.host, origin.own));

			hub.hear({ type: "CONFIG_CHANGED", scope: "appearance" });
			await settle();

			expect(windowGround()).toBe(NORD);
			expect(terminalGround("P1")).toBe(NORD);
			await showTab(1);
			expect(windowGround()).toBe(DRACULA);
			expect(terminalGround("P2")).toBe(DRACULA);
		},
	);

	it.each(ORIGINS)(
		"does not give the theme of $from to the terminal selected before its answer came",
		async (origin) => {
			const { hub } = await t1InFront("catppuccin-mocha", false, origin);
			await showTab(1);
			expect(windowGround()).toBe(MOCHA);
			const late = held();
			onTestFinished(() => late.release());
			const asked = vi.fn();
			hub.answers.set(OF_T1, async () => {
				asked();
				await late.promise;
				return cascade("catppuccin-mocha", false, origin.host, origin.own);
			});

			await showTab(0);
			expect(asked).toHaveBeenCalled();
			await showTab(1);
			expect(windowGround()).toBe(MOCHA);
			late.release();
			await settle();

			expect(windowGround()).toBe(MOCHA);
			expect(terminalGround("P2")).toBe(MOCHA);
		},
	);

	it("gives its theme to no other terminal beside it, whatever changes behind it", async () => {
		const setDark = systemInDarkMode();
		const { hub } = await mountWindow({
			hosts: [alphaIn("nord"), BRAVO],
			channels: [live("T1"), live("T2", HOST_B), live("T3", HOST_B)],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split(
							"vertical",
							term("T1", "P1"),
							split("vertical", term("T2", "P2"), term("T3", "P3")),
						),
					},
				],
			},
			answers: {
				"GET /api/config/cascade": () => cascade("catppuccin-mocha", true),
				[OF_T1]: () => cascade("catppuccin-mocha", true, "nord"),
				[`GET /api/config/cascade?host_id=${HOST_B}&channel_id=T3`]: () =>
					cascade("catppuccin-mocha", true, undefined, "dracula"),
			},
		});
		const grounds = () => ["P1", "P2", "P3"].map(terminalGround);
		expect([windowGround(), ...grounds()]).toEqual([NORD, NORD, MOCHA, DRACULA]);

		setDark(false);
		await settle();
		expect([windowGround(), ...grounds()]).toEqual([NORD, NORD, ONE_HALF_LIGHT, DRACULA]);

		hub.hear({ type: "CONFIG_CHANGED", scope: "appearance" });
		await settle();
		expect([windowGround(), ...grounds()]).toEqual([NORD, NORD, ONE_HALF_LIGHT, DRACULA]);

		focusPane("P3").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		await settle();
		expect([windowGround(), ...grounds()]).toEqual([DRACULA, NORD, ONE_HALF_LIGHT, DRACULA]);
	});

	/** The hub gives the host of T1 another theme, and says that its hosts changed. */
	function hostTakes(hub: FakeHub, theme: string): void {
		hub.hosts = [alphaIn(theme), BRAVO];
		hub.answers.set(OF_T1, () => cascade("catppuccin-mocha", false, theme));
		hub.hear({ type: "HOSTS_CHANGED", scope: "hosts" });
	}

	it("takes the theme its host is given in another window", async () => {
		const { hub } = await t1InFront("catppuccin-mocha");

		hostTakes(hub, "dracula");

		await vi.waitFor(() =>
			expect([windowGround(), terminalGround("P1")]).toEqual([DRACULA, DRACULA]),
		);
	});

	it("takes its host's theme when its own is taken away in another window", async () => {
		const { hub } = await t1InFront("catppuccin-mocha", false, ORIGINS[1]!);
		hub.answers.set(OF_T1, () => cascade("catppuccin-mocha", false, "gruvbox-dark"));

		hub.hear({ type: "CONFIG_CHANGED", scope: "channel", channelId: "T1" });
		await settle();

		expect([windowGround(), terminalGround("P1")]).toEqual([GRUVBOX, GRUVBOX]);
	});

	it("keeps the theme given last when an older answer comes after", async () => {
		const { hub } = await t1InFront("catppuccin-mocha", false, ORIGINS[1]!);
		const late = held();
		onTestFinished(() => late.release());
		hub.answers.set(OF_T1, async () => {
			await late.promise;
			return cascade("catppuccin-mocha", false, "gruvbox-dark");
		});
		hub.hear({ type: "CONFIG_CHANGED", scope: "channel", channelId: "T1" });
		await settle();
		hub.answers.set(OF_T1, () => cascade("catppuccin-mocha", false, "gruvbox-dark", "dracula"));
		hub.hear({ type: "CONFIG_CHANGED", scope: "channel", channelId: "T1" });
		await settle();
		expect(windowGround()).toBe(DRACULA);

		late.release();
		await settle();

		expect(windowGround()).toBe(DRACULA);
	});

	it("takes the new colours of its theme when that theme was edited", async () => {
		const { hub } = await t1InFront("catppuccin-mocha");
		const nord = BUNDLED_THEMES.nord!;
		const edited = { ...nord, colors: { ...nord.colors, background: "#101820" } };
		hub.answers.set("GET /api/themes", () =>
			json(Object.values({ ...BUNDLED_THEMES, nord: edited })),
		);

		hub.hear({ type: "CONFIG_CHANGED", scope: "appearance" });
		await settle();

		expect([windowGround(), terminalGround("P1")]).toEqual(["#101820", "#101820"]);
	});

	it.each([
		{ from: "its host", host: "gone", own: undefined },
		{ from: "the terminal itself", host: undefined, own: "gone" },
	])(
		"shows the global theme, not the previous terminal's, when $from names one the hub lacks",
		async ({ host, own }) => {
			const { hub } = await t1InFront("catppuccin-mocha");
			hub.answers.set(`GET /api/config/cascade?host_id=${HOST_B}&channel_id=T2`, () =>
				cascade("catppuccin-mocha", false, host, own),
			);

			await showTab(1);

			expect([windowGround(), terminalGround("P2")]).toEqual([MOCHA, MOCHA]);
		},
	);

	it("takes its theme with it when its tab, the last one, closes", async () => {
		await mountWindow({
			hosts: [alphaIn("nord")],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
			answers: {
				"GET /api/config/cascade": () => cascade("catppuccin-mocha", false),
				[OF_T1]: () => cascade("catppuccin-mocha", false, "nord"),
			},
		});
		expect(windowGround()).toBe(NORD);

		document.querySelector<HTMLElement>(".tab__close")?.click();

		await vi.waitFor(() => expect(windowGround()).toBe(MOCHA));
	});

	it("keeps its theme in the window while an empty pane beside it is active, not in another tab", async () => {
		await mountWindow({
			hosts: [alphaIn("nord")],
			channels: [live("T1")],
			layout: {
				tabs: [
					{ id: "TAB1", root: split("vertical", term("T1", "P1"), vacant("E1")) },
					{ id: "TAB2", root: vacant("E2") },
				],
			},
			answers: {
				"GET /api/config/cascade": () => cascade("catppuccin-mocha", false),
				[OF_T1]: () => cascade("catppuccin-mocha", false, "nord"),
			},
		});
		focusPane("P1").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		await settle();
		expect(windowGround()).toBe(NORD);

		pane("E1")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		await settle();
		expect(windowGround()).toBe(NORD);

		await showTab(1);
		expect(windowGround()).toBe(MOCHA);
	});

	async function openAppearance(): Promise<void> {
		await press(",", { ctrl: true });
		await click("Appearance");
	}

	/** The card of a theme, in Settings. */
	function themeCard(theme: string): Promise<HTMLElement> {
		return vi.waitFor(() => {
			const found = document.querySelector<HTMLElement>(`.theme-card[title="${theme}"]`);
			if (found === null) throw new Error(`no ${theme} card`);
			return found;
		});
	}

	it("keeps its theme when a global one is picked without a preview", async () => {
		await t1InFront("catppuccin-mocha");
		focusPane("P1");

		await openAppearance();
		(await themeCard("dracula")).click();
		await settle();

		expect(windowGround()).toBe(NORD);
		document.querySelector<HTMLElement>(".settings-close")?.click();
		await showTab(1);
		expect(windowGround()).toBe(DRACULA);
	});

	it("keeps its theme when Settings give one to another host, or take it back", async () => {
		const { hub } = await t1InFront("catppuccin-mocha");
		useSettingsStore().openAt({
			hostId: HOST_B,
			channelId: null,
			category: "appearance",
			scope: "host",
		});
		(await themeCard("dracula")).click();
		await vi.waitFor(() =>
			expect(hub.calls("PATCH", `/api/hosts/${HOST_B}/profile`)).toHaveLength(1),
		);
		expect(windowGround()).toBe(NORD);

		document.querySelector<HTMLElement>(".scope-override-reset")?.click();
		await vi.waitFor(() =>
			expect(hub.calls("PATCH", `/api/hosts/${HOST_B}/profile`)).toHaveLength(2),
		);

		expect(windowGround()).toBe(NORD);
	});

	it("comes back in its theme when Settings close on a global theme chosen there", async () => {
		await t1InFront("catppuccin-mocha");
		focusPane("P1");
		await openAppearance();
		const card = await themeCard("dracula");

		card.dispatchEvent(new MouseEvent("mouseenter"));
		card.click();
		await vi.waitFor(() =>
			expect([windowGround(), terminalGround("P1")]).toEqual([DRACULA, DRACULA]),
		);
		document.querySelector<HTMLElement>(".settings-close")?.click();

		await vi.waitFor(() => expect(windowGround()).toBe(NORD));
		expect(useThemeStore().currentTheme?.name).toBe("dracula");
	});
});

// The shared menu's keys against the window's (#1378): what is pressed in a menu is the menu's,
// and stays its own until it is released.
describe("the keys pressed in a menu", () => {
	const OPS: HostRow = { ...BRAVO, host_group_id: "G1" };
	const open = async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, OPS],
			hostGroups: [{ id: "G1", name: "ops" }],
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		focusPane("P1");
		return { hub };
	};
	const menu = () => document.querySelector("[data-app-menu]");
	const openMenu = async () => {
		await rightClick(document.querySelector(".group-header"));
		expect(menu()?.contains(document.activeElement)).toBe(true);
	};
	const DELETE = "/api/host-groups/G1";
	const question = () => document.querySelector(".group-action-dialog");
	/** Happy DOM does not click a native button as the default action of Enter. */
	const enter = async (repeat = false) => {
		const at = document.activeElement;
		const event = await press("Enter", { repeat });
		if (!event.defaultPrevented && at instanceof HTMLButtonElement) at.click();
		await settle();
	};

	it("leave the group's question unanswered while Enter is held, and answer it once pressed again", async () => {
		const { hub } = await open();
		const reached: string[] = [];
		pane("P1")?.addEventListener("keydown", (event) => reached.push(event.key));
		await openMenu();
		await press("End");
		expect(document.activeElement?.textContent?.trim()).toBe("Delete Group");
		await enter();
		expect(question()).not.toBeNull();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		await enter(true);
		expect(question()).not.toBeNull();
		button("Delete", question() as Element)?.focus();
		await enter(true);
		await enter(true);
		expect(question()).not.toBeNull();
		expect(hub.calls("DELETE", DELETE)).toHaveLength(0);
		expect(reached).toEqual([]);

		await press("Enter", { phase: "keyup" });
		await enter();
		await vi.waitFor(() => expect(question()).toBeNull());
		expect(hub.calls("DELETE", DELETE)).toHaveLength(1);
		// Held on after the question has gone, it reaches nothing.
		focusPane("P1");
		expect((await press("Enter", { repeat: true })).defaultPrevented).toBe(true);
	});

	it("keep a held Escape from the terminal behind", async () => {
		await open();
		const reached: string[] = [];
		pane("P1")?.addEventListener("keydown", (event) => reached.push(event.key));
		await rightClick(document.querySelector(".rail-hosts"));
		await press("Escape");
		expect(menu()).toBeNull();
		focusPane("P1");
		await press("Escape", { repeat: true });
		await press("Escape", { repeat: true });
		expect(reached).toEqual([]);
		await press("Escape", { phase: "keyup" });
		await press("Escape");
		expect(reached).toEqual(["Escape"]);
	});

	it("reach neither the terminal nor the window's shortcuts", async () => {
		const { hub } = await open();
		const reached: string[] = [];
		pane("P1")?.addEventListener("keydown", (event) => reached.push(event.key));
		await openMenu();
		const sent = hub.sent.length;
		for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "x"]) await press(key);
		const settings = await press(",", { ctrl: true });
		expect(settings.defaultPrevented).toBe(true);
		const profile = await press("1", { ctrl: true, shift: true });
		expect(profile.defaultPrevented).toBe(true);
		expect(dialogs()).toEqual([]);
		expect(menu()?.contains(document.activeElement)).toBe(true);
		// And with the keyboard on the menu itself, as while none of its entries can be used.
		(menu() as HTMLElement).focus();
		await press(",", { ctrl: true, phase: "keyup" });
		expect((await press(",", { ctrl: true })).defaultPrevented).toBe(true);
		expect(dialogs()).toEqual([]);
		await press("Escape");
		expect(reached).toEqual([]);
		expect(hub.sent).toHaveLength(sent);

		await press("Escape", { phase: "keyup" });
		await press(",", { ctrl: true, phase: "keyup" });
		await press(",", { ctrl: true });
		expect(dialogs()).toEqual(["Settings"]);
	});

	it("go nowhere once the group its menu is for is gone: the menu closes", async () => {
		await open();
		await openMenu();
		useHostsStore().hostGroups = [];
		await settle();
		expect(menu()).toBeNull();
		expect(paneWithKeyboard()).toBe("P1");
	});
});

describe("a tab's menu", () => {
	const tab = (id: string) => document.querySelector<HTMLElement>(`[data-tab-id="${id}"]`);
	const entry = (text: string) =>
		[...document.querySelectorAll<HTMLButtonElement>(".ctx-menu .app-menu-item")].find(
			(el) => el.textContent?.trim() === text,
		);
	const tabsOf = (...ids: string[]) =>
		ids.map((id) => ({ id: `TAB-${id}`, root: term(id, `P-${id}`) }));
	const labels = () => tabs().map(({ label }) => label);
	const front = () =>
		tabs()
			.filter(({ selected }) => selected)
			.map(({ label }) => label);

	async function choose(tabId: string, text: string): Promise<void> {
		await rightClick(tab(tabId));
		const item = entry(text);
		if (item === undefined || item.disabled) throw new Error(`"${text}" cannot be chosen`);
		item.click();
		await settle();
	}

	/** Two terminals of alpha and one of bravo, alpha in view, its first tab in front. */
	const twoHosts = (setup: Partial<WindowSetup> = {}) =>
		mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("A1"), live("A2"), live("B1", HOST_B)],
			layout: { tabs: tabsOf("A1", "A2", "B1") },
			...setup,
		});

	describe("acts on the tab it was opened on, and on its host (#1429)", () => {
		it.each([
			["Split Right", "vertical"],
			["Split Down", "horizontal"],
		])(
			"%s splits a tab behind, which comes to the front with the keyboard",
			async (text, direction) => {
				await twoHosts();
				focusPane("P-A1");

				await choose("TAB-A2", text);

				expect(splitAround("P-A2")).toEqual({ direction, halves: [["P-A2"], ["empty"]] });
				expect(splitAround("P-A1")).toBeNull();
				expect(front()).toEqual(["A2"]);
				expect(paneWithKeyboard()).toBe("P-A2");
			},
		);

		it("counts the panes of its own tab, not of the one in front", async () => {
			await twoHosts({
				ui: { panes: { maxPanes: 2 } },
				layout: {
					tabs: [
						{ id: "TAB-A1", root: split("vertical", term("A1", "P-A1"), vacant("V1")) },
						...tabsOf("A2"),
					],
				},
			});

			await choose("TAB-A2", "Split Right");
			expect(useToastStore().messages).toEqual([]);
			expect(splitAround("P-A2")?.halves).toEqual([["P-A2"], ["empty"]]);

			tab("TAB-A1")?.click();
			await settle();
			await choose("TAB-A2", "Split Right");
			expect(useToastStore().messages).toHaveLength(1);
			expect(front()).toEqual(["A1"]);
		});

		it("sets and unsets the welcome tab of its own host", async () => {
			const { hub } = await twoHosts();

			await choose("TAB-B1", "Set as Welcome Tab");
			expect(hub.calls("PUT", `/api/hosts/${HOST_B}/welcome`).map((c) => c.body)).toEqual([
				{ channel_id: "B1" },
			]);
			expect(hub.calls("PUT", `/api/hosts/${HOST_A}/welcome`)).toEqual([]);
			expect(tab("TAB-B1")?.querySelector(".tab__welcome-star")).toBeTruthy();

			await choose("TAB-B1", "Unset Welcome Tab");
			expect(hub.calls("DELETE", `/api/hosts/${HOST_B}/welcome`)).toHaveLength(1);
			expect(tab("TAB-B1")?.querySelector(".tab__welcome-star")).toBeNull();
		});

		it("leaves the other host's welcome tab when it sets one", async () => {
			await twoHosts({
				channels: [{ ...live("A1"), welcome: true }, live("A2"), live("B1", HOST_B)],
			});

			await choose("TAB-B1", "Set as Welcome Tab");

			for (const id of ["TAB-A1", "TAB-B1"])
				expect(tab(id)?.querySelector(".tab__welcome-star"), id).not.toBeNull();
		});

		it("renames a terminal of another host, and gives it back its own title", async () => {
			await twoHosts();

			await choose("TAB-B1", "Rename");
			const field = tab("TAB-B1")?.querySelector<HTMLInputElement>("input.tab-rename-input");
			if (field == null) throw new Error("no field");
			field.value = "Build";
			field.dispatchEvent(new Event("input", { bubbles: true }));
			await press("Enter", {}, field);
			await settle();
			expect(labels()).toEqual(["A1", "A2", "Build"]);

			await choose("TAB-B1", "Reset Title to Dynamic");
			expect(labels()).toEqual(["A1", "A2", "B1"]);
			await rightClick(tab("TAB-B1"));
			expect(entry("Reset Title to Dynamic")?.disabled).toBe(true);
		});

		it("splits a tab of another host, and brings it to the front", async () => {
			await twoHosts();

			await choose("TAB-B1", "Split Right");

			expect(splitAround("P-B1")?.halves).toEqual([["P-B1"], ["empty"]]);
			expect(front()).toEqual(["B1"]);
		});

		// "Open in Current Tab" can show a terminal in a second tab.
		it("splits and renames its own tab when the one in front shows the same terminal", async () => {
			await twoHosts({
				layout: {
					tabs: [
						{ id: "TAB-1", root: term("A1", "P-1") },
						{ id: "TAB-2", root: term("A1", "P-2") },
						{ id: "TAB-3", root: term("A1", "P-3") },
					],
				},
			});

			await choose("TAB-2", "Split Right");
			expect(splitAround("P-1")).toBeNull();
			expect(splitAround("P-2")?.halves).toEqual([["P-2"], ["empty"]]);
			expect(tab("TAB-2")?.getAttribute("aria-selected")).toBe("true");

			await choose("TAB-3", "Rename");
			expect(document.querySelector("input.tab-rename-input")?.closest("[data-tab-id]")).toBe(
				tab("TAB-3"),
			);
		});

		it.each(["P-1", "P-2"])("splits %s, last used of two showing its terminal", async (used) => {
			const root = split("vertical", term("A2", "P-1"), term("A2", "P-2"));
			await twoHosts({
				ui: { startup: { autoOpenWelcome: false } },
				layout: { tabs: [...tabsOf("A1"), { id: "TAB-2", root, activePane: used }] },
			});

			await choose("TAB-2", "Split Down");

			expect(splitAround(used)).toEqual({
				direction: "horizontal",
				halves: [[used], ["empty"]],
			});
			expect(paneWithKeyboard()).toBe(used);
		});

		// Tab moves the keyboard to a pane without making it the active one.
		it("splits by its chord the pane the keyboard is in, of two showing its terminal", async () => {
			const root = split("vertical", term("A2", "P-1"), term("A2", "P-2"));
			await twoHosts({
				ui: { startup: { autoOpenWelcome: false } },
				layout: { tabs: [{ id: "TAB-2", root, activePane: "P-2" }] },
			});
			focusPane("P-1");

			await press("+", { alt: true, shift: true, code: "Equal" });

			expect(splitAround("P-1")?.halves).toEqual([["P-1"], ["empty"]]);
		});

		it("gives the terminal it splits the keyboard an empty pane beside it had", async () => {
			const root = split("vertical", term("A2", "P-1"), vacant("V-1"));
			await twoHosts({
				ui: { startup: { autoOpenWelcome: false } },
				layout: { tabs: [...tabsOf("A1"), { id: "TAB-2", root }], active: 1 },
			});
			emptyPaneShown()?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			focusEmptyPane();
			await settle();
			tab("TAB-A1")?.click();
			await settle();

			await choose("TAB-2", "Split Down");

			expect(splitAround("P-1")).toEqual({
				direction: "horizontal",
				halves: [["P-1"], ["empty"]],
			});
			expect(paneWithKeyboard()).toBe("P-1");
		});

		it("sets another welcome tab on a host in place of the one it had", async () => {
			await twoHosts({
				channels: [
					{ ...live("A1"), welcome: true },
					{ ...live("B1", HOST_B), welcome: true },
					live("B2", HOST_B),
				],
				layout: { tabs: tabsOf("A1", "B1", "B2") },
			});

			await choose("TAB-B2", "Set as Welcome Tab");

			const starred = [...document.querySelectorAll(".tab__welcome-star")].map((star) =>
				star.closest("[data-tab-id]")?.getAttribute("data-tab-id"),
			);
			expect(starred).toEqual(["TAB-A1", "TAB-B2"]);
		});

		it("unsets a welcome tab and leaves the other host's", async () => {
			await twoHosts({
				channels: [
					{ ...live("A1"), welcome: true },
					live("A2"),
					{ ...live("B1", HOST_B), welcome: true },
				],
			});

			await choose("TAB-B1", "Unset Welcome Tab");

			expect(tab("TAB-A1")?.querySelector(".tab__welcome-star")).toBeTruthy();
			expect(tab("TAB-B1")?.querySelector(".tab__welcome-star")).toBeNull();
		});

		describe("configures a terminal of another host", () => {
			const command = {
				shell: "/bin/b",
				cwd: "/srv",
				args: ["--login", "-i"],
				icon: "database",
				direct_process: true,
			};
			const configured = (setup: Partial<WindowSetup> = {}, b1 = live("B1", HOST_B)) =>
				twoHosts({
					channels: [{ ...live("A1"), shell: "/bin/a" }, live("A2"), { ...b1, ...command }],
					...setup,
				});
			const dialog = () => document.querySelector(".configure-command") as HTMLElement;
			const field = (id: string) =>
				dialog().querySelector<HTMLInputElement>(`#command-${id}`) as HTMLInputElement;
			const applies = () =>
				["Apply", "Apply & Restart"].map(
					(n) => !(button(n, dialog()) as HTMLButtonElement).disabled,
				);
			/** For each field, whether it takes nothing. */
			const locked = () =>
				["program", "args", "cwd", "icon"]
					.map(field)
					.concat(dialog().querySelector<HTMLInputElement>('[type="checkbox"]') as HTMLInputElement)
					.map((el) => el.disabled || el.readOnly === true);
			async function type(id: string, text: string): Promise<void> {
				field(id).value = text;
				field(id).dispatchEvent(new Event("input", { bubbles: true }));
				await settle();
			}

			it("saves what was changed, and keeps the rest of its command", async () => {
				const { hub } = await configured();
				await choose("TAB-B1", "Configure Command");
				const indexed = () =>
					hub.calls("GET", "/api/channels").filter((c) => !c.query.has("host_id")).length;
				const before = indexed();

				await type("cwd", "/var");
				await click("Apply");

				expect(hub.calls("PATCH", "/api/channels/B1").map((c) => c.body)).toEqual([
					{ ...command, cwd: "/var" },
				]);
				expect(hub.calls("PATCH", "/api/channels/A1")).toEqual([]);
				expect(hub.rest.filter((c) => c.path.endsWith("/restart"))).toEqual([]);
				expect(hub.frames("SPAWN")).toEqual([]);
				expect(dialog()).toBeNull();
				// What its pane knows of it is read again.
				expect(indexed()).toBe(before + 1);
			});

			// It runs: brought back as an ended one, the hub would refuse it.
			it("restarts it where it runs, once its command is saved", async () => {
				const saved = held();
				const { hub } = await configured({
					answers: { "PATCH /api/channels/B1": () => saved.promise.then(() => undefined) },
				});
				const restarts = () => hub.calls("POST", "/api/channels/B1/restart").length;
				await choose("TAB-B1", "Configure Command");
				await type("cwd", "/var");

				await click("Apply & Restart");
				expect(hub.calls("PATCH", "/api/channels/B1")).toHaveLength(1);
				expect(restarts()).toBe(0);
				saved.release();
				await settle();

				expect(restarts()).toBe(1);
				expect(hub.frames("SPAWN")).toEqual([]);
			});

			it("brings an ended one back on its own host", async () => {
				const { hub } = await configured({}, ended("B1", HOST_B));
				await choose("TAB-B1", "Configure Command");
				await type("cwd", "/var");

				await click("Apply & Restart");
				await vi.waitFor(() => expect(hub.frames("SPAWN")).toHaveLength(1));

				expect(hub.calls("PATCH", "/api/channels/B1").map((c) => c.body)).toEqual([
					{ ...command, cwd: "/var" },
				]);

				expect(hub.frames("SPAWN")[0]).toMatchObject({ hostId: HOST_B, reuseChannelId: "B1" });
			});

			it("applies nothing until its command is read", async () => {
				const read = held();
				await configured({
					answers: { "GET /api/channels/B1": () => read.promise.then(() => undefined) },
				});
				await choose("TAB-B1", "Configure Command");
				// Typed now, it would be lost to the answer.
				expect(locked()).toEqual([true, true, true, true, true]);
				expect(applies()).toEqual([false, false]);

				// Closed, and opened on another terminal, before the hub answers.
				await click("Cancel", dialog());
				await choose("TAB-A1", "Configure Command");
				read.release();
				await settle();
				expect(field("program").value).toBe("/bin/a");
				expect(applies()).toEqual([true, true]);
				expect(locked()).toEqual([false, false, false, false, false]);
			});

			it("keeps the keyboard in its first field once its command is read", async () => {
				const read = held();
				await configured({
					answers: { "GET /api/channels/B1": () => read.promise.then(() => undefined) },
				});
				await choose("TAB-B1", "Configure Command");
				read.release();
				await settle();

				expect(field("program").value).toBe("/bin/b");
				expect(document.activeElement).toBe(field("program"));
			});

			it("restarts the terminal it was asked for, though opened on another since", async () => {
				const saved = held();
				const { hub } = await configured({
					answers: { "PATCH /api/channels/B1": () => saved.promise.then(() => undefined) },
				});
				await choose("TAB-B1", "Configure Command");
				await click("Apply & Restart");
				await click("Cancel", dialog());
				await choose("TAB-A1", "Configure Command");
				saved.release();
				await settle();

				expect(hub.rest.filter((c) => c.path.endsWith("/restart")).map((c) => c.path)).toEqual([
					"/api/channels/B1/restart",
				]);
				expect(field("program").value).toBe("/bin/a");
			});

			it.each<[string, () => Response | Promise<undefined>]>([
				["refuses", () => json({ error: { code: "INTERNAL" } }, 500)],
				["cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
			])("says it could not read its command when the hub %s", async (_, answer) => {
				await configured({ answers: { "GET /api/channels/B1": answer } });
				await choose("TAB-B1", "Configure Command");

				expect(dialog().textContent).toContain("Could not read this terminal's configuration");
				expect(locked()).toEqual([true, true, true, true, true]);
				expect(applies()).toEqual([false, false]);
			});

			it("restarts nothing when the hub refuses its command, and says so", async () => {
				const { hub } = await configured({
					answers: {
						"PATCH /api/channels/B1": () => json({ error: { code: "VALIDATION_ERROR" } }, 400),
					},
				});
				await choose("TAB-B1", "Configure Command");
				await type("cwd", "/var");

				await click("Apply & Restart");

				expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
					"Failed to save configuration",
				);
				expect(hub.frames("SPAWN")).toEqual([]);
				expect(field("cwd").value).toBe("/var");
				expect(hub.rest.filter((c) => c.path.endsWith("/restart"))).toEqual([]);
			});

			it("leaves the dialog opened on another terminal since when Apply is answered", async () => {
				const saved = held();
				const { hub } = await configured({
					answers: { "PATCH /api/channels/B1": () => saved.promise.then(() => undefined) },
				});
				await choose("TAB-B1", "Configure Command");
				await click("Apply");
				expect(hub.calls("PATCH", "/api/channels/B1")).toHaveLength(1);
				await click("Cancel", dialog());
				await choose("TAB-A1", "Configure Command");
				saved.release();
				await settle();

				expect(field("program").value).toBe("/bin/a");
			});
		});

		it("offers nothing that needs a terminal on a tab that holds none", async () => {
			await twoHosts({ layout: { tabs: [...tabsOf("A1"), { id: "TAB-V", root: vacant("V1") }] } });

			await rightClick(tab("TAB-V"));

			for (const text of [
				"Rename",
				"Configure Command",
				"Set as Welcome Tab",
				"Split Right",
				"Split Down",
			])
				expect(entry(text)?.disabled, text).toBe(true);
			expect(entry("Close")?.disabled).toBe(false);
		});
	});

	describe("closes several tabs, and counts those that will close (#1436)", () => {
		const perHost = { tabs: { scope: "perHost" } };
		const question = () => document.querySelector(".confirm-dialog")?.textContent ?? "";

		it("offers only Close All on the only tab the bar shows", async () => {
			await twoHosts({ ui: perHost, layout: { tabs: tabsOf("A1", "B1") } });

			await rightClick(tab("TAB-A1"));

			expect(entry("Close Others")?.disabled).toBe(true);
			expect(entry("Close to the Right")?.disabled).toBe(true);
			expect(entry("Close All")?.disabled).toBe(false);
		});

		it.each([
			["Close Others", "TAB-A1", "Close 1 other tab?", ["A1"]],
			["Close All", "TAB-A1", "Close 2 tabs?", []],
		])("%s asks about the tabs of the host in view", async (text, on, title, left) => {
			await twoHosts({ ui: perHost, layout: { tabs: tabsOf("A1", "B1", "A2") } });

			await choose(on, text);

			expect(question()).toContain(title);
			await click("Close", document.querySelector(".confirm-dialog") as Element);
			expect(labels()).toEqual(left);
			// The other host's tab, out of the bar, is still open.
			document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${HOST_B}"]`)?.click();
			await settle();
			expect(labels()).toEqual(["B1"]);
		});

		it("counts every tab where the bar shows every host's", async () => {
			await twoHosts();

			await choose("TAB-A1", "Close Others");

			expect(question()).toContain("Close 2 other tabs?");
		});

		// A tab of three terminals, one of them ended: neither all the terminals nor those running
		// are as many as the tabs.
		it.each([
			["en", "Close Others", "Close 1 other tab?", "Terminals still running will keep running."],
			["en", "Close All", "Close 2 tabs?", "Terminals still running will keep running."],
			[
				"fr",
				"Fermer les autres onglets",
				"Fermer 1 autre onglet ?",
				"Les terminaux encore actifs continueront de fonctionner.",
			],
			[
				"fr",
				"Fermer tous les onglets",
				"Fermer 2 onglets ?",
				"Les terminaux encore actifs continueront de fonctionner.",
			],
		])(
			"names the tabs it counts, one of them split (%s, %s)",
			async (language, text, title, line) => {
				await twoHosts({
					channels: [live("A1"), live("A2"), ended("A3"), live("B1", HOST_B)],
					layout: {
						tabs: [
							{
								id: "TAB-1",
								root: split(
									"vertical",
									term("A1", "P-1"),
									split("horizontal", term("A2", "P-2"), term("A3", "P-3")),
								),
								activePane: "P-1",
							},
							...tabsOf("B1"),
						],
					},
				});
				await useDisplayLanguageStore().choose(language);
				await settle();

				await choose("TAB-B1", text);

				const asked = question().replace(/\s+/g, " ");
				expect(asked).toContain(title);
				expect(asked).toContain(line);
			},
		);

		it("Close Others brings its own tab to the front, past one the bar does not show", async () => {
			await twoHosts({
				ui: { tabs: { scope: "perHost", confirmCloseOthers: false } },
				layout: { tabs: tabsOf("B1", "A1", "A2"), active: 1 },
			});

			await choose("TAB-A2", "Close Others");

			expect(tabs()).toEqual([{ label: "A2", selected: true }]);
			expect(panesShown()).toEqual(["P-A2"]);
		});

		it("Close Others keeps the tab it was asked for when one closes behind the question", async () => {
			const { hub } = await twoHosts({
				ui: { onChannelDead: "close" },
				layout: { tabs: tabsOf("A1", "A2", "B1") },
			});
			await choose("TAB-A2", "Close Others");

			hub.hear({
				type: "CHANNEL_STATE",
				channelId: "A1",
				sessionId: `S-${HOST_A}`,
				status: "dead",
			});
			await settle();
			expect(labels()).toEqual(["A2", "B1"]);
			await click("Close", document.querySelector(".confirm-dialog") as Element);

			expect(labels()).toEqual(["A2"]);
		});

		it("Close to the Right reaches past a tab the bar does not show, and leaves it", async () => {
			await twoHosts({ ui: perHost, layout: { tabs: tabsOf("A1", "B1", "A2") } });

			await choose("TAB-A1", "Close to the Right");

			expect(labels()).toEqual(["A1"]);
			document.querySelector<HTMLElement>(`.badge-wrapper[data-host-id="${HOST_B}"]`)?.click();
			await settle();
			expect(labels()).toEqual(["B1"]);
		});

		it("Close to the Right is off on the last tab shown, and keeps the one in front", async () => {
			await twoHosts({ ui: perHost, layout: { tabs: tabsOf("A1", "A2", "A3", "B1") } });
			await rightClick(tab("TAB-A3"));
			expect(entry("Close to the Right")?.disabled).toBe(true);
			await press("Escape");

			await choose("TAB-A2", "Close to the Right");

			expect(tabs()).toEqual([
				{ label: "A1", selected: true },
				{ label: "A2", selected: false },
			]);
		});

		it("Close All keeps each tab showing the welcome terminal, in any of its panes", async () => {
			await twoHosts({
				ui: { startup: { autoOpenWelcome: false } },
				channels: [{ ...live("A1"), welcome: true }, live("A2"), live("B1", HOST_B)],
				layout: {
					tabs: [
						{
							id: "TAB-1",
							root: split("vertical", term("A1", "P-1"), term("A2", "P-2")),
							activePane: "P-2",
						},
						{ id: "TAB-2", root: term("A1", "P-3") },
						...tabsOf("B1"),
					],
				},
			});

			expect(labels()).toEqual(["A2", "A1", "B1"]);
			await choose("TAB-1", "Close All");
			expect(question()).toContain("Close 1 tab?");
			await click("Close", document.querySelector(".confirm-dialog") as Element);

			expect(labels()).toEqual(["A2", "A1"]);
			// Both tabs left show the welcome terminal, the first in a pane that is not the active one.
			await rightClick(tab("TAB-1"));
			expect(entry("Close All")?.disabled).toBe(true);
		});

		it("keeps every host's welcome tab, and offers no Close All for those alone", async () => {
			await twoHosts({
				channels: [
					{ ...live("A1"), welcome: true },
					live("A2"),
					{ ...live("B1", HOST_B), welcome: true },
				],
			});

			await choose("TAB-A1", "Close All");
			expect(question()).toContain("Close 1 tab?");
			await click("Close", document.querySelector(".confirm-dialog") as Element);

			expect(labels()).toEqual(["A1", "B1"]);
			await rightClick(tab("TAB-A1"));
			expect(entry("Close All")?.disabled).toBe(true);
		});
	});

	describe("brings to the front a tab the bar shows once the one in front closes (#1440)", () => {
		it.each([
			["the first: the next shown", ["A1", "B1", "A2"], "A1", ["A2"], "A2"],
			["the last: the previous shown", ["A1", "A2", "B1", "A3"], "A3", ["A1", "A2"], "A2"],
			["one between two: the next", ["A1", "B1", "A2", "A3"], "A2", ["A1", "A3"], "A3"],
			["the only one shown: the next of all", ["B1", "A1", "B2"], "A1", [], "B2"],
			["the only one shown, last: the previous of all", ["B1", "B2", "A1"], "A1", [], "B2"],
		])("closing %s", async (_, ids, closed, bar, next) => {
			await twoHosts({
				channels: ids.map((id) => live(id, id.startsWith("A") ? HOST_A : HOST_B)),
				ui: { tabs: { scope: "perHost" } },
				layout: { tabs: tabsOf(...ids), active: ids.indexOf(closed) },
			});

			await choose(`TAB-${closed}`, "Close");

			expect(labels()).toEqual(bar);
			expect(front()).toEqual(bar.filter((label) => label === next));
			expect(panesShown()).toEqual([`P-${next}`]);
		});

		it("Close All leaves the welcome tab in front, not another host's tab", async () => {
			await twoHosts({
				channels: [{ ...live("A1"), welcome: true }, live("A2"), live("B1", HOST_B)],
				ui: {
					tabs: { scope: "perHost", confirmCloseAll: false },
					startup: { autoOpenWelcome: false },
				},
				layout: { tabs: tabsOf("B1", "A1", "A2"), active: 2 },
			});

			await choose("TAB-A2", "Close All");

			expect(tabs()).toEqual([{ label: "A1", selected: true }]);
		});
	});
});

describe("a device someone disconnected (#96)", () => {
	it("says so over the window until Reconnect loads the page again", async () => {
		const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
		onTestFinished(() => reload.mockRestore());
		const { hub } = await mountWindow();
		await press("/", { ctrl: true, code: "Slash" });
		expect(dialogs()).toEqual(["Keyboard shortcuts"]);
		hub.hear({ type: "DISCONNECTED" });
		await settle();

		const said = document.querySelector(".device-disconnected-dialog")?.textContent;
		expect(said?.replace(/\s+/g, " ").trim()).toBe(
			"This device was disconnectedSomeone disconnected it from Lasterm’s list of devices. Your terminals keep running on the computer.Reconnect",
		);
		expect(document.activeElement).toBe(button("Reconnect"));
		await press("Escape");
		expect(document.querySelector(".device-disconnected-dialog")).not.toBeNull();
		expect(reload).not.toHaveBeenCalled();

		await click("Reconnect");
		expect(reload).toHaveBeenCalledTimes(1);
		// The page is on its way out: it does not connect by itself.
		expect(hub.frames("AUTH")).toHaveLength(1);
	});

	it("does not connect again for a terminal that opens", async () => {
		const { hub } = await mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1")],
			ui: { tabs: { scope: "perHost" } },
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] },
		});
		hub.hear({ type: "DISCONNECTED" });
		await settle();
		const dialed = vi.fn(() => Promise.resolve());
		hub.dialing = dialed;

		await click("Open new terminal");

		expect(tabs()).toHaveLength(2);
		expect(dialed).not.toHaveBeenCalled();
		expect(hub.frames("SPAWN")).toEqual([]);
	});

	it("leaves another window of the same browser able to connect", async () => {
		const { hub } = await mountWindow();
		hub.hear({ type: "DISCONNECTED" });
		await settle();

		// Another window is another page, with the browser's storage.
		const storage = { ...localStorage };
		vi.resetModules();
		const another = await import("./App.fixture.js");
		onTestFinished(() => another.unmountWindow());
		// The mount puts a token of its own there: the one left is read before.
		expect(storage.lasterm_token).toBe("a".repeat(64));
		const second = await another.mountWindow({ storage });

		// Both windows talk to the socket double of this file, whose hub is the first one.
		const token = "a".repeat(64);
		expect(hub.frames("AUTH").map((frame) => frame.token)).toEqual([token, token]);
		expect(second.root.querySelector(".app-layout")).not.toBeNull();
		// The first window's dialog, and no other.
		expect(document.querySelectorAll(".device-disconnected-dialog")).toHaveLength(1);
	});
});

// The button that hides the host rail and the terminal list, the arrow that folds the list alone,
// and what floats (#1560). The form itself is tested in utils/side-panels.spec.ts; places and
// sizes, in App.browser.spec.ts.
describe("the host rail and the terminal list, hidden, folded or floating", () => {
	const HIDDEN = "lasterm:panels:hidden";
	const FOLDED = "lasterm:panels:list-folded";
	const rail = () => document.querySelector<HTMLElement>(".host-rail");
	const list = () => document.querySelector<HTMLElement>(".channel-sidebar");
	const host = (id: string) => rail()?.querySelector<HTMLElement>(`[data-host-id="${id}"]`);
	const row = (id: string) => list()?.querySelector<HTMLElement>(`[data-channel-id="${id}"]`);
	const toggle = () => document.querySelector<HTMLElement>(".panels-button button");
	const dot = () => document.querySelector(".panels-button__dot");
	const veil = () => document.querySelector<HTMLElement>(".panels-veil");
	/** What the window shows: which panels, and whether the list floats. */
	const shown = () => ({
		rail: rail()?.style.display !== "none",
		list:
			list()?.style.display === "none"
				? "no"
				: list()?.classList.contains("floating-panel")
					? "floating"
					: "docked",
	});
	const BOTH = { rail: true, list: "docked" };
	const NEITHER = { rail: false, list: "no" };
	const RAIL_ALONE = { rail: true, list: "no" };
	const LIST_FLOATING = { rail: true, list: "floating" };
	const chord = (mods = {}) => press("B", { ctrl: true, shift: true, ...mods });
	const kept = () => [localStorage.getItem(HIDDEN), localStorage.getItem(FOLDED)];

	async function resizeTo(width: number): Promise<void> {
		window.innerWidth = width;
		window.dispatchEvent(new Event("resize"));
		await settle();
	}
	afterEach(() => {
		window.innerWidth = 1024;
	});

	/** Two tabs on alpha, T1 in front, and a terminal of bravo. */
	function open(setup: WindowSetup = {}) {
		return mountWindow({
			hosts: [ALPHA, BRAVO],
			channels: [live("T1"), live("T2"), live("B1", HOST_B)],
			layout: {
				tabs: [
					{ id: "TAB1", root: term("T1", "P1") },
					{ id: "TAB2", root: term("T2", "P2") },
				],
			},
			...setup,
		});
	}
	const openFolded = (setup: WindowSetup = {}) =>
		open({ ...setup, storage: { [FOLDED]: "true", ...setup.storage } });
	/** The list folded, then shown over the panes by its host, which has the keyboard. */
	async function openFloating(setup: WindowSetup = {}) {
		const mounted = await openFolded(setup);
		host(HOST_A)?.focus();
		host(HOST_A)?.click();
		await settle();
		expect(shown()).toEqual(LIST_FLOATING);
		return mounted;
	}
	/** A phone's window, its panels opened by the button. */
	async function openCompact(setup: WindowSetup = {}) {
		window.innerWidth = 390;
		const mounted = await open(setup);
		toggle()?.focus();
		toggle()?.click();
		await settle();
		expect(shown()).toEqual(LIST_FLOATING);
		return mounted;
	}
	async function menuEntry(id: string, name: string): Promise<void> {
		await rightClick(row(id));
		await click(name, document.querySelector("[data-app-menu]") ?? undefined);
		await settle();
	}
	/** Open the dialog of a new group, from the list's own menu. */
	async function addGroup(): Promise<void> {
		await rightClick(list()?.querySelector(".sidebar-list"));
		await click("Add new group");
		await settle();
	}
	/** Press the edge of the rail (0) or of the list (1), and move it. */
	async function drag(edge: number, from: number, to: number): Promise<void> {
		document
			.querySelectorAll(".app-layout > .resize-handle")
			[edge]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: from }));
		document.dispatchEvent(new MouseEvent("mousemove", { clientX: to }));
		await settle();
	}
	async function release(at: number): Promise<void> {
		document.dispatchEvent(new MouseEvent("mouseup", { clientX: at }));
		await settle();
	}
	const listWidth = () =>
		document.querySelector<HTMLElement>(".app-layout")?.style.getPropertyValue("--sidebar-w");
	const sentLayouts = (hub: FakeHub) =>
		hub
			.calls("PUT", "/api/config/ui")
			.map((call) => (call.body as { layout?: unknown }).layout)
			.filter((value) => value !== undefined);

	describe("hiding both", () => {
		it.each<[string, () => Promise<unknown>]>([
			["its button", async () => toggle()?.click()],
			["its chord", () => chord()],
			["the palette's row", () => runPaletteRow("Toggle Sidebar")],
		])("hides both and brings both back, by %s", async (_, act) => {
			await open();
			expect(shown()).toEqual(BOTH);
			await act();
			await settle();
			expect(shown()).toEqual(NEITHER);
			await act();
			await settle();
			expect(shown()).toEqual(BOTH);
		});

		it("works with no tab open", async () => {
			await open({ layout: undefined as never, hosts: [BRAVO], channels: [] });
			expect(tabs()).toEqual([]);
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(NEITHER);
		});

		it("hides once for a chord held down", async () => {
			await open();
			await chord();
			// An odd count: an even one would end where it started.
			await chord({ repeat: true });
			expect(shown()).toEqual(NEITHER);
		});

		// Wrong: one "shown" fact for both.
		it("brings back the rail with the list still folded", async () => {
			await openFolded();
			expect(shown()).toEqual(RAIL_ALONE);
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(NEITHER);
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(RAIL_ALONE);
		});
	});

	describe("what the browser keeps", () => {
		it.each([
			["hidden", { [HIDDEN]: "true" }, NEITHER],
			["folded", { [FOLDED]: "true" }, RAIL_ALONE],
			["a value it does not know", { [HIDDEN]: "yes", [FOLDED]: "1" }, BOTH],
		])("starts from %s", async (_, storage, expected) => {
			await open({ storage });
			expect(shown()).toEqual(expected);
		});

		it("writes the fact its gesture changes, and no other", async () => {
			await open();
			toggle()?.click();
			await settle();
			expect(kept()).toEqual(["true", null]);
			toggle()?.click();
			await settle();
			await click("Fold the terminal list");
			expect(shown()).toEqual(RAIL_ALONE);
			expect(kept()).toEqual(["false", "true"]);
			// Another window hid both meanwhile: this one's pin must not undo it.
			localStorage.setItem(HIDDEN, "true");
			host(HOST_A)?.click();
			await settle();
			await click("Keep the terminal list open");
			expect(kept()).toEqual(["true", "false"]);
			// Nor does its button undo a fold made there.
			localStorage.setItem(FOLDED, "true");
			toggle()?.click();
			await settle();
			expect(kept()).toEqual(["true", "true"]);
			toggle()?.click();
			await settle();
			expect(kept()).toEqual(["false", "true"]);
		});

		it("still works where nothing can be written", async () => {
			await open();
			const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
				throw new Error("full");
			});
			onTestFinished(() => set.mockRestore());
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(NEITHER);
		});

		it("neither follows nor writes it in a compact window", async () => {
			window.innerWidth = 390;
			await open({ storage: { [FOLDED]: "false" } });
			const set = vi.spyOn(Storage.prototype, "setItem");
			onTestFinished(() => set.mockRestore());
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(LIST_FLOATING);
			await press("Escape");
			expect(shown()).toEqual(NEITHER);
			toggle()?.click();
			await settle();
			row("T2")?.click();
			await settle();
			expect(shown()).toEqual(NEITHER);
			expect(kept()).toEqual([null, "false"]);
			expect(set.mock.calls.filter(([key]) => key === HIDDEN || key === FOLDED)).toEqual([]);
			await resizeTo(1024);
			expect(shown()).toEqual(BOTH);
		});

		it("stays hidden in a compact window made wide, when it was kept hidden", async () => {
			window.innerWidth = 390;
			await open({ storage: { [HIDDEN]: "true" } });
			expect(shown()).toEqual(NEITHER);
			await resizeTo(1024);
			expect(shown()).toEqual(NEITHER);
		});
	});

	describe("the list's width", () => {
		it.each([
			["0, with nothing kept", 0, {}, "no", "0px"],
			["0, with an unknown value kept", 0, { [FOLDED]: "?" }, "no", "0px"],
			["0, kept docked", 0, { [FOLDED]: "false" }, "docked", "200px"],
			["260, with nothing kept", 260, {}, "docked", "260px"],
		])("is read from %s", async (_, sidebarWidth, storage, state, width) => {
			await open({ ui: { layout: { sidebarWidth } }, storage: storage as Record<string, string> });
			expect(shown().list).toBe(state);
			expect(listWidth()).toBe(width);
		});

		it("is kept when its edge is dragged shut, which the hub is not told", async () => {
			const { hub } = await open({ ui: { layout: { sidebarWidth: 260 } } });
			await drag(1, 308, 100);
			expect(shown()).toEqual(BOTH);
			await release(100);
			expect(shown()).toEqual(RAIL_ALONE);
			expect(sentLayouts(hub)).toEqual([]);
			host(HOST_A)?.click();
			await settle();
			await click("Keep the terminal list open");
			expect(listWidth()).toBe("260px");
		});

		it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
			["the panels are hidden", () => chord(), () => chord()],
			["the window turns compact", () => resizeTo(500), () => resizeTo(1024)],
		])("is undone when %s during the drag", async (_, interrupt, undo) => {
			const { hub } = await open({ ui: { layout: { sidebarWidth: 260 } } });
			// Released there, it would be kept.
			await drag(1, 308, 348);
			await interrupt();
			await release(348);
			await undo();
			expect(shown()).toEqual(BOTH);
			expect(listWidth()).toBe("260px");
			expect(sentLayouts(hub)).toEqual([]);
			expect(document.body.style.cursor).toBe("");
		});

		it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
			["the panels are hidden", () => chord(), () => chord()],
			["the window turns compact", () => resizeTo(500), () => resizeTo(1024)],
		])(
			"leaves the rail's columns when %s while its edge is dragged",
			async (_, interrupt, undo) => {
				const { hub } = await open();
				const railWidth = () =>
					document.querySelector<HTMLElement>(".app-layout")?.style.getPropertyValue("--rail-w");
				const before = railWidth();
				await drag(0, 48, 200);
				expect(railWidth()).not.toBe(before);
				await interrupt();
				await release(200);
				await undo();
				expect(railWidth()).toBe(before);
				expect(sentLayouts(hub)).toEqual([]);
			},
		);

		// At 600 px beside a 48 px rail, the 400 px list is drawn 352 px wide.
		it("is dragged from where it is drawn, in a window too narrow for it", async () => {
			window.innerWidth = 600;
			const { hub } = await open({ ui: { layout: { sidebarWidth: 400 } } });
			expect(listWidth()).toBe("352px");
			await drag(1, 400, 390);
			expect(listWidth()).toBe("342px");
			document.dispatchEvent(new MouseEvent("mousemove", { clientX: 120 }));
			await release(120);
			expect(shown()).toEqual(RAIL_ALONE);
			expect(sentLayouts(hub)).toEqual([]);
			await resizeTo(1400);
			host(HOST_A)?.click();
			await settle();
			await click("Keep the terminal list open");
			expect(listWidth()).toBe("400px");
		});

		// The 0 of an earlier version, which other browsers still start from.
		it("is not sent for an edge pressed and released in place", async () => {
			const { hub } = await open({
				ui: { layout: { sidebarWidth: 0 } },
				storage: { [FOLDED]: "false" },
			});
			await drag(1, 248, 248);
			await release(248);
			expect(listWidth()).toBe("200px");
			expect(sentLayouts(hub)).toEqual([]);
		});

		it("goes back to its default on a double-click of its edge", async () => {
			await open({ ui: { layout: { sidebarWidth: 260 } } });
			document
				.querySelectorAll(".app-layout > .resize-handle")[1]
				?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			await settle();
			expect(listWidth()).toBe("200px");
		});
	});

	describe("a folded list, shown over the panes", () => {
		it.each<[string, (id: string) => Promise<unknown>]>([
			["a click", async (id) => host(id)?.click()],
			["Enter", (id) => press("Enter", {}, host(id))],
			["Space", (id) => press(" ", {}, host(id))],
		])("shows the terminals of a host chosen by %s", async (_, choose) => {
			await openFolded();
			await choose(HOST_B);
			await settle();
			expect(shown()).toEqual(LIST_FLOATING);
			expect(row("B1")).not.toBeNull();
		});

		it("shows those of the host already selected", async () => {
			await openFloating();
			expect(row("T1")).not.toBeNull();
		});

		it("stays folded for a host chosen in the palette", async () => {
			await openFolded();
			await press("P", { ctrl: true, shift: true });
			// Chosen without a terminal, which would close what floats.
			[...document.querySelectorAll<HTMLElement>(".palette-item")]
				.find((item) => item.textContent?.includes("bravo"))
				?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
			await settle();
			expect(useHostsStore().selectedHostId).toBe(BRAVO.id);
			expect(shown()).toEqual(RAIL_ALONE);
		});

		it.each<[string, () => Promise<unknown>]>([
			["a row clicked", async () => row("T2")?.click()],
			["Open in New Tab", () => menuEntry("T2", "Open in New Tab")],
			["Open in Current Tab", () => menuEntry("T2", "Open in Current Tab")],
			[
				"a new terminal",
				async () => list()?.querySelector<HTMLElement>(".sidebar-header__new-btn")?.click(),
			],
			["the keyboard moved to the pane", async () => focusPane("P1")],
			["Esc", () => press("Escape")],
		])("closes on %s", async (_, act) => {
			await openFloating();
			await act();
			await settle();
			expect(shown()).toEqual(RAIL_ALONE);
		});

		it("stays for a click in the name being changed", async () => {
			await openFloating();
			await menuEntry("T2", "Rename");
			const input = list()?.querySelector<HTMLElement>(".channel-rename-input");
			input?.click();
			await settle();
			expect(shown()).toEqual(LIST_FLOATING);
			expect(document.activeElement).toBe(input);
			expect(tabShown()).toBe("T1");
		});

		it("closes on Restart, chosen in a row's menu", async () => {
			await openFloating({ channels: [live("T1"), ended("T2")] });
			await menuEntry("T2", "Restart");
			expect(shown()).toEqual(RAIL_ALONE);
		});

		it("closes on a press on another tab, which comes to the front", async () => {
			await openFloating();
			const tab = document.querySelectorAll<HTMLElement>('.tab-bar [role="tab"]')[1];
			tab?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			tab?.click();
			await settle();
			expect(shown()).toEqual(RAIL_ALONE);
			expect(tabShown()).toBe("T2");
		});

		it("stays for another host, a menu and a dialog", async () => {
			await openFloating();
			host(HOST_B)?.click();
			await settle();
			expect(shown()).toEqual(LIST_FLOATING);
			await rightClick(row("B1"));
			expect(document.querySelector("[data-app-menu]")).not.toBeNull();
			expect(shown()).toEqual(LIST_FLOATING);
			await press("Escape");
			expect(shown()).toEqual(LIST_FLOATING);
			await addGroup();
			expect(dialogs()).toHaveLength(1);
			expect(shown()).toEqual(LIST_FLOATING);
		});

		// Wrong: the pane's own way of taking the keyboard left as it was.
		it("stays, the keyboard in the rail, when the host's startup terminal comes to the front", async () => {
			await openFolded({
				channels: [live("T1"), live("T2"), { ...live("B1", HOST_B), welcome: true }],
			});
			host(HOST_B)?.focus();
			host(HOST_B)?.click();
			await settle(20);
			expect(tabShown()).toBe("B1");
			expect(shown()).toEqual(LIST_FLOATING);
			expect(document.activeElement).toBe(host(HOST_B));
		});

		it("is hidden with the rail by the button, which then brings back the rail alone", async () => {
			await openFloating();
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(NEITHER);
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(RAIL_ALONE);
		});

		it("is docked by its pin, which is then the arrow and keeps the keyboard", async () => {
			await openFloating();
			const pin = button("Keep the terminal list open");
			pin?.focus();
			pin?.click();
			await settle();
			expect(shown()).toEqual(BOTH);
			expect(document.activeElement).toBe(pin);
			expect(pin?.getAttribute("aria-label")).toBe("Fold the terminal list");
			pin?.click();
			await settle();
			expect(shown()).toEqual(RAIL_ALONE);
			expect(document.activeElement).toBe(host(HOST_A));
		});
	});

	describe("the panels of a compact window", () => {
		it("have neither an arrow nor an edge to drag", async () => {
			await openCompact();
			expect(document.querySelector(".sidebar-header__fold-btn")).toBeNull();
			expect(document.querySelectorAll(".app-layout > .resize-handle")).toHaveLength(0);
		});

		it.each<[string, () => Promise<unknown>]>([
			["the button", async () => toggle()?.click()],
			["a row tapped", async () => row("T2")?.click()],
			["Open in New Tab", () => menuEntry("T2", "Open in New Tab")],
			["Open in Current Tab", () => menuEntry("T2", "Open in Current Tab")],
			[
				"a new terminal",
				async () => list()?.querySelector<HTMLElement>(".sidebar-header__new-btn")?.click(),
			],
			["a profile's shortcut", () => press("1", { ctrl: true, shift: true })],
			["a host chosen in the palette, which opens a terminal", () => runPaletteRow("bravo")],
			["the veil", async () => veil()?.click()],
			["Esc", () => press("Escape")],
			["the chord", () => chord()],
			[
				"files dragged into the window, whose panel opens",
				async () => {
					const event = new DragEvent("dragenter", { bubbles: true });
					Object.defineProperty(event, "dataTransfer", {
						value: { types: ["Files"], files: [], items: [] },
					});
					window.dispatchEvent(event);
				},
			],
		])("close on %s", async (_, act) => {
			await openCompact();
			expect(veil()).not.toBeNull();
			await act();
			await settle();
			expect(shown()).toEqual(NEITHER);
			expect(veil()).toBeNull();
			expect(document.querySelector<HTMLElement>(".terminal-body")?.inert).toBe(false);
		});

		it("close when the window widens", async () => {
			await openCompact({ storage: { [FOLDED]: "true" } });
			await resizeTo(1024);
			expect(shown()).toEqual(RAIL_ALONE);
			expect(veil()).toBeNull();
		});

		it("stay for a host, whose terminals they show", async () => {
			await openCompact();
			host(HOST_B)?.click();
			await settle();
			expect(shown()).toEqual(LIST_FLOATING);
			expect(row("B1")).not.toBeNull();
		});

		it("stay when Esc closes a menu over them", async () => {
			await openCompact();
			await rightClick(row("T2"));
			expect(document.querySelector("[data-app-menu]")).not.toBeNull();
			await press("Escape");
			expect(document.querySelector("[data-app-menu]")).toBeNull();
			expect(shown()).toEqual(LIST_FLOATING);
			// Held on, it still has its one owner.
			await press("Escape", { repeat: true });
			expect(shown()).toEqual(LIST_FLOATING);
		});

		it("take one Esc to close, held down or not, and leave the next to the program", async () => {
			await openCompact();
			focusPane("P1");
			row("T1")?.focus();
			const reached: string[] = [];
			pane("P1")?.addEventListener("keydown", (event) => reached.push(event.key));
			await press("Escape");
			expect(shown()).toEqual(NEITHER);
			focusPane("P1");
			await press("Escape", { repeat: true });
			expect(reached).toEqual([]);
			await press("Escape", { phase: "keyup" });
			await press("Escape");
			expect(reached).toEqual(["Escape"]);
		});

		it("leave a dialog opened from the list its keys, and get the keyboard back from it", async () => {
			await openCompact();
			const had = row("T1");
			had?.focus();
			await addGroup();
			const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
			expect(dialog?.contains(document.activeElement)).toBe(true);
			await chord();
			expect(shown()).toEqual(LIST_FLOATING);
			for (let i = 0; i < 6; i++) await press("Tab");
			expect(dialog?.contains(document.activeElement)).toBe(true);
			// Not its text field, whose Esc is its own in any case.
			dialog?.querySelector<HTMLElement>("button")?.focus();
			await press("Escape");
			await settle();
			expect(dialogs()).toEqual([]);
			expect(shown()).toEqual(LIST_FLOATING);
			expect(document.activeElement).toBe(had);
		});

		it("leave the keyboard to the pane when a dialog ends in a window widened meanwhile", async () => {
			await openCompact({ storage: { [FOLDED]: "true" } });
			row("T1")?.focus();
			await addGroup();
			await resizeTo(1024);
			await press("Escape");
			await settle();
			expect(dialogs()).toEqual([]);
			expect(paneWithKeyboard()).toBe("P1");
		});

		it("keep Tab between them and the button", async () => {
			await openCompact();
			const firstStop = rail()?.querySelector<HTMLElement>('[tabindex="0"], button');
			toggle()?.focus();
			await press("Tab");
			expect(document.activeElement).toBe(firstStop);
			await press("Tab", { shift: true });
			expect(document.activeElement).toBe(toggle());
		});
	});

	describe("the dot for a terminal out of sight", () => {
		const marked = async (id: string, kind: "activity" | "bell" = "activity") => {
			const store = useNotificationStore();
			if (kind === "bell") store.incrementBellCount(id);
			else store.setActivity(id);
			await settle();
		};

		it("shows, and the button's name says it, while both are hidden", async () => {
			await open({ storage: { [HIDDEN]: "true" } });
			expect(toggle()?.getAttribute("aria-label")).toBe("Show the sidebar");
			await marked("T2");
			expect(dot()).not.toBeNull();
			expect(toggle()?.getAttribute("aria-label")).toBe("Show the sidebar, new activity");
		});

		it("shows for a bell, with the list folded", async () => {
			await openFolded();
			await marked("T2", "bell");
			expect(dot()).not.toBeNull();
		});

		it("shows in a compact window until the panels open", async () => {
			window.innerWidth = 390;
			await open();
			await marked("T2");
			expect(dot()).not.toBeNull();
			toggle()?.click();
			await settle();
			expect(dot()).toBeNull();
		});

		it("shows for a terminal of another host, and of a folded group", async () => {
			await openFolded();
			await marked("B1");
			expect(dot()).not.toBeNull();
			useNotificationStore().clearChannel("B1");
			await settle();
			expect(dot()).toBeNull();
			list()?.querySelector<HTMLElement>(".group-header")?.click();
			await settle();
			expect(row("T2")).toBeNull();
			await marked("T2");
			expect(dot()).not.toBeNull();
		});

		it("does not show while the list does, docked or floating", async () => {
			await open();
			await marked("T2");
			expect(dot()).toBeNull();
			await click("Fold the terminal list");
			expect(dot()).not.toBeNull();
			host(HOST_A)?.click();
			await settle();
			expect(dot()).toBeNull();
		});

		// Wrong: marks filtered by the terminal selected.
		it("does not show for a pane on screen that is not the active one", async () => {
			await openFolded({
				layout: {
					tabs: [
						{
							id: "TAB1",
							root: split("vertical", term("T1", "P1"), term("T2", "P2")),
							activePane: "P1",
						},
					],
				},
			});
			await marked("T2");
			expect(dot()).toBeNull();
		});

		it("goes with a terminal deleted here, or on another host by another window", async () => {
			const { hub } = await openFolded({
				channels: [live("T1"), { ...live("T2"), status: "dead" }, live("B1", HOST_B)],
			});
			await marked("B1");
			expect(dot()).not.toBeNull();
			hub.channels = hub.channels.filter((c) => c.id !== "B1");
			await useChannelsStore().fetchChannelIndex();
			await settle();
			expect(dot()).toBeNull();

			await marked("T2");
			expect(dot()).not.toBeNull();
			await useChannelsStore().deleteChannel("T2");
			await settle();
			expect(dot()).toBeNull();
		});
	});

	describe("the keyboard", () => {
		it("goes to the pane when the list that had it is hidden", async () => {
			await open();
			row("T1")?.focus();
			await chord();
			expect(paneWithKeyboard()).toBe("P1");
		});

		it("goes to the files panel instead, when that fills the tab", async () => {
			await open();
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			await click("Maximize the files panel");
			row("T1")?.focus();
			await chord();
			expect(zoneWithKeyboard()).toBe("files");
		});

		it("goes back to the host on Esc in the floating list", async () => {
			await openFloating();
			row("T2")?.focus();
			await press("Escape");
			expect(document.activeElement).toBe(host(HOST_A));
		});

		it("goes to the selected row of the panels opened by the button, and back on Esc", async () => {
			await openCompact();
			expect(document.activeElement).toBe(row("T1"));
			await press("Escape");
			expect(document.activeElement).toBe(toggle());
		});

		it("goes to the selected host, when its list has no row", async () => {
			await openCompact({ channels: [live("T1")] });
			host(HOST_B)?.click();
			await settle();
			await press("Escape");
			toggle()?.click();
			await settle();
			expect(row("T1")).toBeNull();
			expect(document.activeElement).toBe(host(HOST_B));
		});

		it("goes to the pane when the edge of the list that had it is dragged shut", async () => {
			await open();
			row("T1")?.focus();
			await drag(1, 248, 40);
			await release(40);
			expect(shown()).toEqual(RAIL_ALONE);
			expect(paneWithKeyboard()).toBe("P1");
		});

		it("goes back when a profile's shortcut starts nothing", async () => {
			window.innerWidth = 390;
			await open();
			const input = focusPane("P1");
			await chord();
			await press("9", { ctrl: true, shift: true });
			expect(shown()).toEqual(NEITHER);
			expect(document.activeElement).toBe(input);
		});

		it("stays in the floating list while the Esc that ended a rename is held", async () => {
			await openFloating();
			await menuEntry("T2", "Rename");
			expect(list()?.querySelector("input")).toBe(document.activeElement);
			await press("Escape");
			await press("Escape", { repeat: true });
			expect(shown()).toEqual(LIST_FLOATING);
			await press("Escape", { phase: "keyup" });
			await press("Escape");
			expect(shown()).toEqual(RAIL_ALONE);
		});

		it("goes back to the terminal on Esc, when the chord opened them from it", async () => {
			window.innerWidth = 390;
			await open();
			const input = focusPane("P1");
			await chord();
			expect(document.activeElement).toBe(row("T1"));
			await press("Escape");
			expect(document.activeElement).toBe(input);
		});

		it("goes back to the terminal, when the palette's row opened and closed them", async () => {
			window.innerWidth = 390;
			await open();
			focusPane("P1");
			await runPaletteRow("Toggle Sidebar");
			expect(shown()).toEqual(LIST_FLOATING);
			expect(document.activeElement).toBe(row("T1"));
			await runPaletteRow("Toggle Sidebar");
			expect(shown()).toEqual(NEITHER);
			expect(paneWithKeyboard()).toBe("P1");
		});

		it("waits on the button for a terminal tapped, once its terminal is up too", async () => {
			window.innerWidth = 390;
			await open({ layout: { tabs: [{ id: "TAB1", root: term("T1", "P1") }] } });
			focusPane("P1");
			await chord();
			row("T2")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			row("T2")?.click();
			await settle(20);
			expect(tabShown()).toBe("T2");
			expect(document.activeElement).toBe(toggle());
		});

		it.each(["wide", "compact"])(
			"goes to the pane of a terminal chosen with Enter, %s",
			async (form) => {
				await (form === "wide" ? openFloating() : openCompact());
				row("T2")?.focus();
				await press("Enter");
				await settle(20);
				expect(tabShown()).toBe("T2");
				expect(paneWithKeyboard()).toBe("P2");
			},
		);

		it("goes to their first control, when no host is there", async () => {
			window.innerWidth = 390;
			await open({ hosts: [], channels: [], layout: { tabs: [] } });
			await chord();
			expect(shown()).toEqual(LIST_FLOATING);
			expect(document.activeElement?.closest(".host-rail, .channel-sidebar")).not.toBeNull();
		});

		it("goes to the files panel for a terminal chosen with Enter under it, maximized", async () => {
			await openFloating();
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			await click("Maximize the files panel");
			host(HOST_A)?.click();
			await settle();
			row("T2")?.focus();
			await press("Enter");
			await settle(20);
			expect(tabShown()).toBe("T2");
			expect(zoneWithKeyboard()).toBe("files");
		});

		it("goes to the files panel for a terminal chosen with Enter under a sheet", async () => {
			window.innerWidth = 390;
			await open({ storage: { "lasterm:files:open": "true" } });
			toggle()?.click();
			await settle();
			row("T2")?.focus();
			await press("Enter");
			await settle(20);
			expect(zoneWithKeyboard()).toBe("files");
		});
	});

	describe("the shortcuts", () => {
		const walk = async (steps: number) => {
			const zones: Array<string | null> = [];
			for (let i = 0; i < steps; i++) {
				await press("F6", { ctrl: true });
				zones.push(zoneWithKeyboard());
			}
			return zones;
		};

		it("go from zone to zone past what is hidden", async () => {
			await open({ storage: { [HIDDEN]: "true" } });
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			focusPane("P1");
			// The files panel has two stops.
			expect(await walk(6)).toEqual(["files", "files", "tabs", "pane", "files", "files"]);
		});

		it("stop at the button when there is no tab", async () => {
			await open({
				hosts: [BRAVO],
				channels: [],
				layout: { tabs: [] },
				storage: { [HIDDEN]: "true" },
			});
			document.querySelector<HTMLElement>(".pane-area button")?.focus();
			expect(zoneWithKeyboard()).toBe("pane");
			await press("F6", { ctrl: true });
			expect(document.activeElement).toBe(toggle());
		});

		it("stop in a floating list, on its first control when it has no row", async () => {
			await openFloating();
			await press("F6", { ctrl: true });
			expect(zoneWithKeyboard()).toBe("sidebar");
			await unmountWindow();

			await openFolded({ channels: [live("T1")] });
			host(HOST_B)?.focus();
			host(HOST_B)?.click();
			await settle();
			expect(shown()).toEqual(LIST_FLOATING);
			await press("F6", { ctrl: true });
			expect(document.activeElement).toBe(list()?.querySelector("button"));
		});

		it("go between the rail and the list only, over a compact window", async () => {
			await openCompact();
			expect(await walk(4)).toEqual(["rail", "sidebar", "rail", "sidebar"]);
		});

		it("close the panels and change tab, over a compact window", async () => {
			await openCompact();
			await press("2", { ctrl: true, alt: true, code: "Digit2" });
			expect(shown()).toEqual(NEITHER);
			expect(tabShown()).toBe("T2");
		});

		it("close the panels and give the files panel over the tab chosen the keyboard", async () => {
			await openCompact({ storage: { "lasterm:files:open": "true" } });
			await press("2", { ctrl: true, alt: true, code: "Digit2" });
			expect(shown()).toEqual(NEITHER);
			expect(tabShown()).toBe("T2");
			expect(zoneWithKeyboard()).toBe("files");
		});

		it("leave the keyboard where it is in a files panel over the panes", async () => {
			await open();
			focusPane("P1");
			await press("E", { ctrl: true, shift: true });
			await click("Maximize the files panel");
			const first = document.activeElement;
			const other = [
				...document.querySelectorAll<HTMLElement>('[data-focus-zone="files"] button'),
			].find((el) => el !== first && !el.hasAttribute("disabled"));
			other?.focus();
			expect(document.activeElement).toBe(other);
			await press("1", { ctrl: true, alt: true, code: "Digit1" });
			expect(document.activeElement).toBe(other);
		});

		it("close the panels and give the files panel the keyboard, open already or not", async () => {
			await openCompact();
			await press("E", { ctrl: true, shift: true });
			expect(shown()).toEqual(NEITHER);
			expect(zoneWithKeyboard()).toBe("files");
			await chord();
			expect(shown()).toEqual(LIST_FLOATING);
			await press("E", { ctrl: true, shift: true });
			expect(shown()).toEqual(NEITHER);
			expect(zoneWithKeyboard()).toBe("files");
		});

		it("close no pane under the panels of a compact window", async () => {
			window.innerWidth = 390;
			const { hub } = await open({ channels: [ended("T1"), live("T2")] });
			(await cardIn("P1")).focus();
			await chord();
			await press("W", { ctrl: true, shift: true });
			expect(panesShown()).toEqual(["P1"]);
			expect(deleted(hub)).toEqual([]);
			await press("Escape");
			(await cardIn("P1")).focus();
			await press("W", { ctrl: true, shift: true });
			await vi.waitFor(() => expect(deleted(hub)).toEqual(["T1"]));
			expect(panesShown()).toEqual(["P2"]);
		});

		it("follow the chord assigned, which the button's tooltip names", async () => {
			await open({
				ui: { keybindings: { overrides: { "panels.toggle": "ctrl+shift+y" }, diagnostic: null } },
			});
			expect(toggle()?.title).toBe("Hide the sidebar (Ctrl+Shift+Y)");
			await chord();
			expect(shown()).toEqual(BOTH);
			await press("Y", { ctrl: true, shift: true });
			expect(shown()).toEqual(NEITHER);
		});

		it("leave the button alone when its chord is disabled", async () => {
			await open({
				ui: { keybindings: { overrides: { "panels.toggle": "none" }, diagnostic: null } },
			});
			expect(toggle()?.title).toBe("Hide the sidebar");
			await chord();
			expect(shown()).toEqual(BOTH);
		});

		// The table the hub publishes for a user who already gave Ctrl+Shift+B to another action.
		it("leave the chord to the action the user gave it", async () => {
			await open({
				ui: {
					keybindings: {
						overrides: { "tab.new": "ctrl+shift+b", "panels.toggle": "none" },
						diagnostic: null,
					},
				},
			});
			await chord();
			expect(tabs()).toHaveLength(3);
			expect(shown()).toEqual(BOTH);
			toggle()?.click();
			await settle();
			expect(shown()).toEqual(NEITHER);
		});
	});

	it("says its names in the window's language", async () => {
		await openFloating();
		await useDisplayLanguageStore().choose("fr");
		await settle();
		expect(toggle()?.getAttribute("aria-label")).toBe("Masquer la barre latérale");
		const pin = list()?.querySelector(".sidebar-header__fold-btn");
		expect(pin?.getAttribute("aria-label")).toBe("Garder la liste des terminaux ouverte");
		(pin as HTMLElement).click();
		await settle();
		expect(pin?.getAttribute("aria-label")).toBe("Replier la liste des terminaux");
		useNotificationStore().setActivity("T2");
		toggle()?.click();
		await settle();
		expect(toggle()?.getAttribute("aria-label")).toBe(
			"Afficher la barre latérale, nouvelle activité",
		);
		useNotificationStore().clearChannel("T2");
		await settle();
		expect(toggle()?.getAttribute("aria-label")).toBe("Afficher la barre latérale");
		await resizeTo(390);
		toggle()?.click();
		await settle();
		expect(veil()?.getAttribute("aria-label")).toBe("Masquer la barre latérale");
	});

	it("shows the line of key hints under docked panels only", async () => {
		await open({ storage: { [HIDDEN]: "true" } });
		expect(document.querySelector(".zone-key-hints")).toBeNull();
		await chord();
		focusPane("P1");
		await press("F6", { ctrl: true });
		expect(document.querySelector(".zone-key-hints")).not.toBeNull();
	});

	it("shows no line of key hints for the panels of a compact window", async () => {
		await openCompact();
		await press("F6", { ctrl: true });
		expect(
			document.activeElement?.closest("[data-focus-zone='rail'], [data-focus-zone='sidebar']"),
		).not.toBeNull();
		expect(document.querySelector(".zone-key-hints")).toBeNull();
	});
});

describe("pairing a device (#96)", () => {
	const paired = (id: string, label: string) => ({
		id,
		label,
		created_at: "2026-01-02T09:00:00Z",
		expires_at: null,
		revoked_at: null,
		swept_at: null,
		last_used_at: null,
		windows: 0,
		connected_since: null,
		current: false,
		trusted: false,
	});
	const access = (state: string) => ({
		enabled: state === "open",
		address: "https://desk.example.ts.net",
		port: 4300,
		state,
		reason: null,
		may_change: true,
	});
	const card = () => document.querySelector(".pairing-gen-card");
	const shownAddress = () => card()?.querySelector(".device-address code")?.textContent ?? null;
	async function openDevices() {
		await press(",", { ctrl: true });
		await click("Devices", document.querySelector(".settings-panel") as Element);
		await settle();
	}

	it("gives the address and the code from the page Devices, which then lists the device", async () => {
		const tokens = [paired("edge", "Edge on Windows")];
		await oneTerminalWith({
			"GET /api/access": () => json(access("open")),
			"GET /api/auth/tokens": () => json({ tokens }),
			"POST /api/pair": () => json({ code: "12345678" }, 201),
		});
		await openDevices();
		await click("Pair a device", document.querySelector(".devices-category") as Element);
		await settle();
		expect(dialogs()).toContain("Pair a device");
		expect(shownAddress()).toBe("https://desk.example.ts.net");
		await click("Generate Pairing Code", card() as Element);
		await vi.waitFor(() =>
			expect(card()?.querySelector(".code-value")?.textContent).toBe("12345678"),
		);

		tokens.push(paired("ipad", "Safari on iPad"));
		await vi.waitFor(
			() => expect(document.querySelector('li[data-device="ipad"]')).not.toBeNull(),
			7_000,
		);
	}, 15_000);

	it.each([
		["open", "https://desk.example.ts.net"],
		["off", null],
	])("opens the same dialog from the palette while the access is %s", async (state, address) => {
		await oneTerminalWith({ "GET /api/access": () => json(access(state)) });
		await runPaletteRow("Pair a device");
		await settle();
		expect(dialogs()).toEqual(["Pair a device"]);
		expect(shownAddress()).toBe(address);
	});

	function oneTerminalWith(answers: WindowSetup["answers"] & object) {
		return mountWindow({
			channels: [live("T1")],
			layout: { tabs: [{ id: "TAB1", root: term("T1", "P1"), activePane: "P1" }] },
			answers,
		});
	}
});
