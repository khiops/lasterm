/**
 * The Transfers part (#837): the focused terminal's group first and expanded, the others summed
 * up; nothing moves while the pointer is in the list, and moves once it leaves; a group expanded
 * by hand stays so; the filter; and the line that says the desktop waits for these uploads before
 * it quits, with its Cancel (#863); and the downloads of this computer in the same list (#840).
 */
import type { Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type App, createApp, h, nextTick, reactive } from "vue";

const mocks = vi.hoisted(() => ({ hubFetch: vi.fn() }));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import type { IWsClient } from "../../services/ws-client.js";
import { useChannelsStore } from "../../stores/channels.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useToastStore } from "../../stores/toast.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { listedDownload, ShellDownloads } from "../../utils/desktop-downloads.fixture.js";
import type { ListedDownload } from "../../utils/desktop-downloads.js";
import TransferChip from "./TransferChip.vue";
import TransfersPart from "./TransfersPart.vue";

const AD = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
const RPI = "01ARZ3NDEKTSV4RRFFQ69G5FR1";
const ON_AD = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
const ON_RPI = "01ARZ3NDEKTSV4RRFFQ69G5FC2";

function host(id: string, label: string): Host {
	return {
		id,
		type: "ssh",
		label,
		iconType: "auto",
		color: "#fab387",
		sortOrder: 0,
		os: "linux",
		arch: null,
	} as unknown as Host;
}

let app: App | null = null;
let root: HTMLElement;
const props = reactive<{ focusedChannelId: string | null }>({ focusedChannelId: ON_AD });
let hear: (msg: Record<string, unknown>) => void;

async function settle(): Promise<void> {
	for (let i = 0; i < 8; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		await nextTick();
	}
}

/** An upload another window sends, heard of and read whole, as a reader follows it. */
async function upload(
	transferId: string,
	hostId: string,
	channelId: string,
	state: string,
): Promise<void> {
	mocks.hubFetch.mockResolvedValueOnce(
		new Response(
			JSON.stringify({
				transfer_id: transferId,
				channel_id: channelId,
				host_id: hostId,
				dir: "/srv",
				state: "running",
				totals: { files: 1, bytes: 100, acked: 50, states: { [state]: 1 } },
				items: [
					{ item_id: 0, rel_path: `${transferId}.bin`, kind: "file", size: 100, state, acked: 50 },
				],
			}),
		),
	);
	hear({
		type: "TRANSFER_PROGRESS",
		transferId,
		channelId,
		items: [],
		folders: [],
		totals: { files: 1, bytes: 100, acked: 50, states: { [state]: 1 } },
	});
	await settle();
}

/** Each group's line: its host or its summary, and whether it is this terminal's. */
const hostLines = (): string[] =>
	[...root.querySelectorAll<HTMLElement>(".transfers__host")].map((el) =>
		[el.querySelector(".transfers__host-name"), el.querySelector(".transfers__this")]
			.map((part) => part?.textContent?.trim() ?? "")
			.filter((text) => text !== "")
			.join(" "),
	);
const body = (): HTMLElement => root.querySelector("[data-transfers-list]") as HTMLElement;

beforeEach(async () => {
	localStorage.clear();
	setActivePinia(createPinia());
	mocks.hubFetch.mockReset();
	props.focusedChannelId = ON_AD;
	useHostsStore().hosts = [host(AD, "AD"), host(RPI, "raspberrypi")];
	const handlers = new Map<string, ((msg: unknown) => void)[]>();
	const client = {
		isConnected: true,
		send: vi.fn(),
		on: (type: string, cb: (msg: unknown) => void) => {
			handlers.set(type, [...(handlers.get(type) ?? []), cb]);
			return () => undefined;
		},
		onDisconnect: () => () => undefined,
		onReconnect: () => () => undefined,
	} as unknown as IWsClient;
	hear = (msg) => {
		for (const handler of handlers.get(String(msg.type)) ?? []) handler(msg);
	};
	useTransfersStore().registerHandlers(client);
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(TransfersPart, { focusedChannelId: props.focusedChannelId }) });
	app.mount(root);
	await upload("01ARZ3NDEKTSV4RRFFQ69G5FT1", RPI, ON_RPI, "sending");
	await upload("01ARZ3NDEKTSV4RRFFQ69G5FT2", AD, ON_AD, "failed");
});

