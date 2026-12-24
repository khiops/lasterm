/**
 * This computer's downloads (#840): what the desktop shell says of them, shown and never gone
 * back on; the settings it is given; what outlives a pane; and what is said of an order refused.
 * The shell is the only double.
 */
import type { Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { listedDownload, ShellDownloads } from "../utils/desktop-downloads.fixture.js";
import { downloadItems } from "../utils/downloads-view.js";
import { useConfigStore } from "./config.js";
import { useDownloadsStore } from "./downloads.js";
import { useFilesPanelStore } from "./files-panel.js";
import { useHostsStore } from "./hosts.js";
import { useToastStore } from "./toast.js";
import { useTransfersStore } from "./transfers.js";

let shell: ShellDownloads;
let stop: () => void;

async function settle(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve();
		await nextTick();
	}
}

const toasts = () => useToastStore().messages.map((toast) => toast.text);
const states = () =>
	useDownloadsStore().rows.map((row) => [row.id, row.download.status, row.totals.states]);

beforeEach(() => {
	localStorage.clear();
	setActivePinia(createPinia());
	shell = new ShellDownloads();
	stop = () => undefined;
});
afterEach(() => stop());

async function follow(): Promise<void> {
	stop = useDownloadsStore().follow(shell);
	await settle();
}

describe("the shell's state", () => {
	it("is read whole by a new page, a change heard meanwhile applied only when newer", async () => {
		let answer: () => void = () => undefined;
		shell.state = () =>
			new Promise((resolve) => {
				answer = () =>
					resolve({ rev: 5, downloads: [listedDownload("a", ["saved", "under_way"])] });
			});
		await follow();
		shell.say([listedDownload("a", ["under_way", "waiting"])], { rev: 4 });
		answer();
		await settle();
		expect(states()).toEqual([["a", "running", { placed: 1, sending: 1 }]]);
		shell.say([listedDownload("a", ["saved", "saved"], { status: "ended" })], { rev: 6 });
		shell.say([listedDownload("a", ["saved", "under_way"])], { rev: 5 });
		expect(states()).toEqual([["a", "ended", { placed: 2 }]]);
	});

	it("applies a change heard while the whole state was read, and newer than it", async () => {
		let answer: () => void = () => undefined;
		shell.state = () =>
			new Promise((resolve) => {
				answer = () => resolve({ rev: 5, downloads: [listedDownload("a", ["waiting"])] });
			});
		await follow();
		shell.say([listedDownload("a", ["saved"], { status: "ended" })], { rev: 6 });
		answer();
		await settle();
		expect(states()).toEqual([["a", "ended", { placed: 1 }]]);
	});

	it("changes the items an update holds, and keeps the others", async () => {
		shell.whole = { rev: 1, downloads: [listedDownload("a", ["under_way", "waiting", "waiting"])] };
		await follow();
		const whole = listedDownload("a", ["saved", "under_way", "waiting"]);
		shell.say([{ ...whole, items: whole.items.slice(0, 2) }]);
		expect(states()).toEqual([["a", "running", { placed: 1, sending: 1, queued: 1 }]]);
		shell.say([], { removed: ["a"] });
		expect(states()).toEqual([]);
	});

	it("is asked again at the next change when it could not be read", async () => {
		shell.state = async () => {
			throw new Error("not ready");
		};
		await follow();
		expect(toasts()).toHaveLength(1);
		shell.state = async () => ({
			rev: 5,
			downloads: [listedDownload("a", ["saved", "under_way", "waiting"])],
		});
		const whole = listedDownload("a", ["saved", "saved", "waiting"]);
		shell.say([{ ...whole, items: whole.items.slice(1, 2) }], { rev: 6 });
		await settle();
		expect(states()).toEqual([["a", "running", { placed: 2, queued: 1 }]]);
	});

	it("shows one paused before the page came as paused, in two windows alike", async () => {
		shell.whole = {
			rev: 1,
			downloads: [listedDownload("a", ["saved", "waiting"], { status: "paused" })],
		};
		await follow();
		const paused = [["a", "paused", { placed: 1, queued: 1 }]];
		expect(states()).toEqual(paused);
		setActivePinia(createPinia());
		const stopFirst = stop;
		await follow();
		const stopSecond = stop;
		stop = () => {
			stopFirst();
			stopSecond();
		};
		expect(states()).toEqual(paused);
	});

	it("says nothing of one that had ended before the page came", async () => {
		shell.whole = { rev: 1, downloads: [listedDownload("a", ["saved"], { status: "ended" })] };
		await follow();
		expect(toasts()).toEqual([]);
	});

	it("names once the unfinished files that could not be removed", async () => {
		await follow();
		shell.notices = [{ label: "logs/", folder: "D:\\Backup", partials: [".a.lasterm-download"] }];
		shell.say([], { notices: true });
		shell.say([], { notices: true });
		await settle();
		expect(toasts()).toEqual([
			"logs/: unfinished files could not be removed from D:\\Backup: .a.lasterm-download. Lasterm tries again each time it starts.",
		]);
	});

	it("says why a file downloaded alone failed, and how many of several did", async () => {
		await follow();
		shell.say([
			listedDownload("a", [{ name: "a.log", state: "failed", reason: "no space left" }], {
				status: "ended",
			}),
			listedDownload("b", ["saved", "failed", "failed"], { status: "ended" }),
		]);
		expect(toasts()).toEqual([
			"a.log could not be downloaded: no space left",
			"b/: 2 files could not be downloaded",
		]);
	});
});

