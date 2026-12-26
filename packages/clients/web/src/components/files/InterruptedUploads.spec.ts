/**
 * The interrupted uploads in the Transfers part (#837): listed at the start with Resume all, Not
 * now and Discard all, each with its host, its destination and what was placed; Not now folds
 * them into one line; another device's says where it can be resumed from, with Discard only; one
 * whose files were not kept says to drop them again; one not resumed says why; a reader sees the
 * rows without actions; interrupted downloads (#840) in the same block; and Resume asks for the files' access inside the click.
 */
import type { Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";

const mocks = vi.hoisted(() => ({ hubFetch: vi.fn() }));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

import type { IWsClient } from "../../services/ws-client.js";
import { useAuthStore } from "../../stores/auth.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useToastStore } from "../../stores/toast.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import { listedDownload, ShellDownloads } from "../../utils/desktop-downloads.fixture.js";
import type { ListedDownload } from "../../utils/desktop-downloads.js";
import type { ResumeState, UploadView } from "../../utils/transfers-view.js";
import type { HandleStore, KeptItem, KeptUpload } from "../../utils/upload-handles.js";
import TransfersPart from "./TransfersPart.vue";

const AD = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
const ON_AD = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
const OURS = "01ARZ3NDEKTSV4RRFFQ69G5FT1";
const THEIRS = "01ARZ3NDEKTSV4RRFFQ69G5FT2";
const UNKEPT = "01ARZ3NDEKTSV4RRFFQ69G5FT3";
const ME = "01ARZ3NDEKTSV4RRFFQ69G5FME";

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
let hear: (msg: Record<string, unknown>) => void;
let sent: Record<string, unknown>[];
let requestPermission: ReturnType<typeof vi.fn>;

async function settle(): Promise<void> {
	for (let i = 0; i < 8; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		await nextTick();
	}
}

/** An upload of photos/ as the hub describes it after a restart: 118 of 120 placed. */
function described(transferId: string, extra: Record<string, unknown> = {}) {
	return {
		transfer_id: transferId,
		channel_id: ON_AD,
		host_id: AD,
		dir: "/srv/assets",
		state: "interrupted",
		updated_at: "2026-11-05T09:00:00.000Z",
		from_this_device: true,
		totals: { files: 120, bytes: 1200, acked: 1180, states: { placed: 118, interrupted: 2 } },
		items: [{ item_id: 0, rel_path: "photos", kind: "dir", size: null, state: "placed" }],
		...extra,
	};
}

function memoryHandles(kept: readonly string[]): HandleStore {
	return {
		save: async () => undefined,
		load: async (id) =>
			kept.includes(id)
				? {
						upload: {
							transferId: id,
							hostId: AD,
							channelId: ON_AD,
							dir: "/srv/assets",
							savedAt: 0,
							roots: [
								{
									name: "photos",
									kind: "directory",
									handle: { kind: "directory", requestPermission },
								},
							],
						} satisfies KeptUpload,
						items: [] as KeptItem[],
					}
				: null,
		list: async () => [],
		remove: async () => undefined,
	};
}

const rows = (): HTMLElement[] => [...root.querySelectorAll<HTMLElement>("[data-interrupted-row]")];
const text = (el: Element | null | undefined): string =>
	el?.textContent?.replace(/\s+/g, " ").trim() ?? "";
const question = () => document.querySelector<HTMLElement>(".confirm-dialog");
/** Presses Discard all, which asks. */
async function discardAll(): Promise<void> {
	const button = root.querySelector<HTMLButtonElement>("[data-interrupted-discard-all]");
	button?.focus();
	button?.click();
	await settle();
}
async function answer(words: string): Promise<void> {
	const button = [...(question()?.querySelectorAll("button") ?? [])].find((b) => text(b) === words);
	if (button === undefined) throw new Error(`the question has no ${words}`);
	button.click();
	await settle();
}
const discards = () => sent.filter((msg) => msg.type === "TRANSFER_DISCARD");
const buttons = (el: Element): string[] =>
	[...el.querySelectorAll<HTMLButtonElement>("button")].map((b) => text(b));
/** Each button's words, and how it is drawn. */
const kinds = (el: Element | null) =>
	[...(el?.querySelectorAll("button") ?? [])].map((button) => [
		text(button),
		/app-button--(main|ordinary|quiet|danger)/.exec(button.className)?.[1],
	]);

beforeEach(async () => {
	localStorage.clear();
	setActivePinia(createPinia());
	mocks.hubFetch.mockReset();
	sent = [];
	requestPermission = vi.fn(() => new Promise<string>(() => undefined));
	useHostsStore().hosts = [host(AD, "AD")];
	useAuthStore().clientId = ME;
	const handlers = new Map<string, ((msg: unknown) => void)[]>();
	const client = {
		isConnected: true,
		send: (msg: Record<string, unknown>) => sent.push(msg),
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
	const transfers = useTransfersStore();
	transfers.registerHandlers(client);
	transfers.setSeamsForTests({ handles: memoryHandles([OURS]) });
	const bodies = [
		described(OURS),
		described(THEIRS, { from_this_device: false, device_label: "Paired from 10.0.0.2" }),
		described(UNKEPT, { reason: "needs_passphrase" }),
	];
	mocks.hubFetch.mockImplementation(async (url: unknown) => {
		const id = /\/api\/transfers\/([0-9A-Z]+)$/.exec(String(url))?.[1];
		const body = bodies.find((b) => b.transfer_id === id);
		return new Response(JSON.stringify(body ?? { transfers: bodies }));
	});
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(TransfersPart, { focusedChannelId: ON_AD }) });
	app.mount(root);
	hear({
		type: "STATE_SYNC",
		sessions: [],
		channels: [],
		transfers: bodies.map((body) => ({
			transferId: body.transfer_id,
			channelId: ON_AD,
			hostId: AD,
			dir: body.dir,
			state: "interrupted",
			totals: body.totals,
			updatedAt: body.updated_at,
			fromThisDevice: body.from_this_device,
		})),
	});
	await settle();
});