afterEach(() => {
	app?.unmount();
	app = null;
	root.remove();
});

describe("in the display language (#1349)", () => {
	it("gives the sizes of an upload, and a pane's chip with what it says when hovered", async () => {
		const pane = document.createElement("div");
		document.body.appendChild(pane);
		const chips = createApp({ render: () => h(TransferChip, { channelId: ON_RPI }) });
		chips.mount(pane);
		onTestFinished(() => {
			chips.unmount();
			pane.remove();
		});
		await useDisplayLanguageStore().choose("fr");
		await settle();
		const chip = pane.querySelector("button");
		expect(chip?.textContent?.trim()).toBe("↑ 1 · 50 %");
		expect(chip?.title).toBe("1 envoi en cours, 50 % : afficher dans Transferts");
		expect(chip?.getAttribute("aria-label")).toBe(chip?.title);
		expect(body().textContent).toContain("50 o");
		expect(body().textContent).not.toMatch(/\d B\b/);
	});
});

describe("the groups", () => {
	it("puts the focused terminal's group first, expanded, and sums the others up", () => {
		expect(hostLines()).toEqual(["AD this terminal", "raspberrypi · 1 running, 50 %"]);
	});

	it("moves nothing while the pointer is in the list, and re-orders once it leaves", async () => {
		body().dispatchEvent(new Event("pointerenter"));
		props.focusedChannelId = ON_RPI;
		await settle();
		expect(hostLines()[0]).toBe("AD this terminal");
		body().dispatchEvent(new Event("pointerleave"));
		await settle();
		expect(hostLines()).toEqual(["raspberrypi this terminal", "AD · 1 failed"]);
		// The summary holding a failure takes the warning style.
		expect(root.querySelectorAll(".transfers__host--warn")).toHaveLength(1);
	});

	it("keeps a group expanded by hand when the focus moves on", async () => {
		const rpi = [
			...root.querySelectorAll<HTMLButtonElement>(".transfers__host"),
		][1] as HTMLButtonElement;
		rpi.click();
		await settle();
		expect(rpi.getAttribute("aria-expanded")).toBe("true");
		props.focusedChannelId = ON_RPI;
		await settle();
		props.focusedChannelId = null;
		await settle();
		const lines = hostLines();
		// raspberrypi stays open; AD, which the focus had opened, is summed up again.
		expect(lines).toContain("raspberrypi");
		expect(lines).toContain("AD · 1 failed");
	});

	it("shows this terminal's uploads only when asked, All by default", async () => {
		expect(useTransfersStore().filter).toBe("all");
		const option = [...root.querySelectorAll<HTMLButtonElement>(".transfers__filter-option")].find(
			(b) => b.textContent?.trim() === "This terminal",
		) as HTMLButtonElement;
		option.click();
		await settle();
		expect(hostLines()).toEqual(["AD this terminal"]);
		expect(localStorage.getItem("lasterm:files:transfers-filter")).toBe("terminal");
	});
});

describe("a quit that waits for these uploads", () => {
	it("is said, quit or restart, with its Cancel", async () => {
		const transfers = useTransfersStore();
		expect(root.querySelector(".transfers__quit")).toBeNull();
		transfers.quitPending = "quit";
		await settle();
		const line = root.querySelector(".transfers__quit") as HTMLElement;
		expect(line.textContent).toContain("Lasterm will quit when these transfers end");
		const cancel = vi.spyOn(transfers, "cancelQuitWhenFinished").mockResolvedValue(true);
		(line.querySelector("button") as HTMLButtonElement).click();
		expect(cancel).toHaveBeenCalledTimes(1);
		transfers.quitPending = "restart";
		await settle();
		expect(root.querySelector(".transfers__quit")?.textContent).toContain(
			"Lasterm will restart when these transfers end",
		);
	});
});