describe("gives the shell the setting", () => {
	it("once the hub's are read, and at each change, 0 days being 0", async () => {
		const config = useConfigStore();
		await follow();
		expect(shell.settings).toEqual([]);
		config.uiConfig = {
			onChannelDead: "readonly",
			transfer: { keepUnfinishedDownloadsDays: 30, maxConcurrent: 2 },
		};
		config.uiConfigLoaded = true;
		await settle();
		config.uiConfig = {
			onChannelDead: "readonly",
			transfer: { keepUnfinishedDownloadsDays: 0, maxConcurrent: 2 },
		};
		await settle();
		expect(shell.settings).toEqual([
			[2, 30],
			[2, 0],
		]);
	});
});

describe("outlives its pane", () => {
	it("goes on when its terminal leaves the tabs, says it once, and Show brings it back", async () => {
		await follow();
		const downloads = useDownloadsStore();
		downloads.noteChannelsInTabs(new Set(["C", "OTHER"]));
		shell.say([
			listedDownload("a", ["under_way"]),
			listedDownload("b", ["waiting"], { status: "paused" }),
			listedDownload("c", ["waiting"], { terminal: "OTHER" }),
		]);
		downloads.noteChannelsInTabs(new Set(["OTHER"]));
		downloads.noteChannelsInTabs(new Set(["OTHER"]));
		expect(toasts()).toEqual(["1 download continues in Transfers"]);
		expect(shell.orders).toEqual([]);
		expect(downloads.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
		useToastStore().messages[0]?.action?.run();
		expect(useFilesPanelStore().transfersCollapsed).toBe(false);
		expect(useTransfersStore().expandRequest).toMatchObject({ channelId: "C", rowId: "a" });
	});
});

describe("an order", () => {
	it("refused by the shell is said in its words, unless the download had moved on", async () => {
		await follow();
		const downloads = useDownloadsStore();
		shell.refusal = "INVALID_ORDER: it is not in progress";
		expect(await downloads.order("a", { order: "pause" })).toBe(false);
		expect(toasts()).toEqual([]);
		shell.refusal = "NOT_RECORDED: the disk is full";
		expect(await downloads.order("a", { order: "pause" })).toBe(false);
		expect(toasts()).toEqual(["the disk is full"]);
	});

	it("answers the question that was shown, and leaves a newer one asked", async () => {
		await follow();
		const asking = (number: number) =>
			listedDownload("a", [
				{ state: "asking", question: { number, size: 4, modified: 0, canReplace: true } },
			]);
		shell.say([asking(1)]);
		const downloads = useDownloadsStore();
		const shown = downloads.rows.flatMap((row) => downloadItems(row));
		shell.say([asking(2)]);
		downloads.answer("a", shown, "replace");
		expect(shell.orders).toEqual([
			["a", { order: "answer", questions: [{ item: 0, question: 1 }], answer: "replace" }],
		]);
	});

	it("connects a host once for all of its downloads resumed together", async () => {
		const hosts = useHostsStore();
		hosts.hosts = [{ id: "H", type: "ssh", label: "raspberrypi" } as Host];
		let connected: () => void = () => undefined;
		const connect = vi.spyOn(hosts, "connectHost").mockImplementation(
			() =>
				new Promise((resolve) => {
					connected = () => resolve({ ok: true, status: 200, body: {} });
				}),
		);
		const paused = (id: string) => listedDownload(id, ["waiting"], { status: "paused" });
		shell.whole = { rev: 1, downloads: [paused("a"), paused("b")] };
		await follow();
		const downloads = useDownloadsStore();
		const resumed = Promise.all([downloads.resume("a"), downloads.resume("b")]);
		await settle();
		connected();
		await resumed;
		expect(connect).toHaveBeenCalledTimes(1);
		// A later order connects again.
		const later = downloads.resume("a");
		await settle();
		connected();
		await later;
		expect(connect).toHaveBeenCalledTimes(2);
	});

	it("does not connect the host when it could not be recorded", async () => {
		const hosts = useHostsStore();
		hosts.hosts = [{ id: "H", type: "ssh", label: "raspberrypi" } as Host];
		const connect = vi
			.spyOn(hosts, "connectHost")
			.mockResolvedValue({ ok: true, status: 200, body: {} });
		shell.whole = { rev: 1, downloads: [listedDownload("a", ["waiting"], { status: "paused" })] };
		await follow();
		shell.refusal = "NOT_RECORDED: the disk is full";
		await useDownloadsStore().resume("a");
		expect(connect).not.toHaveBeenCalled();
	});
});