afterEach(() => {
	app?.unmount();
	app = null;
	root.remove();
	vi.restoreAllMocks();
});

describe("interrupted uploads", () => {
	it("are listed with Resume all, Not now and Discard all, each with its host, destination and what was placed", () => {
		const block = root.querySelector("[data-interrupted-uploads]") as HTMLElement;
		expect(text(block.querySelector(".interrupted__title"))).toBe("Interrupted uploads");
		expect(text(block.querySelector(".interrupted__until"))).toBe("kept until Nov 12");
		expect(buttons(block.querySelector(".interrupted__all") as HTMLElement)).toEqual([
			"Resume all",
			"Not now",
			"Discard all",
		]);
		const [ours, theirs, unkept] = rows() as [HTMLElement, HTMLElement, HTMLElement];
		expect(text(ours.querySelector(".interrupted__name"))).toBe("photos/");
		expect(text(ours.querySelector(".interrupted__dest"))).toBe("→ AD › /srv/assets");
		expect(text(ours.querySelector(".interrupted__placed"))).toBe("118 of 120 placed");
		expect(ours.querySelector(".host-badge, [class*='badge']")).not.toBeNull();
		expect(buttons(ours)).toEqual(["Resume", "Discard"]);
		// Another device's: where it can be resumed from, Discard only.
		expect(text(theirs.querySelector("[data-interrupted-note]"))).toBe(
			"Interrupted · resumable from the device paired from 10.0.0.2",
		);
		expect(buttons(theirs)).toEqual(["Discard"]);
		// This device's, its files not kept, and its last resume stopped at the passphrase.
		expect(text(unkept.querySelector("[data-interrupted-note]"))).toBe(
			"Not resumed: AD needs its passphrase",
		);
		expect(buttons(unkept)).toEqual(["Discard"]);
		// Not among the groups: the header counts them.
		expect(root.querySelectorAll("[data-upload-row]")).toHaveLength(0);
		expect(text(root.querySelector(".transfers__count"))).toBe("· 3 interrupted");
	});

	it("says to drop the files again for one whose files were not kept", async () => {
		const transfers = useTransfersStore();
		hear({
			type: "TRANSFER_STATE",
			transferId: UNKEPT,
			channelId: ON_AD,
			hostId: AD,
			state: "interrupted",
		});
		await settle();
		expect(transfers.interrupted.find((u) => u.id === UNKEPT)?.reason).toBeUndefined();
		expect(text(rows()[2]?.querySelector("[data-interrupted-note]"))).toBe(
			"Can't be resumed after a restart: drop it again",
		);
	});

	it("folds into one line on Not now, removing nothing, and its Resume resumes", async () => {
		(root.querySelector("[data-interrupted-not-now]") as HTMLButtonElement).click();
		await settle();
		expect(rows()).toHaveLength(0);
		const line = root.querySelector(".interrupted__folded") as HTMLElement;
		expect(text(line.querySelector("[data-interrupted-show]"))).toBe(
			"3 interrupted uploads · kept until Nov 12",
		);
		expect(kinds(line)).toEqual([
			["3 interrupted uploads · kept until Nov 12", undefined],
			["Resume", "quiet"],
		]);
		expect(useTransfersStore().interrupted).toHaveLength(3);
		(line.querySelector("[data-interrupted-resume-all]") as HTMLButtonElement).click();
		// Only this device's kept one, its access asked within the click.
		expect(requestPermission).toHaveBeenCalledTimes(1);
		(root.querySelector("[data-interrupted-show]") as HTMLButtonElement).click();
		await settle();
		expect(rows()).toHaveLength(3);
		expect(text(rows()[0]?.querySelector("[data-interrupted-note]"))).toBe(
			"Asking for access to its files…",
		);
	});

	describe("whose resume is refused for want of write access (#1510)", () => {
		const NOTE =
			"Another window has control of this terminal. The upload is kept. Request write access to resume it.";
		const note = () => rows()[0]?.querySelector("[data-interrupted-note]") ?? null;
		/** What is said beside the notice of the start. */
		const toasts = () =>
			useToastStore()
				.messages.map((toast) => toast.text)
				.filter((words) => words !== "2 uploads were interrupted: resume them in Transfers");
		/** Resume clicked, its files read, and the hub's refusal. */
		async function refused(code = "WRITE_LOCK_DENIED"): Promise<void> {
			requestPermission.mockResolvedValue("granted");
			rows()[0]?.querySelector<HTMLButtonElement>("[data-interrupted-resume]")?.click();
			await settle();
			expect(sent.filter((msg) => msg.type === "TRANSFER_RESUME")).toHaveLength(1);
			useWriteLockStore().handleWriteLock(ON_AD, "another");
			hear({
				type: "TRANSFER_ERROR",
				transferId: OURS,
				code,
				message: "This window does not hold the write lock for this upload's terminal",
			});
			await settle();
		}
		const state = (value: string) =>
			hear({
				type: "TRANSFER_STATE",
				transferId: OURS,
				channelId: ON_AD,
				hostId: AD,
				state: value,
			});

		// Wrong implementations: a toast; a note that the state the hub says again takes away, or
		// that stays once this window may resume it.
		it("says so on its row alone, until this window has write access", async () => {
			useFilesPanelStore().openFor(ON_AD);
			await refused();
			expect(text(note())).toBe(NOTE);
			expect(note()?.classList.contains("interrupted__note--warn")).toBe(true);
			expect(toasts()).toEqual([]);
			state("interrupted");
			await settle();
			expect(text(note())).toBe(NOTE);
			await useDisplayLanguageStore().choose("fr");
			await settle();
			expect(text(note())).toBe(
				"Une autre fenêtre a la main sur ce terminal. L’envoi est conservé. Demandez l’accès en écriture pour le reprendre.",
			);
			// Kept for the window that left: not this one's yet.
			useWriteLockStore().handleWriteLock(ON_AD, null, true);
			await settle();
			expect(note()).not.toBeNull();
			useWriteLockStore().handleWriteLock(ON_AD, ME);
			await settle();
			expect(note()).toBeNull();
			expect(buttons(rows()[0] as HTMLElement)).toEqual(["Reprendre", "Abandonner"]);
		});

		it.each([
			["the panel is closed", () => undefined],
			[
				"Transfers is collapsed",
				() => {
					useFilesPanelStore().openFor(ON_AD);
					useFilesPanelStore().setTransfersCollapsed(true);
				},
			],
			[
				"Not now folded it",
				() => {
					useFilesPanelStore().openFor(ON_AD);
					useTransfersStore().notNow();
				},
			],
		])("says so in a toast when %s", async (_, hide) => {
			requestPermission.mockResolvedValue("granted");
			useTransfersStore().resumeUploads([OURS]);
			await settle();
			hide();
			hear({
				type: "TRANSFER_ERROR",
				transferId: OURS,
				code: "WRITE_LOCK_DENIED",
				message: "This window does not hold the write lock for this upload's terminal",
			});
			await settle();
			expect(toasts()).toEqual([`photos/: ${NOTE}`]);
		});

		it("asks for no write access once nobody has it, nor once its terminal ended", async () => {
			useFilesPanelStore().openFor(ON_AD);
			await refused();
			useWriteLockStore().handleWriteLock(ON_AD, null);
			await settle();
			expect(note()).toBeNull();
			useWriteLockStore().handleWriteLock(ON_AD, "another");
			await settle();
			expect(text(note())).toBe(NOTE);
			const transfers = useTransfersStore();
			transfers.setTerminalSettings(ON_AD, { ...transfers.settingsFor(ON_AD), ended: true });
			await settle();
			expect(note()).toBeNull();
			expect(buttons(rows()[0] as HTMLElement)).toEqual(["Resume", "Discard"]);
		});

		it("does not say that it is kept once it is done, nor later", async () => {
			useFilesPanelStore().openFor(ON_AD);
			await refused();
			state("done");
			state("interrupted");
			await settle();
			expect(note()).toBeNull();
		});

		it("says another refusal as before", async () => {
			useFilesPanelStore().openFor(ON_AD);
			await refused("NOT_THE_SENDER");
			expect(note()).toBeNull();
			expect(toasts()).toHaveLength(1);
			expect(toasts()[0]).not.toContain("write access");
		});
	});

	it("asks the files' access inside the click of Resume", () => {
		const resume = rows()[0]?.querySelector<HTMLButtonElement>("[data-interrupted-resume]");
		resume?.click();
		expect(requestPermission).toHaveBeenCalledWith({ mode: "read" });
	});

	// Wrong implementation: discarded on the click, as before (#1479).
	it("asks before Discard all, and Cancel discards nothing", async () => {
		await discardAll();
		expect(text(question()?.querySelector("h2"))).toBe("Discard 3 transfers?");
		expect(text(question()?.querySelector(".confirm-message"))).toBe(
			"Files already saved at their destination stay there. Everything else that was transferred is lost.",
		);
		expect(kinds(question()?.querySelector("footer") ?? null)).toEqual([
			["Cancel", "ordinary"],
			["Discard", "danger"],
		]);
		expect(text(document.activeElement)).toBe("Cancel");
		await answer("Cancel");
		expect(question()).toBeNull();
		expect(discards()).toEqual([]);
		expect(rows()).toHaveLength(3);
	});

	it("discards one from its row at once", async () => {
		rows()[1]?.querySelector<HTMLButtonElement>("[data-interrupted-discard]")?.click();
		await settle();
		expect(question()).toBeNull();
		expect(discards()).toEqual([{ type: "TRANSFER_DISCARD", transferIds: [THEIRS] }]);
	});

	// Wrong implementations: what can be discarded read again on the answer (the upload
	// listed meanwhile goes too); every counted one sent (UNKEPT too, resumed elsewhere).
	it("discards what the question counted, and still interrupted", async () => {
		await discardAll();
		hear({
			type: "TRANSFER_STATE",
			transferId: UNKEPT,
			channelId: ON_AD,
			hostId: AD,
			state: "running",
		});
		await settle();
		const upload = useTransfersStore().uploads.find((one) => one.id === OURS);
		(useTransfersStore().uploads as UploadView[]).push({ ...(upload as UploadView), id: "LATER" });
		await settle();
		await answer("Discard");
		expect(discards()).toEqual([{ type: "TRANSFER_DISCARD", transferIds: [OURS, THEIRS] }]);
	});

	it("discards them all once Discard all is confirmed", async () => {
		await discardAll();
		await answer("Discard");
		expect(sent.filter((msg) => msg.type === "TRANSFER_DISCARD")).toEqual([
			{ type: "TRANSFER_DISCARD", transferIds: [OURS, THEIRS, UNKEPT] },
		]);
		await settle();
		expect(text(rows()[0]?.querySelector("[data-interrupted-note]"))).toBe("Discarding…");
	});

	it("draws Resume all as the main button, Discard all alone as one that destroys", () => {
		expect(kinds(root.querySelector("[data-interrupted-uploads]"))).toEqual([
			["Resume all", "main"],
			["Not now", "ordinary"],
			["Discard all", "danger"],
			["Resume", "quiet"],
			["Discard", "quiet"],
			["Discard", "quiet"],
			["Discard", "quiet"],
		]);
		// Nothing takes the keyboard when the block shows.
		expect(document.activeElement).toBe(document.body);
	});

	it("discards one upload with its own Discard", () => {
		rows()[1]?.querySelector<HTMLButtonElement>("[data-interrupted-discard]")?.click();
		expect(sent.filter((msg) => msg.type === "TRANSFER_DISCARD")).toEqual([
			{ type: "TRANSFER_DISCARD", transferIds: [THEIRS] },
		]);
	});

	it("asks about changed files with Cancel, Resend all, Skip all", async () => {
		const transfers = useTransfersStore();
		const changed = (itemId: number) => ({
			itemId,
			relPath: `${itemId}.jpg`,
			was: { size: 10, lastModified: 0 },
			now: { size: 11, lastModified: 0 },
			answer: null,
		});
		const upload = transfers.uploads.find(({ id }) => id === OURS);
		if (upload === undefined) throw new Error("no upload");
		const resume: ResumeState = {
			phase: "changed",
			files: [changed(1), changed(2)],
			gone: 0,
			unreadable: 0,
		};
		Object.assign(upload, { resume });
		await settle();
		const answer = vi.spyOn(transfers, "answerChanged").mockReturnValue(undefined);
		const cancel = vi.spyOn(transfers, "cancelResume").mockReturnValue(undefined);
		const foot = root.querySelector(".interrupted__changed-all") as HTMLElement;
		expect(kinds(foot)).toEqual([
			["Cancel", "ordinary"],
			["Send all again from the start", "ordinary"],
			["Skip all", "ordinary"],
		]);
		for (const button of foot.querySelectorAll("button")) button.click();
		expect(cancel.mock.calls).toEqual([[OURS]]);
		expect(answer.mock.calls).toEqual([
			[OURS, "all", "restart"],
			[OURS, "all", "skip"],
		]);
	});

	it("leaves another device's upload to it once its terminal ended", async () => {
		useTransfersStore().setTerminalSettings(ON_AD, {
			drop: "upload",
			confirmDrop: true,
			onConflict: "ask",
			ended: true,
		});
		await settle();
		const [ours, theirs] = rows() as [HTMLElement, HTMLElement];
		expect(buttons(ours)).toEqual(["Resume", "Discard"]);
		expect(buttons(theirs)).toEqual([]);
	});

	it.each([
		["another day", new Date(2026, 10, 5, 9, 30), "b.jpg · 10 B, Nov 3 → 10 B, Nov 5"],
		[
			"the same day",
			new Date(2026, 10, 3, 14, 15),
			"b.jpg · 10 B, Nov 3, 09:05 AM → 10 B, Nov 3, 02:15 PM",
		],
		[
			"the same minute",
			new Date(2026, 10, 3, 9, 5, 40),
			"b.jpg · 10 B, Nov 3, 09:05:07 AM → 10 B, Nov 3, 09:05:40 AM",
		],
	])("tells a file changed on %s from the one sent", async (_, at, said) => {
		const upload = useTransfersStore().uploads.find(({ id }) => id === OURS);
		if (upload === undefined) throw new Error("no upload");
		const resume: ResumeState = {
			phase: "changed",
			files: [
				{
					itemId: 2,
					relPath: "b.jpg",
					was: { size: 10, lastModified: new Date(2026, 10, 3, 9, 5, 7).getTime() },
					now: { size: 10, lastModified: at.getTime() },
					answer: null,
				},
			],
			gone: 0,
			unreadable: 0,
		};
		Object.assign(upload, { resume });
		await settle();
		expect(text(root.querySelector("[data-interrupted-changed] .interrupted__file-name"))).toBe(
			said,
		);
		if (at.getDate() !== 3 || at.getHours() !== 14) return;
		await useDisplayLanguageStore().choose("fr");
		await settle();
		expect(text(root.querySelector("[data-interrupted-changed] .interrupted__file-name"))).toBe(
			"b.jpg · 10 o, 3 nov., 09:05 → 10 o, 3 nov., 14:15",
		);
	});

	it("shows a reader the rows without actions", async () => {
		useWriteLockStore().locks.set(ON_AD, { holder: "01ARZ3NDEKTSV4RRFFQ69G5FOT" } as never);
		await settle();
		expect(rows()).toHaveLength(3);
		expect(root.querySelector(".interrupted__all")).toBeNull();
		expect(rows().flatMap((row) => buttons(row))).toEqual([]);
	});
});