describe("downloads", () => {
	let shell: ShellDownloads;
	let stop: () => void;

	beforeEach(async () => {
		// happy-dom has no popover: the hint is tested in a browser (FilesPanel.browser.spec.ts).
		HTMLElement.prototype.togglePopover ??= () => false;
		shell = new ShellDownloads();
		stop = useDownloadsStore().follow(shell);
		await settle();
	});
	afterEach(() => stop());

	const onAd = (
		states: Parameters<typeof listedDownload>[1],
		over: Partial<ListedDownload> = {},
	): ListedDownload =>
		listedDownload("logs", states, { hostId: AD, hostName: "AD", terminal: ON_AD, ...over });
	const say = async (...downloads: ListedDownload[]) => {
		shell.say(downloads);
		await settle();
	};
	const row = (): HTMLElement => root.querySelector("[data-download-row]") as HTMLElement;
	const main = () => row().querySelector<HTMLButtonElement>("[data-download-main]");
	const textOf = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim();
	const labels = () =>
		[...row().querySelectorAll(".transfer-row__actions button")].map((button) => textOf(button));
	const state = () => textOf(row().querySelector(".transfer-row__state"));
	const press = async (selector: string) => {
		(row().querySelector(selector) as HTMLButtonElement).click();
		await settle();
	};

	describe("pause buttons", () => {
		it("pauses while files are left to start, and pauses now once the last ones are under way", async () => {
			await say(onAd(["saved", "under_way", "waiting"]));
			expect(labels()).toEqual(["Pause", "Cancel the rest"]);
			expect(state()).toBe("1 of 3 saved, 1 under way, 1 waiting");
			await press("[data-download-main]");
			await say(onAd(["saved", "saved", "under_way"]));
			expect(labels()).toEqual(["Pause now", "Cancel the rest"]);
			await press("[data-download-main]");
			await press("[data-download-cancel]");
			expect(shell.orders).toEqual([
				["logs", { order: "pause" }],
				["logs", { order: "pause_now" }],
				["logs", { order: "cancel", items: null }],
			]);
		});

		it("pauses when only an answer is awaited", async () => {
			await say(
				onAd(
					[
						"saved",
						{ state: "asking", question: { number: 1, size: 4, modified: 0, canReplace: true } },
					],
					{ status: "asking" },
				),
			);
			expect(labels()).toEqual(["Pause", "Cancel the rest"]);
		});

		it("says what a pause waits for, then what is saved, and resumes", async () => {
			await say(onAd(["saved", "under_way", "under_way", "waiting"], { status: "pausing" }));
			expect(labels()).toEqual(["Pause now", "Cancel the rest"]);
			expect(state()).toBe("Pausing: finishing 2 files");
			useHostsStore().updateSessionStatus(AD, "active");
			await say(onAd(["saved", "saved", "saved", "waiting"], { status: "paused" }));
			expect(labels()).toEqual(["Resume", "Cancel the rest"]);
			expect(state()).toBe("Paused · 3 of 4 saved");
			expect(row().textContent).not.toContain("/s");
			await press("[data-download-main]");
			expect(shell.orders).toEqual([["logs", { order: "resume" }]]);
		});

		it("connects a host that is not connected: beside Pause, or with Resume", async () => {
			const connect = vi
				.spyOn(useHostsStore(), "connectHost")
				.mockResolvedValue({ ok: true, status: 200, body: {} });
			useHostsStore().updateSessionStatus(AD, "disconnected");
			await say(onAd(["waiting"], { status: "waiting", waitsFor: "host" }));
			expect(labels()).toEqual(["Pause", "Connect", "Cancel the rest"]);
			expect(state()).toBe("Waiting for AD · 0 of 1 saved");
			await press("[data-download-connect]");
			expect(connect.mock.calls).toEqual([[AD]]);
			await say(onAd(["waiting"], { status: "paused" }));
			expect(labels()).toEqual(["Connect and resume", "Cancel the rest"]);
			await press("[data-download-main]");
			expect(shell.orders).toEqual([["logs", { order: "resume" }]]);
			expect(connect).toHaveBeenCalledTimes(2);
			// Connected again by any other way: nothing is left to connect.
			useHostsStore().updateSessionStatus(AD, "active");
			await say(onAd(["waiting"], { status: "waiting", waitsFor: "host" }));
			expect(labels()).toEqual(["Pause", "Cancel the rest"]);
		});

		it("retries what failed, and not what was cancelled", async () => {
			await say(onAd(["saved", "failed", "cancelled", "failed"], { status: "ended" }));
			expect(labels()).toEqual(["Retry 2 failed", "Show in folder"]);
			await press("[data-download-retry]");
			expect(shell.orders).toEqual([["logs", { order: "retry", items: [1, 3] }]]);
		});
	});

	describe("a double click does not pause now", () => {
		/** What a browser does of a click: its count within a double click. */
		const click = (detail: number) =>
			main()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
		/** What a browser does of Enter held on a button: a click for each press not prevented. */
		const enter = (repeat: boolean) => {
			const button = main();
			const event = new KeyboardEvent("keydown", {
				key: "Enter",
				repeat,
				bubbles: true,
				cancelable: true,
			});
			if (button?.dispatchEvent(event)) button.click();
		};

		it.each([
			["a double click", () => click(1), () => click(2)],
			["Enter held", () => enter(false), () => enter(true)],
		])("%s leaves it pausing, the focus on Pause now", async (_, first, second) => {
			await say(onAd(["under_way", "waiting"]));
			main()?.focus();
			first();
			await say(onAd(["under_way", "waiting"], { status: "pausing" }));
			second();
			await settle();
			expect(shell.orders).toEqual([["logs", { order: "pause" }]]);
			expect(textOf(main())).toBe("Pause now");
			expect(document.activeElement).toBe(main());
			// Pressed on its own, Pause now does.
			click(1);
			await settle();
			expect(shell.orders.at(-1)).toEqual(["logs", { order: "pause_now" }]);
		});
	});

	describe("uploads and downloads together", () => {
		const heading = () => textOf(root.querySelector(".transfers__toggle"));

		it("lists both under their terminal, and counts both", async () => {
			await say(onAd(["under_way", "waiting"]));
			expect(heading()).toBe("Transfers · all hosts · 2 running, 1 failed");
			const terminal = row().closest(".transfers__terminal");
			expect(terminal?.querySelectorAll("[data-upload-row]")).toHaveLength(1);
			expect(textOf(row().querySelector(".transfer-row__dest"))).toBe(
				"→ This computer › Downloads",
			);
			await say(onAd(["under_way", "waiting"], { status: "paused" }));
			expect(heading()).toBe("Transfers · all hosts · 1 running, 1 paused, 1 failed");
		});

		it("clears both once over, and leaves a download that holds a partial file", async () => {
			await upload("01ARZ3NDEKTSV4RRFFQ69G5FT3", AD, ON_AD, "placed");
			await say(
				onAd(["saved"], { status: "ended" }),
				onAd(["cancelled"], { id: "kept", status: "ended", holdsPartial: true }),
				onAd(["failed"], { id: "failed", status: "ended" }),
			);
			expect(root.querySelectorAll("[data-upload-row]")).toHaveLength(2);
			(
				[...root.querySelectorAll("button")].find(
					(button) => textOf(button) === "Clear finished",
				) as HTMLButtonElement
			).click();
			await settle();
			expect(root.querySelectorAll("[data-upload-row]")).toHaveLength(1);
			expect(shell.orders).toEqual([["logs", { order: "dismiss" }]]);
		});

		it("discards, and says so, instead of dismissing one that holds a partial file", async () => {
			await say(onAd(["failed"], { status: "ended", holdsPartial: true }));
			expect(row().querySelector(".transfer-row__dismiss")).toBeNull();
			expect(labels()).toEqual(["Retry 1 failed", "Discard"]);
			await press("[data-download-discard]");
			expect(shell.orders).toEqual([["logs", { order: "discard" }]]);
		});

		it("follows a file downloaded alone in a row, and says its end with its folder a click away", async () => {
			const toasts = useToastStore();
			const alone = (over: Partial<ListedDownload>) =>
				onAd([{ name: "trace.log", state: over.status === "ended" ? "saved" : "under_way" }], {
					label: "trace.log",
					...over,
				});
			await say(alone({}));
			expect(textOf(row().querySelector(".transfer-row__name"))).toBe("trace.log");
			await say(alone({ written: 80 }));
			expect(toasts.messages).toEqual([]);
			await say(alone({ status: "ended" }));
			expect(toasts.messages.map((toast) => toast.text)).toEqual(["Saved trace.log"]);
			expect(toasts.messages[0]?.action?.label).toBe("Show in folder");
			toasts.messages[0]?.action?.run();
			await press("[data-download-reveal]");
			expect(shell.revealed).toEqual(["logs", "logs"]);
		});

		it("says when the folder cannot be shown, and takes that toast's offer back with the row", async () => {
			const toasts = useToastStore();
			await say(onAd([{ name: "a.log", state: "saved" }], { status: "ended" }));
			expect(toasts.messages.map((toast) => toast.text)).toEqual(["Saved a.log"]);
			shell.say([], { removed: ["logs"] });
			await settle();
			expect(toasts.messages).toEqual([]);
			await say(onAd(["saved"], { status: "ended" }));
			toasts.dismiss(toasts.messages[0]?.id ?? 0);
			shell.reveal = async () => {
				throw "the folder is gone";
			};
			await press("[data-download-reveal]");
			expect(toasts.messages.map((toast) => toast.text)).toEqual(["the folder is gone"]);
		});

		it("says bytes and rate while it moves", async () => {
			const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
			await say(onAd(["under_way"], { written: 1024, total: 10_240 }));
			now.mockReturnValue(12_000);
			await say(onAd(["under_way"], { written: 5120, total: 10_240 }));
			now.mockRestore();
			expect(textOf(row().querySelector(".transfer-row__line span"))).toBe(
				"5 KB of 10 KB · 2 KB/s",
			);
		});

		it("offers the folder for an empty folder saved alone, and not when nothing was", async () => {
			await say(
				onAd([{ kind: "directory", state: "saved" }], { status: "ended", written: 0, total: 0 }),
			);
			expect(state()).toBe("1 of 1 saved");
			expect(row().querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("100");
			expect(labels()).toEqual(["Show in folder"]);
			await say(onAd(["cancelled"], { status: "ended" }));
			expect(row().querySelector("[data-download-reveal]")).toBeNull();
		});

		it("shows each item's state in the tree, under the name its folder has here", async () => {
			await say(
				onAd(
					[
						{ kind: "directory", name: "logs (2)", state: "saved" },
						{ name: "a.log", parent: 0, state: "under_way", written: 40 },
						{ name: "b.log", parent: 0, state: "failed", reason: "no space left" },
					],
					{},
				),
			);
			(row().querySelector(".transfer-row__expand") as HTMLButtonElement).click();
			await settle();
			(row().querySelector(".node__expand") as HTMLButtonElement).click();
			await settle();
			const nodes = [...row().querySelectorAll(".node__children .node__row")];
			expect(nodes.map((node) => textOf(node))).toEqual([
				"b.logfailed: no space leftRetry",
				"a.log40 %Cancel",
			]);
			expect(nodes[1]?.querySelector(".node__name")?.getAttribute("title")).toBe("logs (2)/a.log");
			const named = (button: Element | null | undefined) =>
				(button?.getAttribute("aria-labelledby") ?? "")
					.split(" ")
					.map((id) => textOf(document.getElementById(id)));
			expect(named(nodes[0]?.querySelector("button"))).toEqual(["Retry", "b.log"]);
			expect(named(nodes[1]?.querySelector("button"))).toEqual(["Cancel", "a.log"]);
			for (const node of nodes) node.querySelector("button")?.click();
			expect(shell.orders).toEqual([
				["logs", { order: "retry", items: [2] }],
				["logs", { order: "cancel", items: [1] }],
			]);
		});
	});

	it("keeps a folder that failed itself in sight, its files all saved", async () => {
		await say(
			onAd(
				[
					{ kind: "directory", name: "logs", state: "saved" },
					{ name: "a.log", parent: 0, state: "saved" },
					{ kind: "directory", name: "locked", parent: 0, state: "failed", reason: "denied" },
				],
				{ status: "ended" },
			),
		);
		(row().querySelector(".transfer-row__expand") as HTMLButtonElement).click();
		await settle();
		expect(textOf(row().querySelector(".node__state"))).toBe("1 of 1, 1 failed");
		(row().querySelector(".node__expand") as HTMLButtonElement).click();
		await settle();
		expect(textOf(row().querySelector(".node__children .node__row"))).toBe(
			"lockedfailed: deniedRetry 1 failed",
		);
	});

	it("keeps a cancelled folder in sight that holds only a folder", async () => {
		await say(
			onAd(
				[
					{ kind: "directory", name: "logs", state: "saved" },
					{ name: "a.log", parent: 0, state: "saved" },
					{ kind: "directory", name: "outer", parent: 0, state: "cancelled" },
					{ kind: "directory", name: "inner", parent: 2, state: "saved" },
				],
				{ status: "ended" },
			),
		);
		(row().querySelector(".transfer-row__expand") as HTMLButtonElement).click();
		await settle();
		(row().querySelector(".node__expand") as HTMLButtonElement).click();
		await settle();
		(row().querySelector(".node__children .node__btn") as HTMLButtonElement).click();
		expect(shell.orders).toEqual([["logs", { order: "retry", items: [2] }]]);
	});

	it("keeps a cancelled empty folder in sight, to be retried, once the files are saved", async () => {
		await say(
			onAd(
				[
					{ kind: "directory", name: "logs", state: "saved" },
					{ name: "a.log", parent: 0, state: "saved" },
					{ kind: "directory", name: "empty", parent: 0, state: "cancelled" },
				],
				{ status: "ended" },
			),
		);
		(row().querySelector(".transfer-row__expand") as HTMLButtonElement).click();
		await settle();
		(row().querySelector(".node__expand") as HTMLButtonElement).click();
		await settle();
		(row().querySelector(".node__children .node__btn") as HTMLButtonElement).click();
		expect(shell.orders.map(([, order]) => order)).toEqual([{ order: "retry", items: [2] }]);
	});

	it("shows the rest of a long tree, and of a long list of questions, as it is asked for", async () => {
		await say(
			onAd(
				Array.from({ length: 450 }, (_, index) => ({
					state: "asking" as const,
					question: { number: index, size: 1, modified: 0, canReplace: true },
				})),
				{ status: "asking" },
			),
		);
		(row().querySelector(".transfer-row__expand") as HTMLButtonElement).click();
		await settle();
		for (const [part, item] of [
			[".transfer-row__tree", ".node"],
			[".transfer-conflicts", ".transfer-conflicts__file"],
		] as const) {
			const shown = () => row().querySelectorAll(`${part} ${item}`).length;
			const more = () =>
				[...row().querySelectorAll<HTMLButtonElement>(`${part} button`)].find((button) =>
					button.textContent?.trim().endsWith("more"),
				);
			expect([shown(), textOf(more())]).toEqual([200, "250 more"]);
			more()?.click();
			await settle();
			expect([shown(), textOf(more())]).toEqual([400, "50 more"]);
			more()?.focus();
			more()?.click();
			await settle();
			expect([shown(), more()]).toEqual([450, undefined]);
			expect(row().querySelector(part)?.contains(document.activeElement)).toBe(true);
		}
	});

	it("keeps the keyboard in the list when what was pressed goes, on no other button", async () => {
		await say(onAd(["saved"], { status: "ended" }), onAd(["saved"], { id: "b", status: "ended" }));
		const dismiss = row().querySelector(".transfer-row__dismiss") as HTMLButtonElement;
		dismiss.focus();
		dismiss.click();
		shell.say([], { removed: ["logs"] });
		await settle();
		expect(document.activeElement?.classList.contains("transfers__terminal")).toBe(true);
		// Someone who left for elsewhere is not brought back.
		(row().querySelector(".transfer-row__dismiss") as HTMLButtonElement).focus();
		(document.activeElement as HTMLElement).blur();
		await settle();
		shell.say([], { removed: ["b"] });
		await settle();
		expect(document.activeElement).toBe(document.body);
	});

	it("says once that it paused, or what waits for an answer, and not its progress", async () => {
		const said = () => textOf(row().querySelector("[data-download-said][role=status]"));
		await say(onAd(["under_way", "waiting"]));
		expect(said()).toBe("");
		await say(onAd(["saved", "waiting"], { status: "paused" }));
		expect(said()).toBe("logs/: Paused");
		await say(
			onAd(
				[
					"under_way",
					{ state: "asking", question: { number: 1, size: 4, modified: 0, canReplace: true } },
				],
				{},
			),
		);
		expect(said()).toBe("logs/: 1 to decide");
	});

	it("offers Retry and Cancel on a folder of its own, one that holds no file", async () => {
		await say(
			onAd(
				[
					{ kind: "directory", name: "refused", state: "failed", reason: "denied" },
					{ kind: "directory", name: "to-do", state: "waiting" },
					{ name: "a.log", state: "under_way" },
				],
				{},
			),
		);
		(row().querySelector(".transfer-row__expand") as HTMLButtonElement).click();
		await settle();
		const press = (name: string) => {
			const node = [...row().querySelectorAll(".node__row")].find(
				(one) => textOf(one.querySelector(".node__name")) === name,
			);
			(node?.querySelector(".node__btn") as HTMLButtonElement | null)?.click();
		};
		press("refused");
		press("to-do");
		expect(shell.orders).toEqual([
			["logs", { order: "retry", items: [0] }],
			["logs", { order: "cancel", items: [1] }],
		]);
	});

	describe("their terminal, their host, or neither there any more", () => {
		const names = () =>
			[...root.querySelectorAll(".transfers__host-terminal, .transfers__terminal-name")].map(
				(name) => textOf(name),
			);
		const inTabs = (id: string, title: string) => {
			useChannelsStore().channelIndex.set(id, { displayTitle: title } as never);
			useTransfersStore().noteChannelsInTabs(new Set([ON_AD, ON_RPI, id]));
		};

		it("lists each under its own terminal of the host", async () => {
			const OTHER = "01ARZ3NDEKTSV4RRFFQ69G5FC3";
			inTabs(ON_AD, "build");
			inTabs(OTHER, "logs");
			await say(onAd(["waiting"]), onAd(["waiting"], { id: "second", terminal: OTHER }));
			expect(names()).toEqual(["build", "logs"]);
			const under = [...root.querySelectorAll(".transfers__terminal")].map((terminal) => [
				textOf(terminal.querySelector(".transfers__terminal-name span")),
				[...terminal.querySelectorAll("[data-download-row]")].map((one) =>
					one.getAttribute("data-transfer-id"),
				),
			]);
			expect(under).toEqual([
				["build", ["logs"]],
				["logs", ["second"]],
			]);
		});

		it("lists one whose terminal is gone under its host, naming no terminal", async () => {
			await say(onAd(["waiting"], { hostId: RPI, terminal: "01ARZ3NDEKTSV4RRFFQ69G5FC9" }));
			const rpi = [...root.querySelectorAll<HTMLButtonElement>(".transfers__host")].at(-1);
			rpi?.click();
			await settle();
			expect(row().closest(".transfers__group")?.textContent).toContain("raspberrypi");
			expect(
				row().closest(".transfers__terminal")?.querySelector(".transfers__terminal-name"),
			).toBeNull();
		});

		it("lists one whose host was removed under that host's last name", async () => {
			await say(onAd(["waiting"], { hostId: "GONE", hostName: "old-nas", terminal: "ALSO-GONE" }));
			expect(hostLines()).toContain("old-nas · 1 running, 40 %");
			await say(
				onAd(["saved"], {
					hostId: "GONE",
					hostName: "old-nas",
					terminal: "ALSO-GONE",
					status: "ended",
				}),
			);
			([...root.querySelectorAll(".transfers__host")].at(-1) as HTMLButtonElement).click();
			await settle();
			await press(".transfer-row__dismiss");
			expect(shell.orders).toEqual([["logs", { order: "dismiss" }]]);
		});
	});

	describe("a pane's chip", () => {
		const chip = async (): Promise<[string, string]> => {
			const pane = document.createElement("div");
			const chips = createApp({ render: () => h(TransferChip, { channelId: ON_RPI }) });
			chips.mount(pane);
			await settle();
			const button = pane.querySelector("button");
			chips.unmount();
			return [button?.textContent?.trim() ?? "", button?.title ?? ""];
		};
		const onRpi = (...args: Parameters<typeof onAd>) =>
			onAd(args[0], { hostId: RPI, terminal: ON_RPI, ...args[1] });

		it("shows its terminal's downloads beside its uploads, running, paused and failed", async () => {
			await say(onRpi(["under_way"]), onAd(["failed"], { id: "elsewhere" }));
			expect(await chip()).toEqual([
				"↑ 1 · 50 %  ↓ 1 · 40 %",
				"1 upload running, 50 %: show in Transfers · 1 download running, 40 %: show in Transfers",
			]);
			await say(onRpi(["waiting"], { status: "paused" }));
			expect((await chip())[0]).toBe("↑ 1 · 50 %  ↓ paused · 40 %");
			await say(
				onRpi(["failed"], { status: "ended" }),
				onRpi(["failed", "failed", "saved"], { id: "second", status: "ended" }),
			);
			// Files, as the rows count them; the upload under way stays in sight.
			expect(await chip()).toEqual([
				"⚠ 3 failed  ↑ 1 · 50 %",
				"3 files could not be downloaded: show in Transfers · 1 upload running, 50 %: show in Transfers",
			]);
		});
	});

	describe("names already taken", () => {
		const question = (number: number, canReplace: boolean) =>
			({
				state: "asking",
				question: { number, size: canReplace ? 4096 : null, modified: null, canReplace },
			}) as const;
		const answers = () =>
			[...row().querySelectorAll<HTMLButtonElement>(".transfer-conflicts__file button")].map(
				(button) => textOf(button),
			);

		it("asks for each, without Replace for one that cannot be", async () => {
			await say(onAd([question(7, true), question(8, false)], { status: "asking" }));
			expect(answers()).toEqual(["Skip", "Keep both", "Replace", "Keep both", "Skip"]);
			(row().querySelectorAll(".transfer-conflicts__file button")[1] as HTMLButtonElement).click();
			await settle();
			expect(shell.orders).toEqual([
				["logs", { order: "answer", questions: [{ item: 0, question: 7 }], answer: "keep_both" }],
			]);
		});

		it("answers all those shown, Replace leaving out the ones it cannot cover", async () => {
			await say(
				onAd(["saved", question(7, true), question(8, false), question(9, true)], {
					status: "asking",
				}),
			);
			const all = row().querySelector(
				".transfer-conflicts__options input[type=checkbox]",
			) as HTMLInputElement;
			expect(textOf(all.parentElement)).toBe("Apply to all 3 in this download");
			all.click();
			await settle();
			const press = (label: string) =>
				(
					[...row().querySelectorAll(".transfer-conflicts__file button")].find(
						(button) => textOf(button) === label,
					) as HTMLButtonElement
				).click();
			press("Replace");
			await settle();
			// The next answer is for its own file, until the box is ticked again.
			expect(all.checked).toBe(false);
			all.click();
			await settle();
			press("Skip");
			await settle();
			expect(shell.orders).toEqual([
				[
					"logs",
					{
						order: "answer",
						questions: [
							{ item: 1, question: 7 },
							{ item: 3, question: 9 },
						],
						answer: "replace",
					},
				],
				[
					"logs",
					{
						order: "answer",
						questions: [
							{ item: 1, question: 7 },
							{ item: 2, question: 8 },
							{ item: 3, question: 9 },
						],
						answer: "skip",
					},
				],
			]);
		});

		it("says how many files its list leaves out", async () => {
			await say(
				onAd(
					Array.from({ length: 203 }, (_, at) => question(at + 1, true)),
					{ status: "asking" },
				),
			);
			expect(row().querySelectorAll(".transfer-conflicts__file")).toHaveLength(200);
			expect(textOf(row().querySelector(".transfer-conflicts__more"))).toBe("3 more");
		});
	});
});