describe("interrupted downloads", () => {
	let shell: ShellDownloads;
	let stop: () => void;
	const connect = () =>
		vi.spyOn(useHostsStore(), "connectHost").mockResolvedValue({ ok: true, status: 200, body: {} });
	const logs = (over: Partial<ListedDownload> = {}): ListedDownload =>
		listedDownload("logs", ["saved", "saved", "waiting"], {
			hostId: AD,
			hostName: "AD",
			terminal: ON_AD,
			last: Date.parse("2026-11-07T10:00:00Z"),
			status: "interrupted",
			interruption: "closed",
			...over,
		});
	const say = async (...downloads: ListedDownload[]) => {
		shell.say(downloads);
		await settle();
	};
	const row = () => root.querySelector("[data-interrupted-download]") as HTMLElement;
	const keep = (days: number) => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			transfer: { keepUnfinishedDownloadsDays: days },
		};
	};

	beforeEach(async () => {
		HTMLElement.prototype.togglePopover ??= () => false;
		shell = new ShellDownloads();
		stop = useDownloadsStore().follow(shell);
		await settle();
	});
	afterEach(() => stop());

	it("are in the same block, each with its destination, what is saved, why, and until when", async () => {
		await say(logs());
		const block = root.querySelector("[data-interrupted-uploads]");
		expect(text(block?.querySelector(".interrupted__title"))).toBe("Interrupted transfers");
		expect(rows()).toHaveLength(4);
		const ways = rows().map((one) => one.querySelector("[role=img]")?.getAttribute("aria-label"));
		expect(ways).toEqual(["Upload", "Upload", "Upload", "Download"]);
		expect(text(row().querySelector(".interrupted__dest"))).toBe("→ This computer › Downloads");
		expect(text(row().querySelector(".interrupted__placed"))).toBe(
			"2 of 3 saved · Kept until Nov 14",
		);
		expect(text(row().querySelector("[data-interrupted-note]"))).toBe(
			"Lasterm closed while it was running",
		);
		// An upload keeps its own date.
		expect(text(rows()[0]?.querySelector(".interrupted__placed"))).toBe(
			"118 of 120 placed · kept until Nov 12",
		);
		expect(text(root.querySelector(".transfers__count"))).toBe("· 4 interrupted");
		expect(root.querySelectorAll("[data-download-row]")).toHaveLength(0);
	});

	it("are kept as long as the setting says, a paused one too, and for ever with 0", async () => {
		keep(30);
		await say(logs(), logs({ id: "paused", status: "paused", interruption: null }));
		expect(text(row().querySelector(".interrupted__placed"))).toContain("Kept until Dec 7");
		const until = () => root.querySelector("[data-download-until]");
		expect(text(until())).toBe("Kept until Dec 7");
		keep(0);
		await settle();
		expect(text(row().querySelector(".interrupted__placed"))).toBe("2 of 3 saved");
		expect(until()).toBeNull();
	});

	it("say when their folder is gone, or when files could not take their names", async () => {
		await say(logs({ interruption: "folder_missing" }));
		const note = () => text(row().querySelector("[data-interrupted-note]"));
		expect(note()).toBe("The folder is no longer there");
		const placed = listedDownload("logs", ["saved", "failed"]);
		await say(logs({ interruption: "not_placed", counts: { ...placed.counts, unplaced: 1 } }));
		expect(note()).toBe("1 file could not be saved under its name");
	});

	it("connect their host with Resume, after a Disconnect too, once the order is recorded", async () => {
		const asked = connect();
		useHostsStore().updateSessionStatus(AD, "disconnected");
		useHostsStore().setDisconnectedByUser([AD]);
		await say(logs());
		expect(buttons(row())).toEqual(["Connect and resume", "Discard"]);
		expect(asked).not.toHaveBeenCalled();
		shell.refusal = "FOLDER_MISSING: the folder is gone";
		row().querySelector<HTMLButtonElement>("[data-interrupted-resume]")?.click();
		await settle();
		expect(asked).not.toHaveBeenCalled();
		shell.refusal = null;
		row().querySelector<HTMLButtonElement>("[data-interrupted-resume]")?.click();
		await settle();
		expect(shell.orders).toEqual([["logs", { order: "resume" }]]);
		expect(asked.mock.calls).toEqual([[AD]]);
	});

	it("resume without their host when only names are left to take", async () => {
		const asked = connect();
		await say(logs({ toFetch: false, interruption: "not_placed" }));
		expect(buttons(row())).toEqual(["Resume", "Discard"]);
		row().querySelector<HTMLButtonElement>("[data-interrupted-resume]")?.click();
		await settle();
		expect(shell.orders).toEqual([["logs", { order: "resume" }]]);
		expect(asked).not.toHaveBeenCalled();
	});

	it("are discarded one by one, the keyboard staying in the block", async () => {
		await say(logs(), logs({ id: "other" }));
		expect(kinds(row())).toEqual([
			["Connect and resume", "quiet"],
			["Discard", "quiet"],
		]);
		const discard = row().querySelector("[data-interrupted-discard]") as HTMLButtonElement;
		discard.focus();
		discard.click();
		expect(shell.orders).toEqual([["logs", { order: "discard" }]]);
		shell.say([], { removed: ["logs"] });
		await settle();
		expect(document.activeElement?.classList.contains("interrupted__list")).toBe(true);
		const notNow = root.querySelector("[data-interrupted-not-now]") as HTMLButtonElement;
		notNow.focus();
		notNow.click();
		await settle();
		expect(document.activeElement).toBe(root.querySelector("[data-interrupted-uploads]"));
	});

	it("are unfolded and brought in sight by the Show of a toast that names one", async () => {
		await say(logs(), logs({ id: "other" }));
		const transfers = useTransfersStore();
		transfers.notNow();
		await settle();
		const inSight = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
		transfers.showTransfers(ON_AD, "other");
		await settle();
		expect(inSight.mock.contexts).toEqual([root.querySelector('[data-transfer-id="other"]')]);
		// The row itself, not a button of it, which a held Enter would press.
		expect(document.activeElement).toBe(root.querySelector('[data-transfer-id="other"]'));
		inSight.mockRestore();
	});

	it("are asked for alone, and the keyboard is not lost with the button", async () => {
		const transfers = useTransfersStore();
		(transfers.uploads as UploadView[]).splice(0);
		await say(logs());
		await discardAll();
		expect(text(question()?.querySelector("h2"))).toBe("Discard 1 transfer?");
		await answer("Cancel");
		expect(shell.orders).toEqual([]);
		await say(logs(), logs({ id: "resumed" }));
		await discardAll();
		// One resumed while it asks, and another one interrupted since, not counted: neither goes.
		await say(logs(), logs({ id: "resumed", status: "running" }), logs({ id: "later" }));
		await answer("Discard");
		expect(shell.orders).toEqual([["logs", { order: "discard" }]]);
		// The button goes once the shell has answered, after the question gave it the keyboard back.
		expect(document.activeElement).toBe(root.querySelector("[data-interrupted-discard-all]"));
		shell.say([], { removed: ["logs", "later"] });
		await settle();
		expect(root.querySelector("[data-interrupted-discard-all]")).toBeNull();
		expect(document.activeElement).toBe(root.querySelector("[data-transfers-list]"));
	});

	it("are discarded with the uploads this window may discard, and no other", async () => {
		const transfers = useTransfersStore();
		const OTHER = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
		const of = (id: string) => {
			const upload = transfers.uploads.find((one) => one.id === id);
			if (upload === undefined) throw new Error(`no upload ${id}`);
			return upload;
		};
		// Side by side: one to discard, one waiting for its files, one being checked, one of a
		// terminal another window writes to, and a download.
		Object.assign(of(THEIRS), { resume: { phase: "redrop", why: "unsupported" } });
		Object.assign(of(UNKEPT), { resume: { phase: "checking" } });
		(transfers.uploads as UploadView[]).push({ ...of(OURS), id: "LOCKED", channelId: OTHER });
		useWriteLockStore().locks.set(OTHER, { holder: "01ARZ3NDEKTSV4RRFFQ69G5FOT" } as never);
		await say(logs());
		expect(rows()).toHaveLength(5);
		await discardAll();
		expect(text(question()?.querySelector("h2"))).toBe("Discard 3 transfers?");
		await answer("Discard");
		expect(sent.filter((msg) => msg.type === "TRANSFER_DISCARD")).toEqual([
			{ type: "TRANSFER_DISCARD", transferIds: [OURS, THEIRS] },
		]);
		expect(shell.orders).toEqual([["logs", { order: "discard" }]]);
	});

	it("fold with the uploads on Not now, and are discarded with them", async () => {
		useHostsStore().updateSessionStatus(AD, "active");
		await say(logs());
		(root.querySelector("[data-interrupted-not-now]") as HTMLButtonElement).click();
		await settle();
		expect(text(root.querySelector("[data-interrupted-show]"))).toBe(
			"4 interrupted transfers · kept until Nov 12",
		);
		expect(shell.orders).toEqual([]);
		(root.querySelector("[data-interrupted-show]") as HTMLButtonElement).click();
		await settle();
		await discardAll();
		await answer("Discard");
		expect(shell.orders).toEqual([["logs", { order: "discard" }]]);
	});
});
