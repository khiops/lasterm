/**
 * The window's uploads (#837): a drop walked, confirmed or not, started with TRANSFER_START; each
 * file the hub puts in `sending` sent chunk by chunk, at most `max_concurrent` at once; its
 * handles kept by upload and item, then let go once nothing is left; panes closing that stop
 * nothing and say so once; conflict answers saved for the upload's own host; a connection that
 * comes back joining what the window was sending.
 */
import { decodeMessage, encodeMessage, type ProtocolMessage } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "vue";

const mocks = vi.hoisted(() => ({ hubFetch: vi.fn() }));
vi.mock("../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));
vi.mock("@tauri-apps/api/core", () => ({
	Channel: class {},
	invoke: async (command: string) => (command === "relay_hub_ws_connect" ? 41 : undefined),
}));

import UploadConfirm from "../components/files/UploadConfirm.vue";
import { createWsClient, type IWsClient } from "../services/ws-client.js";
import type { DesktopBridge } from "../utils/desktop-uploads.js";
import type { HandleStore, KeptItem, KeptUpload } from "../utils/upload-handles.js";
import type { ChunkAnswer } from "../utils/upload-send.js";
import {
	type DirectoryHandleLike,
	type HandleLike,
	rootFromDirectoryHandle,
} from "../utils/upload-walk.js";
import { resetWindowDisconnectedForTests } from "../utils/window-disconnected.js";
import { useAuthStore } from "./auth.js";
import { useChannelsStore } from "./channels.js";
import { useConfigStore } from "./config.js";
import { useDisplayLanguageStore } from "./display-language.js";
import { useFilesPanelStore } from "./files-panel.js";
import { useHostsStore } from "./hosts.js";
import { useSessionStore } from "./session.js";
import { useToastStore } from "./toast.js";
import { type UploadTarget, useTransfersStore } from "./transfers.js";
import { useWriteLockStore } from "./writelock.js";

const C1 = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
const C2 = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
const HOST = "01ARZ3NDEKTSV4RRFFQ69G5FH1";
const T1 = "01ARZ3NDEKTSV4RRFFQ69G5FT1";
const MiB = 1024 * 1024;

// ─── A socket, a hand-settled chunk route, and handles kept in memory ────────

function fakeSocket() {
	const handlers = new Map<string, ((msg: ProtocolMessage) => void)[]>();
	const disconnects: (() => void)[] = [];
	const sent: ProtocolMessage[] = [];
	const client: IWsClient = {
		connect: async () => undefined,
		send: (msg) => {
			sent.push(msg);
		},
		on: (type, callback) => {
			handlers.set(type, [...(handlers.get(type) ?? []), callback]);
			return () => undefined;
		},
		onReconnect: () => () => undefined,
		onDisconnect: (callback) => {
			disconnects.push(callback);
			return () => undefined;
		},
		close: () => undefined,
		isConnected: true,
	};
	const hear = (msg: Record<string, unknown>) => {
		for (const handler of handlers.get(String(msg.type)) ?? [])
			handler(msg as unknown as ProtocolMessage);
	};
	const drop = () => {
		for (const disconnect of disconnects) disconnect();
	};
	return { client, sent, hear, drop };
}

function memoryHandles() {
	const uploads = new Map<string, KeptUpload>();
	const items = new Map<string, KeptItem[]>();
	const store: HandleStore = {
		save: async (upload, list) => {
			uploads.set(upload.transferId, upload);
			items.set(upload.transferId, [...list]);
		},
		load: async (id) => {
			const upload = uploads.get(id);
			return upload === undefined ? null : { upload, items: items.get(id) ?? [] };
		},
		list: async () => [...uploads.values()],
		remove: async (id) => {
			uploads.delete(id);
			items.delete(id);
		},
	};
	return { store, uploads, items };
}

function fakeFile(name: string, size: number): File {
	return new File([new Uint8Array(size)], name, { lastModified: 1_700_000_000_000 });
}

function folder(name: string, files: [string, number][]): DirectoryHandleLike {
	return {
		kind: "directory",
		name,
		async *values(): AsyncIterable<HandleLike> {
			for (const [file, size] of files)
				yield { kind: "file", name: file, getFile: async () => fakeFile(file, size) };
		},
	};
}

function target(overrides: Partial<UploadTarget> = {}): UploadTarget {
	return {
		channelId: C1,
		hostId: HOST,
		dir: "/home/pi",
		origin: "terminal",
		place: "pane",
		paneId: "p1",
		onConflict: "ask",
		confirm: false,
		...overrides,
	};
}

async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

let socket: ReturnType<typeof fakeSocket>;
let handles: ReturnType<typeof memoryHandles>;
let puts: {
	transferId: string;
	itemId: number;
	offset: number;
	size: number;
	settle: (answer: ChunkAnswer) => void;
}[];

beforeEach(() => {
	localStorage.clear();
	setActivePinia(createPinia());
	mocks.hubFetch.mockReset();
	socket = fakeSocket();
	handles = memoryHandles();
	puts = [];
	const transfers = useTransfersStore();
	transfers.registerHandlers(socket.client);
	transfers.setSeamsForTests({
		handles: handles.store,
		put: (transferId, itemId, offset, chunk) =>
			new Promise((settle) => puts.push({ transferId, itemId, offset, size: chunk.size, settle })),
	});
	useChannelsStore().registerChannelHost(C1, HOST);
	useChannelsStore().registerChannelHost(C2, HOST);
	useConfigStore().uiConfig = { onChannelDead: "readonly", transfer: { maxConcurrent: 2 } };
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Drop `photos/` (three files) and answer its start; the upload's id is T1. */
async function startPhotos(t: UploadTarget = target()) {
	const transfers = useTransfersStore();
	const root = folder("photos", [
		["a.jpg", 2 * MiB + 1],
		["b.jpg", 10],
		["c.jpg", 20],
	]);
	const begun = transfers.begin(t, [rootFromDirectoryHandle(root)]);
	await flush();
	const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
	if (start?.type !== "TRANSFER_START") throw new Error("no TRANSFER_START");
	socket.hear({
		type: "TRANSFER_ACCEPTED",
		requestId: start.requestId,
		transferId: T1,
		channelId: C1,
		hostId: HOST,
		dir: "/home/pi",
		joined: false,
		items: start.items.map((_, itemId) => ({ itemId, state: "queued" })),
		folderConflicts: [],
	});
	await begun;
	return { start, root };
}

describe("starting and sending", () => {
	it("starts the tree as walked, keeps its handles by upload and item, and sends what the hub takes", async () => {
		const { start, root } = await startPhotos();
		expect(start).toMatchObject({
			channelId: C1,
			dir: "/home/pi",
			onConflict: "ask",
			items: [
				{ relPath: "photos", kind: "dir" },
				{ relPath: "photos/a.jpg", kind: "file", size: 2 * MiB + 1 },
				{ relPath: "photos/b.jpg", kind: "file", size: 10 },
				{ relPath: "photos/c.jpg", kind: "file", size: 20 },
			],
		});
		await flush();
		// One directory handle for the tree, each file by its item id, its size and its date.
		expect(handles.uploads.get(T1)?.roots).toEqual([
			{ name: "photos", kind: "directory", handle: root },
		]);
		expect(
			handles.items.get(T1)?.map((i) => [i.itemId, i.pathInRoot, i.size, i.lastModified]),
		).toEqual([
			[1, "a.jpg", 2 * MiB + 1, 1_700_000_000_000],
			[2, "b.jpg", 10, 1_700_000_000_000],
			[3, "c.jpg", 20, 1_700_000_000_000],
		]);
		expect(puts).toHaveLength(0);

		// The hub puts the three in `sending`: two go at once, as max_concurrent says.
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [1, 2, 3].map((itemId) => ({ itemId, state: "sending", acked: 0 })),
			folders: [],
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 0, states: { sending: 3 } },
		});
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset, p.size])).toEqual([
			[1, 0, MiB],
			[2, 0, 10],
		]);
		// One answered: the next chunk of that file, and the third file now there is room.
		puts[0]?.settle({ ok: true, acked: MiB });
		puts[1]?.settle({ ok: true, acked: 10 });
		await flush();
		expect(puts.slice(2).map((p) => [p.itemId, p.offset])).toEqual([
			[1, MiB],
			[3, 0],
		]);
	});

	it("resumes a file from the hub's acked, and lets the handles go once everything is placed", async () => {
		await startPhotos();
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 1, state: "sending", acked: 2 * MiB }],
			folders: [],
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 2 * MiB, states: { sending: 1, queued: 2 } },
		});
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset, p.size])).toEqual([[1, 2 * MiB, 1]]);
		await flush();
		expect(handles.uploads.has(T1)).toBe(true);
		socket.hear({
			type: "TRANSFER_DONE",
			transferId: T1,
			channelId: C1,
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 2 * MiB + 31, states: { placed: 3 } },
		});
		await flush();
		expect(handles.uploads.has(T1)).toBe(false);
	});

	it("sends a file the hub no longer takes no more, until the hub says it is sending it anew", async () => {
		await startPhotos();
		const sending = (acked: number) =>
			socket.hear({
				type: "TRANSFER_PROGRESS",
				transferId: T1,
				channelId: C1,
				items: [{ itemId: 2, state: "sending", acked }],
				folders: [],
				totals: { files: 3, bytes: 2 * MiB + 31, acked, states: { sending: 1, queued: 2 } },
			});
		sending(0);
		await flush();
		expect(puts).toHaveLength(1);
		// Cancelled at the hub while the chunk went: the window hears it after the answer.
		puts[0]?.settle({
			ok: false,
			status: 409,
			code: "ITEM_NOT_SENDING",
			message: "",
			state: "cancelled",
		});
		await flush();
		expect(puts).toHaveLength(1);
		// A word that changes nothing does not start it again; a Retry that sends it anew does.
		sending(0);
		await flush();
		expect(puts).toHaveLength(1);
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 2, state: "cancelled", acked: 0 }],
			folders: [],
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 0, states: { cancelled: 1, queued: 2 } },
		});
		sending(0);
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset])).toEqual([
			[2, 0],
			[2, 0],
		]);
	});

	it("asks first when transfer_confirm_drop is on, and saves Don't ask again for the upload's host", async () => {
		const configStore = useConfigStore();
		vi.spyOn(configStore, "readProfileLayers").mockResolvedValue({});
		const save = vi.spyOn(configStore, "saveProfileWrite").mockResolvedValue(true);
		const transfers = useTransfersStore();
		void transfers.begin(target({ confirm: true }), [
			rootFromDirectoryHandle(folder("docs", [["a.txt", 3]])),
		]);
		await flush();
		expect(transfers.pending?.phase).toBe("ready");
		expect(transfers.pendingShown).toBe(true);
		expect(socket.sent.some((msg) => msg.type === "TRANSFER_START")).toBe(false);
		void transfers.confirmPending({ dontAskAgain: "host" });
		await flush();
		expect(save.mock.calls[0]?.[0].requests[0]).toEqual({
			method: "PATCH",
			path: `/api/hosts/${HOST}/profile`,
			body: { profile: { transferConfirmDrop: false } },
		});
		expect(socket.sent.some((msg) => msg.type === "TRANSFER_START")).toBe(true);
	});

	it("stops what the hub started when its card was cancelled meanwhile", async () => {
		const transfers = useTransfersStore();
		void transfers.begin(target(), [rootFromDirectoryHandle(folder("docs", [["a.txt", 3]]))]);
		await flush();
		const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
		if (start?.type !== "TRANSFER_START") throw new Error("no start");
		expect(transfers.pending?.phase).toBe("starting");
		transfers.cancelPending();
		socket.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: start.requestId,
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			dir: "/home/pi",
			joined: false,
			items: start.items.map((_, itemId) => ({ itemId, state: "queued" })),
			folderConflicts: [],
		});
		await flush();
		expect(socket.sent.at(-1)).toEqual({
			type: "TRANSFER_CANCEL",
			transferId: T1,
			scope: "upload",
		});
	});

	it("says a refused start in its card, nothing sent", async () => {
		const transfers = useTransfersStore();
		void transfers.begin(target(), [rootFromDirectoryHandle(folder("docs", [["a.txt", 3]]))]);
		await flush();
		const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
		if (start?.type !== "TRANSFER_START") throw new Error("no start");
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId: start.requestId,
			code: "INSUFFICIENT_SPACE",
			message: "No room",
		});
		await flush();
		expect(transfers.pendingError).toBe("No room");
		await useDisplayLanguageStore().choose("fr");
		expect(transfers.pendingError).toBe("Espace insuffisant sur l’hôte : No room");
		expect(transfers.pendingShown).toBe(true);
		expect(transfers.uploads).toHaveLength(0);
		expect(socket.sent.filter((msg) => msg.type === "TRANSFER_START")).toHaveLength(1);
	});
});

describe("panes closing, and the connection coming back", () => {
	it("stops nothing when a tab closes, and says so once for the gesture", async () => {
		const transfers = useTransfersStore();
		transfers.noteChannelsInTabs(new Set([C1, C2]));
		await startPhotos();
		const toasts = useToastStore();
		const show = vi.spyOn(toasts, "show");
		transfers.noteChannelsInTabs(new Set());
		expect(show).toHaveBeenCalledTimes(1);
		expect(toasts.messages[0]?.text).toBe("1 upload continues in Transfers");
		const notice = toasts.messages[0]!;
		await useDisplayLanguageStore().choose("fr");
		expect(toasts.messages[0]).toMatchObject({
			id: notice.id,
			text: "1 envoi se poursuit dans Transferts",
			action: { label: "Afficher", run: notice.action?.run },
		});
		expect(transfers.uploads).toHaveLength(1);
		expect(transfers.originOf({ channelId: C1 })).toBe("pane closed");
		expect(socket.sent.some((msg) => msg.type === "TRANSFER_CANCEL")).toBe(false);
	});

	it("names an upload of several items in the display language", async () => {
		const transfers = useTransfersStore();
		void transfers.begin(target(), [
			rootFromDirectoryHandle(folder("docs", [["a.txt", 3]])),
			rootFromDirectoryHandle(folder("notes", [["b.txt", 3]])),
		]);
		await flush();
		const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
		if (start?.type !== "TRANSFER_START") throw new Error("no start");
		socket.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: start.requestId,
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			dir: "/home/pi",
			joined: false,
			items: start.items.map((_, itemId) => ({ itemId, state: "queued" })),
			folderConflicts: [],
		});
		await flush();
		expect(transfers.uploads[0]?.label).toBe("2 items");
		await useDisplayLanguageStore().choose("fr");
		expect(transfers.uploads[0]?.label).toBe("2 éléments");
	});

	it("says a failed file in the display language, and keeps to it when the language changes", async () => {
		await startPhotos();
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			items: [{ itemId: 1, state: "failed", acked: 0, code: "NO_SPACE", reason: "disk full" }],
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 0, states: { failed: 1, queued: 2 } },
		});
		await flush();
		const said = () => useToastStore().messages.map((m) => [m.text, m.action?.label]);
		const english = said();
		expect(english).toHaveLength(1);
		expect(english[0]?.[0]).toMatch(/^Upload to .* failed: photos\/a\.jpg: disk full$/);
		await useDisplayLanguageStore().choose("fr");
		expect(said()[0]?.[0]).toMatch(
			/^Échec de l’envoi vers .* : photos\/a\.jpg : Il ne reste plus d’espace sur l’hôte/,
		);
		expect(said()[0]?.[1]).toBe("Afficher");
	});

	it("joins what it was sending once the connection is back, and goes on from the hub's offsets", async () => {
		const { start } = await startPhotos();
		socket.drop();
		expect(transfers().uploads[0]?.sender).toBe(false);
		transfers().rejoin();
		await flush();
		const again = socket.sent.filter((msg) => msg.type === "TRANSFER_START");
		expect(again).toHaveLength(2);
		const rejoin = again[1];
		if (rejoin?.type !== "TRANSFER_START") throw new Error("no rejoin");
		// The same tree to the same folder: the hub joins it.
		expect(rejoin.items).toEqual(start.items);
		// It names the upload, so that the hub joins that one and leaves its cancelled files (#1462).
		expect(rejoin.rejoin).toBe(T1);
		expect(start).not.toHaveProperty("rejoin");
		socket.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: rejoin.requestId,
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			dir: "/home/pi",
			joined: true,
			items: rejoin.items.map((_, itemId) => ({
				itemId,
				state: itemId === 2 ? "placed" : "queued",
			})),
			folderConflicts: [],
		});
		await flush();
		expect(transfers().uploads).toHaveLength(1);
		expect(transfers().uploads[0]?.sender).toBe(true);
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 1, state: "sending", acked: MiB }],
			folders: [],
			totals: {
				files: 3,
				bytes: 2 * MiB + 31,
				acked: MiB + 10,
				states: { sending: 1, placed: 1, queued: 1 },
			},
		});
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset])).toEqual([[1, MiB]]);
	});

	it.each(["browser", "desktop"])(
		"no longer sends once the %s's client is closed for good (#96)",
		async (runtime) => {
			if (runtime === "desktop") {
				Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
				onTestFinished(() => void Reflect.deleteProperty(window, "__TAURI_INTERNALS__"));
			} else {
				vi.stubGlobal(
					"WebSocket",
					class {
						static readonly OPEN = 1;
						readyState = 1;
						onopen: (() => void) | null = null;
						constructor() {
							queueMicrotask(() => this.onopen?.());
						}
						close(): void {}
					},
				);
				onTestFinished(() => void vi.unstubAllGlobals());
			}
			const client = createWsClient();
			onTestFinished(() => client.close());
			await client.connect("wss://hub.test/ws");
			// The real client's life, under the messages the test plays.
			socket.client.onDisconnect = client.onDisconnect.bind(client);
			setActivePinia(createPinia());
			transfers().registerHandlers(socket.client);
			transfers().setSeamsForTests({ handles: handles.store, put: () => new Promise(() => {}) });
			useChannelsStore().registerChannelHost(C1, HOST);
			await startPhotos();
			expect(transfers().sendingHere).toBe(true);

			client.close();

			expect(transfers().uploads[0]?.sender).toBe(false);
			expect(transfers().sendingHere).toBe(false);
		},
	);

	it("no longer sends once someone disconnected this device (#96)", async () => {
		onTestFinished(resetWindowDisconnectedForTests);
		const wire = {
			opened: null as { onmessage?: (e: unknown) => void; onclose?: (e: unknown) => void } | null,
		};
		const hear = (msg: Record<string, unknown>) =>
			wire.opened?.onmessage?.({
				data: encodeMessage(msg as unknown as ProtocolMessage).slice().buffer,
			});
		vi.stubGlobal(
			"WebSocket",
			class {
				static readonly OPEN = 1;
				readyState = 1;
				onopen: (() => void) | null = null;
				constructor() {
					wire.opened = this as never;
					queueMicrotask(() => this.onopen?.());
				}
				send(data: Uint8Array): void {
					const msg = decodeMessage(data);
					socket.sent.push(msg);
					if (msg.type === "AUTH")
						queueMicrotask(() => hear({ type: "AUTH_OK", clientId: "client-1" }));
				}
				close(): void {}
			},
		);
		onTestFinished(() => void vi.unstubAllGlobals());
		mocks.hubFetch.mockResolvedValue(new Response("{}"));
		setActivePinia(createPinia());
		useAuthStore().token = "a".repeat(64);
		// The window's own session: it is what hands the hub's messages to the uploads.
		const session = useSessionStore();
		onTestFinished(() => session.disconnect());
		await session.connect();
		transfers().setSeamsForTests({ handles: handles.store, put: () => new Promise(() => {}) });
		useChannelsStore().registerChannelHost(C1, HOST);
		socket = { ...socket, hear };
		await startPhotos();
		expect(transfers().sendingHere).toBe(true);

		hear({ type: "DISCONNECTED" });

		expect(transfers().sendingHere).toBe(false);
		expect(transfers().uploads[0]?.sender).toBe(false);
	});

	/** The connection dropped and came back: the start the window sent by itself. */
	async function rejoined() {
		await startPhotos();
		socket.drop();
		transfers().rejoin();
		await flush();
		const again = socket.sent.filter((msg) => msg.type === "TRANSFER_START")[1];
		if (again?.type !== "TRANSFER_START") throw new Error("no rejoin");
		return again;
	}

	/** `a.jpg` is sent again after the connection came back, its first chunk's answer from before still to come. */
	async function sentAgain(beforeJoined = () => {}) {
		await startPhotos();
		const sending = () =>
			socket.hear({
				type: "TRANSFER_PROGRESS",
				transferId: T1,
				channelId: C1,
				items: [{ itemId: 1, state: "sending", acked: 0 }],
				folders: [],
				totals: { files: 3, bytes: 2 * MiB + 31, acked: 0, states: { sending: 1, queued: 2 } },
			});
		sending();
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset])).toEqual([[1, 0]]);
		socket.drop();
		transfers().rejoin();
		await flush();
		const again = socket.sent.filter((msg) => msg.type === "TRANSFER_START")[1];
		if (again?.type !== "TRANSFER_START") throw new Error("no rejoin");
		beforeJoined();
		await flush();
		socket.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: again.requestId,
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			dir: "/home/pi",
			joined: true,
			items: again.items.map((_, itemId) => ({ itemId, state: "queued" })),
			folderConflicts: [],
		});
		await flush();
		sending();
		await flush();
	}

	it.each([
		{ how: "refused for good", status: 403, code: "NOT_THE_SENDER" },
		{ how: "told that the file is no longer sent", status: 409, code: "ITEM_NOT_SENDING" },
		// Tried again after half a second, were it still the current one.
		{ how: "never answered", status: 0, code: "HUB_UNREACHABLE" },
	])(
		"goes on sending a file whose request from before the drop is $how (#1494)",
		async ({ status, code }) => {
			await sentAgain();
			puts[0]?.settle({ ok: false, status, code, message: "late" });
			await new Promise((resolve) => setTimeout(resolve, 700));
			expect(socket.sent.filter((msg) => msg.type === "TRANSFER_CANCEL")).toEqual([]);
			expect(puts.slice(1).map((p) => [p.itemId, p.offset])).toEqual([[1, 0]]);
			puts[1]?.settle({ ok: true, acked: MiB });
			await flush();
			expect(puts.slice(2).map((p) => [p.itemId, p.offset])).toEqual([[1, MiB]]);
		},
	);

	it("cancels nothing when a request from before the drop is refused before the upload is joined again (#1494)", async () => {
		await sentAgain(() =>
			puts[0]?.settle({ ok: false, status: 403, code: "NOT_THE_SENDER", message: "late" }),
		);
		expect(socket.sent.filter((msg) => msg.type === "TRANSFER_CANCEL")).toEqual([]);
		expect(puts.slice(1).map((p) => [p.itemId, p.offset])).toEqual([[1, 0]]);
	});

	it("sends nothing more of an upload discarded while a chunk was under way (#1494)", async () => {
		await startPhotos();
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 1, state: "sending", acked: 0 }],
			folders: [],
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 0, states: { sending: 1, queued: 2 } },
		});
		await flush();
		expect(puts).toHaveLength(1);
		socket.hear({
			type: "TRANSFER_STATE",
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			state: "discarded",
		});
		puts[0]?.settle({ ok: true, acked: MiB });
		await flush();
		expect(puts).toHaveLength(1);
	});

	it("sends a file anew after its host's link dropped, its earlier request ending late (#1494)", async () => {
		await startPhotos();
		const say = (state: string, acked: number) =>
			socket.hear({
				type: "TRANSFER_PROGRESS",
				transferId: T1,
				channelId: C1,
				items: [{ itemId: 1, state, acked }],
				folders: [],
				totals: { files: 3, bytes: 2 * MiB + 31, acked, states: { [state]: 1, queued: 2 } },
			});
		say("sending", 0);
		await flush();
		say("interrupted", 0);
		say("sending", 0);
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset])).toEqual([
			[1, 0],
			[1, 0],
		]);
		// Tried again after half a second, were it still the current one.
		puts[0]?.settle({ ok: false, status: 0, code: "HUB_UNREACHABLE", message: "late" });
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(puts).toHaveLength(2);
		puts[1]?.settle({ ok: true, acked: MiB });
		await flush();
		expect(puts.slice(2).map((p) => [p.itemId, p.offset])).toEqual([[1, MiB]]);
	});

	const refuse = async (requestId: string) => {
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId,
			code: "TRANSFER_NOT_FOUND",
			message: "This upload cannot go on from this window",
		});
		await flush();
	};

	const said = () => useToastStore().messages.map((m) => m.text);

	it("says in the display language that the hub did not join it, and keeps it for a resume (#1462)", async () => {
		await useDisplayLanguageStore().choose("fr");
		const { requestId } = await rejoined();
		const [root, items] = [handles.uploads.get(T1), handles.items.get(T1)];
		expect(items).toHaveLength(3);
		await refuse(requestId);
		expect(said()).toEqual([
			"photos/ : L’envoi ne peut pas continuer depuis cette fenêtre : This upload cannot go on from this window",
		]);
		expect(transfers().interrupted.map((upload) => upload.id)).toEqual([T1]);
		// Its folder's handle was found again: Resume is offered on it.
		expect(transfers().uploads[0]).toMatchObject({ state: "interrupted", kept: "kept" });
		expect([...handles.uploads.keys()]).toEqual([T1]);
		expect(handles.uploads.get(T1)).toBe(root);
		expect(handles.items.get(T1)).toBe(items);
	});

	it.each(["running", "done"] as const)(
		"keeps an upload `%s`, as the hub announced it before refusing to join it (#1462)",
		async (state) => {
			const { requestId } = await rejoined();
			const announce = (now: "interrupted" | "running" | "done") =>
				socket.hear({
					type: "TRANSFER_STATE",
					transferId: T1,
					channelId: C1,
					hostId: HOST,
					state: now,
				});
			announce("interrupted");
			announce(state);
			await refuse(requestId);
			expect(said()).toHaveLength(1);
			expect(transfers().uploads[0]).toMatchObject({ id: T1, state, sender: false });
			expect(transfers().interrupted).toEqual([]);
		},
	);

	/** The hub's own write lock (its `write-lock.ts`), and the starts it answers with it. */
	async function hubWithLock() {
		interface Locks {
			identify(clientId: string, window: { tokenId: string; windowId: string }): void;
			attach(channelId: string, clientId: string): void;
			force(channelId: string, clientId: string): void;
			onClientDisconnect(clientId: string): void;
			isWriteLockHolder(channelId: string, clientId: string): boolean;
		}
		interface Module {
			WriteLockManager: new (options: {
				sendToClient(clientId: string, msg: unknown): void;
				broadcastToChannel(channelId: string, msg: unknown): void;
			}) => Locks;
		}
		const { WriteLockManager } = await vi.importActual<Module>(
			"../../../../hub/src/session/write-lock.js",
		);
		const auth = useAuthStore();
		let connection = 1;
		const attached = new Set<string>();
		const locks = new WriteLockManager({
			sendToClient: (clientId, msg) => {
				if (clientId === auth.clientId) socket.hear(msg as Record<string, unknown>);
			},
			broadcastToChannel: (_, msg) => {
				if (attached.has(auth.clientId ?? "")) socket.hear(msg as Record<string, unknown>);
			},
		});
		const connect = () => {
			auth.setClientId(`connection-${connection++}`);
			locks.identify(auth.clientId as string, { tokenId: "token", windowId: "window" });
		};
		const attach = () => {
			attached.add(auth.clientId as string);
			locks.attach(C1, auth.clientId as string);
		};
		connect();
		attach();
		await startPhotos();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const starts = () => socket.sent.filter((msg) => msg.type === "TRANSFER_START");
		let answered = starts().length;
		/** Time passes, and the hub answers the starts it got. */
		const pass = async (ms = 0) => {
			await vi.advanceTimersByTimeAsync(ms);
			for (const start of starts().slice(answered)) {
				answered++;
				if (start.type !== "TRANSFER_START") continue;
				const { requestId } = start;
				if (locks.isWriteLockHolder(C1, auth.clientId as string))
					socket.hear({
						type: "TRANSFER_ACCEPTED",
						requestId,
						transferId: T1,
						channelId: C1,
						hostId: HOST,
						dir: "/home/pi",
						joined: true,
						items: start.items.map((_, itemId) => ({ itemId, state: "queued" })),
						folderConflicts: [],
					});
				else
					socket.hear({
						type: "TRANSFER_ERROR",
						requestId,
						code: "WRITE_LOCK_DENIED",
						message: "This window does not hold the write lock for this terminal",
					});
			}
			await vi.advanceTimersByTimeAsync(0);
		};
		/** The connection is cut, and back; the hub saw it go, unless `unseen`. */
		const cut = async ({ unseen = false, offlineFor = 0 } = {}) => {
			const lost = auth.clientId as string;
			const gone = () => locks.onClientDisconnect(lost);
			socket.drop();
			if (!unseen) gone();
			await pass(offlineFor);
			connect();
			useTransfersStore().rejoin();
			await pass();
			return gone;
		};
		return { locks, starts, attach, cut, pass };
	}

	it("starts its upload again by itself once the hub gives its write lock back after a short cut (#1462)", async () => {
		const hub = await hubWithLock();
		await hub.cut();
		expect(hub.starts()).toHaveLength(2);
		// Another terminal's lock says nothing of this one's.
		socket.hear({ type: "WRITE_LOCK", channelId: C2, holder: null });
		await hub.pass(1_000);
		expect(hub.starts()).toHaveLength(2);
		// Nobody sends it: a person may resume it, or not wait.
		expect(transfers().interrupted.map((upload) => [upload.id, upload.kept])).toEqual([
			[T1, "kept"],
		]);
		expect(said()).toEqual([]);
		hub.attach();
		await vi.advanceTimersByTimeAsync(0);
		// Asked again: not offered for a resume while the hub answers.
		expect(hub.starts()).toHaveLength(3);
		expect(transfers().uploads[0]).toMatchObject({ state: "running", sender: false });
		await hub.pass();
		expect(hub.starts()[2]).toEqual({ ...hub.starts()[1], requestId: expect.any(String) });
		expect(hub.starts()[2]).toMatchObject({ rejoin: T1 });
		expect(transfers().uploads[0]).toMatchObject({ id: T1, state: "running", sender: true });
		await hub.pass(20_000);
		expect(hub.starts()).toHaveLength(3);
		expect(said()).toEqual([]);
	});

	it("starts it again once the hub no longer keeps the lock, when no pane shows the terminal (#1462)", async () => {
		const hub = await hubWithLock();
		await hub.cut();
		await hub.pass(10_000);
		expect(hub.starts()).toHaveLength(2);
		await hub.pass(1_500);
		expect(hub.starts()).toHaveLength(3);
		expect(transfers().uploads[0]).toMatchObject({ state: "running", sender: true });
		expect(said()).toEqual([]);
	});

	it("starts it again once nobody holds the lock (#1462)", async () => {
		const hub = await hubWithLock();
		await hub.cut();
		socket.hear({ type: "WRITE_LOCK", channelId: C1, holder: null });
		await hub.pass();
		expect(hub.starts()).toHaveLength(3);
	});

	it("does not say that it is interrupted while it goes on by itself (#1462)", async () => {
		const { requestId } = await rejoined();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		mocks.hubFetch.mockImplementation(async () => new Response("{}", { status: 404 }));
		const lists = (...entries: { transferId: string; fromThisDevice: boolean }[]) =>
			socket.hear({
				type: "STATE_SYNC",
				sessions: [],
				channels: [],
				transfers: entries.map((entry) => ({
					...entry,
					channelId: C1,
					hostId: HOST,
					dir: "/home/pi",
					state: "interrupted",
					totals: { files: 3, bytes: 30, acked: 0, states: { interrupted: 3 } },
					updatedAt: "2026-11-05T09:00:00.000Z",
				})),
			});
		const itself = { transferId: T1, fromThisDevice: true };
		lists(itself);
		expect(said()).toEqual([]);
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId,
			code: "WRITE_LOCK_DENIED",
			message: "This window does not hold the write lock for this terminal",
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(transfers().uploads[0]?.state).toBe("interrupted");
		lists(itself);
		expect(said()).toEqual([]);
		lists(
			itself,
			{ transferId: "01ARZ3NDEKTSV4RRFFQ69G5FT2", fromThisDevice: true },
			{ transferId: "01ARZ3NDEKTSV4RRFFQ69G5FT3", fromThisDevice: true },
			{ transferId: "01ARZ3NDEKTSV4RRFFQ69G5FT4", fromThisDevice: false },
		);
		expect(said()).toEqual(["2 uploads were interrupted: resume them in Transfers"]);
	});

	it("says why the second start was refused, when the upload cannot go on (#1462)", async () => {
		const hub = await hubWithLock();
		await hub.cut();
		socket.hear({ type: "WRITE_LOCK", channelId: C1, holder: null });
		await vi.advanceTimersByTimeAsync(0);
		const again = hub.starts()[2];
		if (again?.type !== "TRANSFER_START") throw new Error("not started again");
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId: again.requestId,
			code: "TRANSFER_NOT_FOUND",
			message: "This upload cannot go on from this window",
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(said()).toHaveLength(1);
		expect(said()[0]).toContain("cannot go on from this window");
		expect(transfers().uploads[0]).toMatchObject({ state: "interrupted", kept: "kept" });
	});

	it("starts it at most twice, then says that it is refused and keeps it for a resume (#1462)", async () => {
		const hub = await hubWithLock();
		// The hub has not noticed the lost connection when the window tries again.
		await hub.cut({ unseen: true });
		await hub.pass(11_000);
		expect(hub.starts()).toHaveLength(3);
		expect(said()).toHaveLength(1);
		expect(said()).toEqual([
			"photos/: Another window has control of this terminal. The upload is kept. Request write access to resume it.",
		]);
		expect(transfers().uploads[0]?.accessRefused).toBe(true);
		expect(transfers().uploads[0]).toMatchObject({ state: "interrupted", kept: "kept" });
		await hub.pass(30_000);
		expect(hub.starts()).toHaveLength(3);
	});

	it("waits while the hub still counts its lost connection as the holder (#1462)", async () => {
		const hub = await hubWithLock();
		const gone = await hub.cut({ unseen: true });
		hub.attach();
		await hub.pass(1_000);
		expect(hub.starts()).toHaveLength(2);
		gone();
		await hub.pass();
		expect(hub.starts()).toHaveLength(3);
		expect(transfers().uploads[0]).toMatchObject({ state: "running", sender: true });
	});

	it("waits while the lock is kept for another window that left too (#1462)", async () => {
		const hub = await hubWithLock();
		hub.locks.identify("another", { tokenId: "token", windowId: "another window" });
		hub.locks.force(C1, "another");
		hub.locks.onClientDisconnect("another");
		await hub.cut();
		hub.attach();
		await hub.pass(9_000);
		expect(hub.starts()).toHaveLength(2);
		// Nobody came back: the lock goes to the one window left.
		await hub.pass(1_500);
		expect(hub.starts()).toHaveLength(3);
		expect(transfers().uploads[0]).toMatchObject({ state: "running", sender: true });
	});

	it("says that it is refused, and starts nothing more, when another window took the lock (#1462)", async () => {
		const hub = await hubWithLock();
		await hub.cut();
		hub.locks.force(C1, "another");
		hub.attach();
		await hub.pass();
		expect(said()).toHaveLength(1);
		expect(said()).toEqual([
			"photos/: Another window has control of this terminal. The upload is kept. Request write access to resume it.",
		]);
		expect(transfers().uploads[0]?.accessRefused).toBe(true);
		expect(transfers().uploads[0]).toMatchObject({ state: "interrupted", kept: "kept" });
		await hub.pass(20_000);
		expect(hub.starts()).toHaveLength(2);
	});

	it.each([
		{ how: "a second cut", offlineFor: 0 },
		{ how: "a second cut that outlasts the first wait", offlineFor: 15_000 },
	])("starts it once after $how while it waits (#1462)", async ({ offlineFor }) => {
		const hub = await hubWithLock();
		const gone = await hub.cut({ unseen: true });
		await hub.pass(1_000);
		await hub.cut({ offlineFor });
		expect(hub.starts()).toHaveLength(3);
		expect(said()).toEqual([]);
		// The hub still names the first of the two connections it lost.
		hub.attach();
		await hub.pass(10_500);
		expect(hub.starts()).toHaveLength(3);
		gone();
		await hub.pass();
		expect(hub.starts()).toHaveLength(4);
		await hub.pass(20_000);
		expect(hub.starts()).toHaveLength(4);
		expect(transfers().uploads[0]).toMatchObject({ state: "running", sender: true });
		expect(said()).toEqual([]);
	});

	it.each([
		{ how: "another window sends it", state: "running", shown: ["running"] },
		{ how: "it is done", state: "done", shown: ["done"] },
		{ how: "it is discarded", state: "discarded", shown: [] },
	])("starts nothing more when $how while it waits (#1462)", async ({ state, shown }) => {
		const hub = await hubWithLock();
		await hub.cut();
		socket.hear({ type: "TRANSFER_STATE", transferId: T1, channelId: C1, hostId: HOST, state });
		await hub.pass();
		expect(said()).toEqual([]);
		await hub.pass(20_000);
		expect(hub.starts()).toHaveLength(2);
		expect(transfers().uploads.map((upload) => upload.state)).toEqual(shown);
		expect(said()).toEqual([]);
	});

	it.each(["running", "done"])(
		"does not wait for the lock of an upload the hub said is %s (#1462)",
		async (state) => {
			const { requestId } = await rejoined();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			onTestFinished(() => {
				vi.useRealTimers();
			});
			socket.hear({
				type: "TRANSFER_STATE",
				transferId: T1,
				channelId: C1,
				hostId: HOST,
				state,
			});
			socket.hear({
				type: "TRANSFER_ERROR",
				requestId,
				code: "WRITE_LOCK_DENIED",
				message: "This window does not hold the write lock for this terminal",
			});
			await vi.advanceTimersByTimeAsync(20_000);
			expect(socket.sent.filter((msg) => msg.type === "TRANSFER_START")).toHaveLength(2);
			expect(transfers().uploads[0]).toMatchObject({ state, sender: false });
		},
	);

	it.each([
		{ what: "Resume", press: () => transfers().resumeUploads([T1]), phase: "asking" },
		{ what: "Discard", press: () => transfers().discardUploads([T1]), phase: "discarding" },
	])("leaves it to $what, pressed while it waits (#1462)", async ({ press, phase }) => {
		mocks.hubFetch.mockResolvedValue({ ok: false } as Response);
		const hub = await hubWithLock();
		await hub.cut();
		await hub.pass();
		expect(transfers().uploads[0]?.resume).toBeNull();
		press();
		expect(transfers().uploads[0]?.resume?.phase).toBe(phase);
		hub.attach();
		await hub.pass(20_000);
		expect(hub.starts()).toHaveLength(2);
	});

	it("shows an upload that ended meanwhile as done, without saying so again (#1462)", async () => {
		const again = await rejoined();
		socket.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: again.requestId,
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			dir: "/home/pi",
			joined: true,
			items: again.items.map((_, itemId) => ({
				itemId,
				state: itemId === 3 ? "cancelled" : "placed",
			})),
			folderConflicts: [],
		});
		await flush();
		socket.hear({
			type: "TRANSFER_STATE",
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			state: "done",
		});
		await flush();
		expect(transfers().uploads).toHaveLength(1);
		expect(transfers().uploads[0]).toMatchObject({ id: T1, state: "done", sender: true });
		expect(said()).toEqual([]);
	});
});

function transfers() {
	return useTransfersStore();
}

describe("answering a conflict", () => {
	it("saves Always do this for the upload's own host, then answers", async () => {
		await startPhotos();
		const configStore = useConfigStore();
		vi.spyOn(configStore, "readProfileLayers").mockResolvedValue({
			host: { transferOnConflict: "skip" },
		});
		const save = vi.spyOn(configStore, "saveProfileWrite").mockResolvedValue(true);
		await transfers().resolve(T1, "upload", "replace", "host");
		expect(save.mock.calls[0]?.[0].requests[0]).toEqual({
			method: "PATCH",
			path: `/api/hosts/${HOST}/profile`,
			body: { profile: { transferOnConflict: "replace" } },
		});
		expect(socket.sent.at(-1)).toEqual({
			type: "TRANSFER_RESOLVE",
			transferId: T1,
			scope: "upload",
			action: "replace",
		});
	});

	it("saves nothing for this time only", async () => {
		await startPhotos();
		const save = vi.spyOn(useConfigStore(), "saveProfileWrite");
		await transfers().resolve(T1, 2, "skip");
		expect(save).not.toHaveBeenCalled();
		expect(socket.sent.at(-1)).toEqual({
			type: "TRANSFER_RESOLVE",
			transferId: T1,
			scope: 2,
			action: "skip",
		});
	});
});

describe("a quit the desktop holds for these uploads", () => {
	const ME = "01ARZ3NDEKTSV4RRFFQ69G5FME";
	const quitting: DesktopBridge = {
		invoke: async () => ({ pending: "quit" }),
		listen: async () => () => undefined,
	};

	function focusOn(holder: string): ReturnType<typeof useFilesPanelStore> {
		useAuthStore().setClientId(ME);
		useWriteLockStore().handleWriteLock(C1, holder);
		const panel = useFilesPanelStore();
		panel.setChannelsInTabs(new Set([C1]));
		panel.setFocused(C1);
		panel.setTransfersCollapsed(true);
		return panel;
	}

	it("opens this window's own panel on its Transfers, to say so", async () => {
		const panel = focusOn(ME);
		const stop = transfers().startWindowGuards(Promise.resolve(quitting));
		await flush();
		expect(transfers().quitPending).toBe("quit");
		expect(panel.shown).toBe(true);
		expect(panel.transfersCollapsed).toBe(false);
		stop();
	});

	it("leaves a reader's choice of panel on a terminal it reads as it was (#838)", async () => {
		const panel = focusOn("01ARZ3NDEKTSV4RRFFQ69G5FOT");
		const stop = transfers().startWindowGuards(Promise.resolve(quitting));
		await flush();
		expect(transfers().quitPending).toBe("quit");
		expect(panel.shown).toBe(false);
		expect(panel.readerChoice(C1)).toBe("none");
		expect(panel.transfersCollapsed).toBe(false);
		stop();
	});
});

describe("a re-drop after a reload", () => {
	type WouldJoin = { transfer_id: string; dir: string; here: boolean } | null;
	type Asked = { channel_id: string; dir: string; items: Record<string, unknown>[] };

	const fileRow = (item_id: number, rel_path: string) => ({
		item_id,
		rel_path,
		kind: "file",
		size: 3,
		state: "interrupted",
		acked: 1,
	});
	const folderRow = (item_id: number, rel_path: string) => ({
		item_id,
		rel_path,
		kind: "dir",
		size: null,
		state: "placed",
	});

	/**
	 * An interrupted upload to /srv/kept that this window lists after its reload, and the hub's
	 * answers about a drop. Returns what it was asked.
	 */
	async function listed(
		wouldJoin: (asked: Asked) => WouldJoin,
		items: Record<string, unknown>[] = [folderRow(0, "docs"), fileRow(1, "docs/a.txt")],
	): Promise<Asked[]> {
		const asked: Asked[] = [];
		const totals = { files: 1, bytes: 3, acked: 1, states: { interrupted: 1 } };
		mocks.hubFetch.mockImplementation(async (url: unknown, init?: { body?: string }) => {
			if (String(url).endsWith("/api/transfers/would-join")) {
				const body = JSON.parse(init?.body ?? "") as Asked;
				asked.push(body);
				return new Response(JSON.stringify({ upload: wouldJoin(body) }));
			}
			return new Response(
				JSON.stringify({
					transfer_id: T1,
					channel_id: C1,
					host_id: HOST,
					dir: "/srv/kept",
					state: "interrupted",
					totals,
					items,
				}),
			);
		});
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [],
			folders: [],
			totals,
		});
		await flush();
		expect(transfers().uploads[0]).toMatchObject({ id: T1, dir: "/srv/kept", sender: false });
		return asked;
	}

	/** As the hub finds it: joined in its own folder, under any spelling of it, else offered. */
	const kept = ({ dir }: Asked): WouldJoin => ({
		transfer_id: T1,
		dir: "/srv/kept",
		here: dir === "/srv/kept" || dir === "/srv/kept/",
	});

	function started(): Extract<ProtocolMessage, { type: "TRANSFER_START" }> {
		const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
		if (start?.type !== "TRANSFER_START") throw new Error("no start");
		return start;
	}

	it("goes to the folder of the interrupted upload of the same tree, which the hub joins", async () => {
		const asked = await listed(kept);
		// The same folder dropped again, on a terminal now in another directory.
		void transfers().begin(target({ dir: "/home/pi" }), [
			rootFromDirectoryHandle(folder("docs", [["a.txt", 3]])),
		]);
		await flush();
		expect(asked).toEqual([
			{
				channel_id: C1,
				dir: "/home/pi",
				items: [
					{ rel_path: "docs", kind: "dir" },
					{ rel_path: "docs/a.txt", kind: "file", size: 3, mtime: 1_700_000_000_000 },
				],
			},
		]);
		const start = started();
		expect(start.dir).toBe("/srv/kept");
		socket.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: start.requestId,
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			dir: "/srv/kept",
			joined: true,
			items: [
				{ itemId: 0, state: "placed" },
				{ itemId: 1, state: "queued" },
			],
			folderConflicts: [],
		});
		await flush();
		expect(transfers().uploads).toHaveLength(1);
		expect(transfers().uploads[0]).toMatchObject({ id: T1, sender: true });
	});

	/** The card over the pane, for folders dropped on a terminal in /home/pi. */
	async function droppedAgain(roots = [folder("docs", [["a.txt", 3]])]): Promise<{
		says: () => string;
		alerts: () => (string | undefined)[];
		press: (label: string) => Promise<void>;
		choose: (dir: string) => Promise<void>;
	}> {
		const root = document.createElement("div");
		document.body.appendChild(root);
		const app = createApp(UploadConfirm, { place: "pane", paneId: "p1" });
		app.mount(root);
		onTestFinished(() => {
			app.unmount();
			root.remove();
		});
		void transfers().begin(target({ confirm: true }), roots.map(rootFromDirectoryHandle));
		await flush();
		const press = async (label: string) => {
			const button = [...root.querySelectorAll("button")].find(
				(each) => each.textContent?.trim() === label,
			);
			if (button === undefined) throw new Error(`no ${label} button`);
			button.click();
			await flush();
		};
		return {
			says: () => root.textContent ?? "",
			alerts: () =>
				[...root.querySelectorAll('[role="alert"]')].map((each) => each.textContent?.trim()),
			press,
			choose: async (dir: string) => {
				await press("Choose folder…");
				const input = root.querySelector<HTMLInputElement>('input[type="text"]');
				if (input === null) throw new Error("no folder to type");
				input.value = dir;
				input.dispatchEvent(new Event("input"));
				await press("Use this folder");
			},
		};
	}

	const RESUMES = "This finishes the interrupted upload of docs/";

	it("names the upload it goes on with in the language of the moment", async () => {
		await listed(kept, [
			folderRow(0, "docs"),
			fileRow(1, "docs/a.txt"),
			folderRow(2, "notes"),
			fileRow(3, "notes/b.txt"),
		]);
		const card = await droppedAgain([
			folder("docs", [["a.txt", 3]]),
			folder("notes", [["b.txt", 3]]),
		]);
		expect(card.says()).toContain("This finishes the interrupted upload of 2 items");
		await useDisplayLanguageStore().choose("fr");
		await flush();
		expect(card.says()).toContain("L’envoi interrompu de 2 éléments va reprendre.");
	});

	it("promises to finish the interrupted upload only while the hub would join it where the drop goes", async () => {
		await listed(kept);
		const card = await droppedAgain();
		expect(card.says()).toContain("› /srv/kept");
		expect(card.says()).toContain(RESUMES);
		await card.choose("/srv/other");
		expect(card.says()).toContain("› /srv/other");
		expect(card.says()).not.toContain(RESUMES);
		await card.choose("/srv/kept/");
		expect(card.says()).toContain(RESUMES);
		// Another window takes it up while the card is open.
		socket.hear({
			type: "TRANSFER_STATE",
			transferId: T1,
			channelId: C1,
			state: "running",
		});
		await flush();
		expect(card.says()).toContain("› /srv/kept/");
		expect(card.says()).not.toContain(RESUMES);
	});

	// Wrong implementation: the hub's words, which name its lock.
	it.each([
		{
			whose: "the terminal it was dropped on",
			holder: "another",
			reserved: false,
			en: "Another window has control of this terminal. Nothing was sent. Request write access, then try again.",
			fr: "Une autre fenêtre a la main sur ce terminal. Rien n’a été envoyé. Demandez l’accès en écriture, puis réessayez.",
		},
		{
			whose: "that terminal, kept for a window that left",
			holder: null,
			reserved: true,
			en: "Another window has control of this terminal. Nothing was sent. Request write access, then try again.",
			fr: "Une autre fenêtre a la main sur ce terminal. Rien n’a été envoyé. Demandez l’accès en écriture, puis réessayez.",
		},
		{
			whose: "the terminal of the interrupted upload of these files",
			holder: "me",
			reserved: false,
			en: "These files belong to an interrupted upload from another terminal, which another window has control of. Nothing was sent. Request write access there, then try again.",
			fr: "Ces fichiers font partie d’un envoi interrompu depuis un autre terminal, sur lequel une autre fenêtre a la main. Rien n’a été envoyé. Demandez-y l’accès en écriture, puis réessayez.",
		},
	])(
		"says on its card that another window has $whose (#1510)",
		async ({ holder, reserved, en, fr }) => {
			useAuthStore().setClientId("me");
			await listed(() => null);
			const card = await droppedAgain();
			await card.press("Upload");
			useWriteLockStore().handleWriteLock(C1, holder, reserved);
			socket.hear({
				type: "TRANSFER_ERROR",
				requestId: started().requestId,
				code: "WRITE_LOCK_DENIED",
				message: "This window does not hold the write lock for this terminal",
			});
			await flush();
			expect(card.alerts()).toEqual([en]);
			await useDisplayLanguageStore().choose("fr");
			await flush();
			expect(card.alerts()).toEqual([fr]);
			expect(useToastStore().messages).toEqual([]);
		},
	);

	// Wrong implementation: the refusal as it was, while this window may now try again.
	it.each(["me", null])(
		"drops that refusal from its card once the terminal's holder is %s, and starts again (#1510)",
		async (holder) => {
			useAuthStore().setClientId("me");
			await listed(() => null);
			const card = await droppedAgain();
			await card.press("Upload");
			useWriteLockStore().handleWriteLock(C1, "another");
			socket.hear({
				type: "TRANSFER_ERROR",
				requestId: started().requestId,
				code: "WRITE_LOCK_DENIED",
				message: "This window does not hold the write lock for this terminal",
			});
			await flush();
			expect(card.alerts()).toHaveLength(1);
			useWriteLockStore().handleWriteLock(C1, holder);
			await flush();
			expect(card.alerts()).toEqual([]);
			await card.press("Upload");
			expect(socket.sent.filter((msg) => msg.type === "TRANSFER_START")).toHaveLength(2);
		},
	);

	// Wrong implementations: the last refusal, or the promise it had replaced, while the next try
	// waits; a second press that starts it twice (#1399).
	it.each(["another", "me"])(
		"says neither its last refusal nor its promise once Upload is pressed again, and starts it once, the terminal's holder being %s (#1510)",
		async (holder) => {
			useAuthStore().setClientId("me");
			let answer: (layers: object) => void = () => undefined;
			vi.spyOn(useConfigStore(), "readProfileLayers").mockReturnValue(
				new Promise((resolve) => {
					answer = resolve;
				}),
			);
			await listed(kept);
			const card = await droppedAgain();
			expect(card.says()).toContain(RESUMES);
			const starts = () => socket.sent.filter((msg) => msg.type === "TRANSFER_START");
			const refuse = async () => {
				socket.hear({
					type: "TRANSFER_ERROR",
					requestId: starts().at(-1)?.requestId,
					code: "WRITE_LOCK_DENIED",
					message: "This window does not hold the write lock for this terminal",
				});
				await flush();
			};
			await card.press("Upload");
			useWriteLockStore().handleWriteLock(C1, holder);
			await refuse();
			expect(card.alerts()).toHaveLength(1);
			// The settings it is saved in are read first, and slowly.
			void transfers().confirmPending({ dontAskAgain: "host" });
			await flush();
			expect(starts()).toHaveLength(1);
			expect(card.alerts()).toEqual([]);
			expect(card.says()).toContain("› /srv/kept");
			expect(card.says()).not.toContain(RESUMES);
			void transfers().confirmPending({ dontAskAgain: "host" });
			answer({});
			await flush();
			expect(starts()).toHaveLength(2);
			expect(card.alerts()).toEqual([]);
			expect(card.says()).not.toContain(RESUMES);
			await refuse();
			expect(card.alerts()).toHaveLength(1);
		},
	);

	// Wrong implementation: the start sent for a card that is gone.
	it("starts nothing when it is cancelled while its settings are read", async () => {
		let answer: (layers: object) => void = () => undefined;
		vi.spyOn(useConfigStore(), "readProfileLayers").mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		await listed(() => null);
		const card = await droppedAgain();
		void transfers().confirmPending({ dontAskAgain: "host" });
		await flush();
		await card.press("Cancel");
		answer({});
		await flush();
		expect(socket.sent.some((msg) => msg.type === "TRANSFER_START")).toBe(false);
	});

	it("promises nothing any more once the hub refused the start", async () => {
		await listed(kept);
		const card = await droppedAgain();
		await card.press("Upload");
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId: started().requestId,
			code: "NOT_A_DIRECTORY",
			message: "The destination is not a folder",
		});
		await flush();
		expect(card.says()).toContain("The destination is not a folder");
		expect(card.says()).not.toContain(RESUMES);
	});

	it.each(["placed", "skipped"])(
		"promises nothing any more once another window left its last file %s",
		async (state) => {
			await listed(kept);
			const card = await droppedAgain();
			expect(card.says()).toContain(RESUMES);
			const totals = { files: 1, bytes: 3, acked: 3, states: { [state]: 1 } };
			socket.hear({
				type: "TRANSFER_PROGRESS",
				transferId: T1,
				channelId: C1,
				items: [{ itemId: 1, state, acked: 3 }],
				folders: [],
				totals,
			});
			await flush();
			expect(card.says()).toContain("› /srv/kept");
			expect(card.says()).not.toContain(RESUMES);
		},
	);

	it("stays usable where it was dropped when the hub cannot be asked", async () => {
		await listed(() => {
			throw new Error("no answer");
		});
		const card = await droppedAgain();
		await card.press("Upload");
		expect(started().dir).toBe("/home/pi");
	});

	it("goes to the terminal's folder, promising nothing, when the hub would join no upload", async () => {
		await listed(() => null);
		const card = await droppedAgain();
		expect(card.says()).toContain("› /home/pi");
		expect(card.says()).not.toContain("interrupted upload");
		await card.press("Upload");
		expect(started().dir).toBe("/home/pi");
	});

	it("asks about what it sends, without the names Windows refuses", async () => {
		useHostsStore().hosts = [{ id: HOST, label: "AD", os: "windows" } as never];
		const asked = await listed(kept);
		await droppedAgain([
			folder("docs", [
				["a.txt", 3],
				["aux.txt", 3],
			]),
		]);
		expect(asked[0]?.items.map((item) => item.rel_path)).toEqual(["docs", "docs/a.txt"]);
	});

	it("stays in the terminal's folder when, in the other one, Windows would take another tree", async () => {
		useHostsStore().hosts = [{ id: HOST, label: "AD", os: "windows" } as never];
		const long = `C:\\${"d".repeat(200)}`;
		const name = `${"n".repeat(80)}.txt`;
		// Too long under the terminal's folder only: the tree is a.txt there, both files in C:\kept.
		const asked = await listed(({ dir, items }) =>
			items.length === 2 ? { transfer_id: T1, dir: "C:\\kept", here: dir === "C:\\kept" } : null,
		);
		void transfers().begin(target({ dir: long, confirm: true }), [
			rootFromDirectoryHandle(
				folder("docs", [
					["a.txt", 3],
					[name, 3],
				]),
			),
		]);
		await flush();
		// The second question is about what C:\\kept would get.
		expect(asked.map(({ dir, items }) => [dir, items.length])).toEqual([
			[long, 2],
			["C:\\kept", 3],
		]);
		expect(transfers().pending?.target.dir).toBe(long);
		expect(transfers().pending?.problems.map((each) => each.relPath)).toEqual([`docs/${name}`]);
		expect(transfers().pendingJoins).toBeNull();
		void transfers().confirmPending({ skipProblems: true });
		await flush();
		const start = started();
		expect(start.dir).toBe(long);
		expect(start.items.map((item) => item.relPath)).toEqual(["docs", "docs/a.txt"]);
	});
});

describe("the upload's card (#1378)", () => {
	/** A folder whose content is told once `tell` is called. */
	function slowFolder(files: [string, number][]) {
		let tell = () => {};
		const told = new Promise<void>((resolve) => (tell = resolve));
		const whole = folder("docs", files);
		const slow: DirectoryHandleLike = {
			...whole,
			async *values() {
				await told;
				yield* whole.values();
			},
		};
		return { slow, tell };
	}

	/** The card over the pane, for what was dropped on it. */
	async function dropped(handle: DirectoryHandleLike) {
		const root = document.createElement("div");
		document.body.appendChild(root);
		const app = createApp(UploadConfirm, { place: "pane", paneId: "p1" });
		app.mount(root);
		onTestFinished(() => {
			app.unmount();
			root.remove();
		});
		void useTransfersStore().begin(target({ confirm: true }), [rootFromDirectoryHandle(handle)]);
		await flush();
		const button = (label: string) =>
			[...root.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
		return {
			root,
			button,
			/** Its buttons in order, the one with the keyboard marked. */
			foot: () =>
				[...root.querySelectorAll<HTMLButtonElement>(".files-question__buttons button")].map((el) =>
					[
						el.textContent?.trim(),
						...(/app-button--(main|quiet|danger)/.exec(el.className)?.slice(1) ?? []),
						...(el.disabled ? ["disabled"] : []),
						...(el === document.activeElement ? ["keyboard"] : []),
					].join(", "),
				),
		};
	}

	it("Cancel alone while it counts, then Cancel and Upload, which gets the keyboard", async () => {
		const { slow, tell } = slowFolder([["a.txt", 3]]);
		const { root, button, foot } = await dropped(slow);
		expect(foot()).toEqual(["Cancel, keyboard"]);
		expect(button("Choose folder…")).toBeUndefined();
		tell();
		await flush();
		expect(foot()).toEqual(["Cancel", "Upload, main, keyboard"]);
		expect(button("Choose folder…")?.closest(".files-question__to")?.textContent).toContain(
			"/home/pi",
		);
		button("Upload")?.click();
		await flush();
		expect(foot().slice(0, 1)).toEqual(["Cancel"]);
		expect(foot()[1]).toContain("Starting…, main, disabled");
		expect(button("Choose folder…")).toBeDefined();
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId: socket.sent.find((msg) => msg.type === "TRANSFER_START")?.requestId,
			code: "X",
			message: "no room",
		});
		await flush();
		const said = root.querySelector('.files-question__foot [role="alert"]');
		expect(said?.textContent).toContain("no room");
		expect(foot()).toHaveLength(2);
	});

	it("offers names a host refuses to be left out, main too, and no other folder", async () => {
		useHostsStore().hosts = [{ id: HOST, label: "AD", os: "windows" } as never];
		const { button, foot } = await dropped(
			folder("docs", [
				["a.txt", 3],
				["aux.txt", 3],
			]),
		);
		expect(foot()).toEqual(["Cancel", "Skip those, main, keyboard"]);
		expect(button("Choose folder…")).toBeUndefined();
		button("Skip those")?.click();
		await flush();
		expect(foot()[1]).toContain(", main, disabled");
		const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
		expect(start?.type === "TRANSFER_START" && start.items.map((item) => item.relPath)).toEqual([
			"docs",
			"docs/a.txt",
		]);
	});

	it("Close alone, with the keyboard, for more files than an upload takes: nothing starts it", async () => {
		const { slow, tell } = slowFolder(
			Array.from({ length: 100_001 }, (_, i): [string, number] => [`f${i}`, 0]),
		);
		const { root, button, foot } = await dropped(slow);
		tell();
		await vi.waitFor(() => expect(foot()).toEqual(["Close, keyboard"]), { timeout: 20_000 });
		expect(root.textContent).toContain("100,000");
		expect([...root.querySelectorAll("button")].map((el) => el.textContent?.trim())).toEqual([
			"Close",
		]);
		expect(root.querySelector("input")).toBeNull();
		button("Close")?.click();
		await flush();
		expect(root.querySelector('[role="dialog"]')).toBeNull();
		expect(socket.sent.filter((msg) => msg.type === "TRANSFER_START")).toEqual([]);
	}, 30_000);

	it("uploads to the folder typed and taken, an empty one changing nothing", async () => {
		const { root, button, foot } = await dropped(folder("docs", [["a.txt", 3]]));
		const typed = async (dir: string) => {
			button("Choose folder…")?.click();
			await flush();
			const input = root.querySelector<HTMLInputElement>('input[type="text"]');
			if (input === null) throw new Error("no folder to type");
			expect(document.activeElement).toBe(input);
			expect(button("Choose folder…")).toBeUndefined();
			input.value = dir;
			input.dispatchEvent(new Event("input"));
			button("Use this folder")?.click();
			await flush();
			expect(foot()[1]).toBe("Upload, main, keyboard");
		};
		await typed("  ");
		expect(root.textContent).toContain("› /home/pi");
		await typed("/srv/<b>new</b>");
		// A path stays text.
		expect(root.textContent).toContain("› /srv/<b>new</b>");
		button("Upload")?.click();
		await flush();
		const start = socket.sent.find((msg) => msg.type === "TRANSFER_START");
		expect(start?.type === "TRANSFER_START" && start.dir).toBe("/srv/<b>new</b>");
	});

	it("counts the names a Windows host refuses again for the folder typed", async () => {
		useHostsStore().hosts = [{ id: HOST, label: "AD", os: "windows" } as never];
		const { root, button, foot } = await dropped(folder("docs", [["a.txt", 3]]));
		expect(foot()[1]).toBe("Upload, main, keyboard");
		button("Choose folder…")?.click();
		await flush();
		const input = root.querySelector<HTMLInputElement>('input[type="text"]');
		if (input === null) throw new Error("no folder to type");
		input.value = `C:\\${"d".repeat(40_000)}`;
		input.dispatchEvent(new Event("input"));
		button("Use this folder")?.click();
		await flush();
		expect(root.querySelectorAll("li code")[0]?.textContent).toBe("docs");
		expect(button("Upload")).toBeUndefined();
	});

	it("keeps a folder being typed when the hub refuses names, until it is taken", async () => {
		const { root, button, foot } = await dropped(folder("docs", [["a.txt", 3]]));
		button("Upload")?.click();
		await flush();
		button("Choose folder…")?.click();
		await flush();
		const input = root.querySelector<HTMLInputElement>('input[type="text"]');
		if (input === null) throw new Error("no folder to type");
		input.value = "/srv/other";
		input.dispatchEvent(new Event("input"));
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId: socket.sent.find((msg) => msg.type === "TRANSFER_START")?.requestId,
			code: "INVALID_NAMES",
			message: "refused",
			names: [{ relPath: "docs/a.txt", reason: "taken by the system" }],
		});
		await flush();
		expect(root.querySelector("li code")?.textContent).toBe("docs/a.txt");
		expect(root.querySelector('input[type="text"]')).toBe(input);
		expect(input.value).toBe("/srv/other");
		expect(document.activeElement).toBe(input);
		expect(button("Choose folder…")).toBeUndefined();
		button("Use this folder")?.click();
		await flush();
		expect(root.textContent).toContain("› /srv/other");
		expect(root.querySelector('input[type="text"]')).toBeNull();
		expect(foot()).toHaveLength(2);
	});

	it("types no folder for another drop that takes its place", async () => {
		const { root, button } = await dropped(folder("docs", [["a.txt", 3]]));
		button("Choose folder…")?.click();
		await flush();
		expect(root.querySelector('input[type="text"]')).not.toBeNull();
		void useTransfersStore().begin(target({ confirm: true }), [
			rootFromDirectoryHandle(folder("more", [["b.txt", 3]])),
		]);
		await flush();
		expect(root.querySelector('[role="dialog"]')).not.toBeNull();
		expect(root.querySelector('input[type="text"]')).toBeNull();
	});

	it.each(["host", "global"])("choosing where (%s) ticks Don't ask again", async (where) => {
		const { root } = await dropped(folder("docs", [["a.txt", 3]]));
		const box = root.querySelector<HTMLInputElement>('input[type="checkbox"]');
		expect(box?.checked).toBe(false);
		const radio = root.querySelector<HTMLInputElement>(`input[type="radio"][value="${where}"]`);
		// The host is the one preset: pressing it says so too.
		radio?.click();
		await flush();
		expect([box?.checked, radio?.checked]).toEqual([true, true]);
	});
});

describe("an upload another window sends", () => {
	it("is read whole the first time it is heard of, and sends nothing", async () => {
		mocks.hubFetch.mockResolvedValue(
			new Response(
				JSON.stringify({
					transfer_id: T1,
					channel_id: C1,
					host_id: HOST,
					dir: "/srv",
					state: "running",
					totals: { files: 1, bytes: 5, acked: 0, states: { sending: 1 } },
					items: [
						{ item_id: 0, rel_path: "x.bin", kind: "file", size: 5, state: "sending", acked: 0 },
					],
				}),
				{ status: 200 },
			),
		);
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 0, state: "sending", acked: 0 }],
			folders: [],
			totals: { files: 1, bytes: 5, acked: 0, states: { sending: 1 } },
		});
		await flush();
		expect(String(mocks.hubFetch.mock.calls[0]?.[0])).toMatch(new RegExp(`/api/transfers/${T1}$`));
		expect(transfers().uploads[0]).toMatchObject({ id: T1, label: "x.bin", sender: false });
		expect(puts).toHaveLength(0);
		// Not this window's: nothing to ask before leaving, nothing for the desktop shell.
		expect(transfers().report.inProgress).toBe(0);
	});
});

// ─── After a crash or a restart (#837) ───────────────────────────────────────

describe("resuming after a crash or a restart", () => {
	const T2 = "01ARZ3NDEKTSV4RRFFQ69G5FT2";
	const WHEN = 1_700_000_000_000;

	function domError(name: string): Error {
		return Object.assign(new Error(name), { name });
	}

	function keptFile(name: string, size: number, lastModified = WHEN): File {
		return new File([new Uint8Array(size)], name, { lastModified });
	}

	/** The kept folder `photos`, as IndexedDB gives it back, its access answered by `access`. */
	function photosHandle(files: Record<string, File>, access: () => Promise<string>) {
		const requestPermission = vi.fn(access);
		const queryPermission = vi.fn(async () => "prompt");
		const handle = {
			kind: "directory",
			name: "photos",
			requestPermission,
			queryPermission,
			getDirectoryHandle: async () => {
				throw domError("NotFoundError");
			},
			getFileHandle: async (name: string) => {
				const found = files[name];
				if (found === undefined) throw domError("NotFoundError");
				return { kind: "file", name, getFile: async () => found };
			},
		};
		return { handle, requestPermission, queryPermission };
	}

	/** What IndexedDB kept of an upload of photos/ (a.jpg, b.jpg, c.jpg, 10 bytes each). */
	function keep(transferId: string, handle: unknown): void {
		handles.uploads.set(transferId, {
			transferId,
			hostId: HOST,
			channelId: C1,
			dir: "/home/pi",
			savedAt: WHEN,
			roots: [{ name: "photos", kind: "directory", handle }],
		});
		handles.items.set(
			transferId,
			["a.jpg", "b.jpg", "c.jpg"].map((name, i) => ({
				transferId,
				itemId: i + 1,
				relPath: `photos/${name}`,
				root: 0,
				pathInRoot: name,
				size: 10,
				lastModified: WHEN,
			})),
		);
	}

	/** The upload as the hub describes it after its restart: a.jpg placed, b.jpg half there. */
	function described(transferId: string, extra: Record<string, unknown> = {}) {
		return {
			transfer_id: transferId,
			channel_id: C1,
			host_id: HOST,
			dir: "/home/pi",
			state: "interrupted",
			updated_at: "2026-11-05T09:00:00.000Z",
			from_this_device: true,
			totals: { files: 3, bytes: 30, acked: 15, states: { placed: 1, interrupted: 2 } },
			items: [
				{ item_id: 0, rel_path: "photos", kind: "dir", size: null, state: "placed" },
				{
					item_id: 1,
					rel_path: "photos/a.jpg",
					kind: "file",
					size: 10,
					state: "placed",
					acked: 10,
				},
				{
					item_id: 2,
					rel_path: "photos/b.jpg",
					kind: "file",
					size: 10,
					state: "interrupted",
					acked: 5,
				},
				{
					item_id: 3,
					rel_path: "photos/c.jpg",
					kind: "file",
					size: 10,
					state: "interrupted",
					acked: 0,
				},
			],
			...extra,
		};
	}

	/** The hub: each upload described as given, and listed. */
	function hubHolds(...bodies: ReturnType<typeof described>[]): void {
		mocks.hubFetch.mockImplementation(async (url: unknown) => {
			const path = String(url);
			const one = /\/api\/transfers\/([0-9A-Z]+)$/.exec(path);
			if (one !== null) {
				const body = bodies.find((b) => b.transfer_id === one[1]);
				return body === undefined
					? new Response("{}", { status: 404 })
					: new Response(JSON.stringify(body));
			}
			return new Response(JSON.stringify({ transfers: bodies }));
		});
	}

	/** STATE_SYNC as a window hears it at its start, listing the interrupted uploads. */
	async function started(...entries: { id: string; fromThisDevice?: boolean; label?: string }[]) {
		socket.hear({
			type: "STATE_SYNC",
			sessions: [],
			channels: [],
			transfers: entries.map((entry) => ({
				transferId: entry.id,
				channelId: C1,
				hostId: HOST,
				dir: "/home/pi",
				state: "interrupted",
				totals: { files: 3, bytes: 30, acked: 15, states: { placed: 1, interrupted: 2 } },
				updatedAt: "2026-11-05T09:00:00.000Z",
				fromThisDevice: entry.fromThisDevice ?? true,
				...(entry.label !== undefined ? { deviceLabel: entry.label } : {}),
			})),
		});
		await flush();
	}

	const resumes = () => socket.sent.filter((msg) => msg.type === "TRANSFER_RESUME");

	beforeEach(() => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			transfer: { maxConcurrent: 2 },
		};
	});

	it("lists what the hub reports interrupted, reads its handles, says so once, and resumes nothing by itself", async () => {
		const photos = photosHandle({}, async () => "granted");
		keep(T1, photos.handle);
		hubHolds(described(T1));
		const show = vi.spyOn(useToastStore(), "show");
		await started({ id: T1 });
		expect(transfers().interrupted).toEqual([
			expect.objectContaining({
				id: T1,
				label: "photos/",
				state: "interrupted",
				fromThisDevice: true,
				kept: "kept",
				resume: null,
			}),
		]);
		expect(useToastStore().messages.map((notice) => notice.text)).toEqual([
			"1 upload was interrupted: resume it in Transfers",
		]);
		await started({ id: T1 });
		expect(show).toHaveBeenCalledTimes(1);
		expect(resumes()).toEqual([]);
		expect(photos.requestPermission).not.toHaveBeenCalled();
	});

	it("asks access inside the click, never from queryPermission, and sends only what is not placed, from the hub's offsets", async () => {
		const photos = photosHandle(
			{
				"a.jpg": keptFile("a.jpg", 10),
				"b.jpg": keptFile("b.jpg", 10),
				"c.jpg": keptFile("c.jpg", 10),
			},
			async () => "granted",
		);
		keep(T1, photos.handle);
		hubHolds(described(T1));
		await started({ id: T1 });

		transfers().resumeUploads([T1]);
		// Asked before the click's handler returns: its activation is what lets it through.
		expect(photos.requestPermission).toHaveBeenCalledWith({ mode: "read" });
		expect(photos.queryPermission).not.toHaveBeenCalled();
		expect(transfers().interrupted[0]?.resume).toEqual({ phase: "asking" });
		await flush();
		expect(resumes()).toEqual([{ type: "TRANSFER_RESUME", transferIds: [T1] }]);
		expect(transfers().interrupted[0]).toMatchObject({
			sender: true,
			resume: { phase: "resuming" },
		});

		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [
				{ itemId: 2, state: "sending", acked: 5 },
				{ itemId: 3, state: "sending", acked: 0 },
			],
			folders: [],
			totals: { files: 3, bytes: 30, acked: 15, states: { placed: 1, sending: 2 } },
		});
		socket.hear({
			type: "TRANSFER_STATE",
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			state: "running",
		});
		await flush();
		expect(puts.map((p) => [p.transferId, p.itemId, p.offset, p.size])).toEqual([
			[T1, 2, 5, 5],
			[T1, 3, 0, 10],
		]);
		// Running again, it leaves the interrupted ones for its group.
		expect(transfers().interrupted).toEqual([]);
		expect(transfers().uploads[0]).toMatchObject({ id: T1, state: "running", resume: null });
		expect(transfers().report.inProgress).toBe(1);
	});

	it("asks about a file changed since it was sent, leaves out one gone, and sends the changed one again from the start if asked", async () => {
		const grown = keptFile("b.jpg", 12, WHEN + 5_000);
		const photos = photosHandle(
			{ "a.jpg": keptFile("a.jpg", 10), "b.jpg": grown },
			async () => "granted",
		);
		keep(T1, photos.handle);
		hubHolds(described(T1));
		await started({ id: T1 });

		transfers().resumeUploads([T1]);
		await flush();
		// Nothing goes before its answer.
		expect(resumes()).toEqual([]);
		expect(transfers().interrupted[0]?.resume).toEqual({
			phase: "changed",
			files: [
				{
					itemId: 2,
					relPath: "photos/b.jpg",
					was: { size: 10, lastModified: WHEN },
					now: { size: 12, lastModified: WHEN + 5_000 },
					answer: null,
				},
			],
			gone: 1,
			unreadable: 0,
		});

		transfers().answerChanged(T1, 2, "restart");
		expect(resumes()).toEqual([
			{
				type: "TRANSFER_RESUME",
				transferIds: [T1],
				files: [
					{ transferId: T1, itemId: 3, action: "skip", why: "gone" },
					{ transferId: T1, itemId: 2, action: "restart", size: 12, mtime: WHEN + 5_000 },
				],
			},
		]);
		expect(transfers().interrupted[0]?.items.find((item) => item.itemId === 2)).toMatchObject({
			size: 12,
			acked: 0,
		});
		expect(transfers().interrupted[0]?.leftOut).toEqual({ gone: 1, unreadable: 0 });
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 2, state: "sending", acked: 0 }],
			folders: [],
			totals: { files: 3, bytes: 32, acked: 10, states: { placed: 1, sending: 1, skipped: 1 } },
		});
		await flush();
		expect(puts.map((p) => [p.itemId, p.offset, p.size])).toEqual([[2, 0, 12]]);
	});

	it("leaves a changed file out when told to skip it", async () => {
		const photos = photosHandle(
			{
				"a.jpg": keptFile("a.jpg", 10),
				"b.jpg": keptFile("b.jpg", 10, WHEN + 1),
				"c.jpg": keptFile("c.jpg", 9),
			},
			async () => "granted",
		);
		keep(T1, photos.handle);
		hubHolds(described(T1));
		await started({ id: T1 });
		transfers().resumeUploads([T1]);
		await flush();
		expect(resumes()).toEqual([]);
		transfers().answerChanged(T1, "all", "skip");
		expect(resumes()[0]).toEqual({
			type: "TRANSFER_RESUME",
			transferIds: [T1],
			files: [
				{ transferId: T1, itemId: 2, action: "skip", why: "changed" },
				{ transferId: T1, itemId: 3, action: "skip", why: "changed" },
			],
		});
	});

	it("falls back to a drop, without hanging, when access is refused or never answered", async () => {
		const refused = photosHandle({}, async () => {
			throw domError("NotAllowedError");
		});
		keep(T1, refused.handle);
		const silent = photosHandle({}, () => new Promise<string>(() => undefined));
		keep(T2, silent.handle);
		hubHolds(described(T1), described(T2));
		await started({ id: T1 }, { id: T2 });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			transfers().resumeUploads([T1, T2]);
			await vi.advanceTimersByTimeAsync(14_000);
			expect(transfers().interrupted.map((u) => u.resume)).toEqual([
				{ phase: "redrop", why: "denied" },
				{ phase: "asking" },
			]);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(transfers().interrupted.map((u) => u.resume)).toEqual([
				{ phase: "redrop", why: "denied" },
				{ phase: "redrop", why: "timeout" },
			]);
		} finally {
			vi.useRealTimers();
		}
		expect(resumes()).toEqual([]);
	});

	it("keeps it interrupted, saying why, when the host's passphrase is cancelled; Resume asks again", async () => {
		const photos = photosHandle(
			{
				"a.jpg": keptFile("a.jpg", 10),
				"b.jpg": keptFile("b.jpg", 10),
				"c.jpg": keptFile("c.jpg", 10),
			},
			async () => "granted",
		);
		keep(T1, photos.handle);
		hubHolds(described(T1));
		await started({ id: T1 });
		transfers().resumeUploads([T1]);
		await flush();
		expect(resumes()).toHaveLength(1);
		socket.hear({
			type: "TRANSFER_STATE",
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			state: "interrupted",
			reason: "needs_passphrase",
		});
		expect(transfers().interrupted[0]).toMatchObject({
			id: T1,
			reason: "needs_passphrase",
			sender: false,
			resume: null,
		});
		transfers().resumeUploads([T1]);
		await flush();
		expect(resumes()).toHaveLength(2);
		expect(photos.requestPermission).toHaveBeenCalledTimes(2);
	});

	it("resumes all in one request, so that the hub asks one host at a time", async () => {
		const files = { "b.jpg": keptFile("b.jpg", 10), "c.jpg": keptFile("c.jpg", 10) };
		keep(T1, photosHandle(files, async () => "granted").handle);
		keep(T2, photosHandle(files, async () => "granted").handle);
		hubHolds(described(T1), described(T2));
		await started({ id: T1 }, { id: T2 });
		transfers().resumeUploads([T1, T2]);
		await flush();
		expect(resumes()).toEqual([{ type: "TRANSFER_RESUME", transferIds: [T1, T2] }]);
	});

	it("does not resume another device's upload, nor one whose files were not kept", async () => {
		hubHolds(
			described(T1),
			described(T2, { from_this_device: false, device_label: "Paired from 10.0.0.2" }),
		);
		const load = vi.spyOn(handles.store, "load");
		await started({ id: T1 }, { id: T2, fromThisDevice: false, label: "Paired from 10.0.0.2" });
		expect(transfers().interrupted).toEqual([
			expect.objectContaining({ id: T1, fromThisDevice: true, kept: "none" }),
			expect.objectContaining({
				id: T2,
				fromThisDevice: false,
				deviceLabel: "Paired from 10.0.0.2",
				kept: "none",
			}),
		]);
		// Only this device holds its files: nothing of the other's is looked for.
		expect(load.mock.calls.map((call) => call[0])).toEqual([T1]);
		transfers().resumeUploads([T1, T2]);
		await flush();
		expect(resumes()).toEqual([]);
		expect(transfers().interrupted.map((u) => u.resume)).toEqual([
			{ phase: "redrop", why: "unsupported" },
			null,
		]);
	});

	it("keeps them on Not now, and Discard lets the handles go once the hub says it discarded them", async () => {
		keep(T1, photosHandle({}, async () => "granted").handle);
		hubHolds(described(T1));
		await started({ id: T1 });
		transfers().notNow();
		expect(transfers().interruptedFolded).toBe(true);
		// Not over: Clear finished keeps it too.
		transfers().dismissFinished();
		expect(transfers().interrupted).toHaveLength(1);
		expect(handles.uploads.has(T1)).toBe(true);

		transfers().discardUploads([T1]);
		expect(socket.sent.filter((msg) => msg.type === "TRANSFER_DISCARD")).toEqual([
			{ type: "TRANSFER_DISCARD", transferIds: [T1] },
		]);
		expect(transfers().interrupted[0]?.resume).toEqual({ phase: "discarding" });
		socket.hear({
			type: "TRANSFER_STATE",
			transferId: T1,
			channelId: C1,
			hostId: HOST,
			state: "discarded",
		});
		await flush();
		expect(transfers().interrupted).toEqual([]);
		expect(handles.uploads.has(T1)).toBe(false);
	});

	it("offers a resume again once a connection lost while it was asked for is back", async () => {
		const photos = photosHandle(
			{ "b.jpg": keptFile("b.jpg", 10), "c.jpg": keptFile("c.jpg", 10) },
			async () => "granted",
		);
		keep(T1, photos.handle);
		hubHolds(described(T1));
		await started({ id: T1 });
		transfers().resumeUploads([T1]);
		await flush();
		expect(transfers().interrupted[0]?.resume).toMatchObject({ phase: "resuming" });
		socket.drop();
		transfers().rejoin();
		await started({ id: T1 });
		expect(transfers().interrupted[0]).toMatchObject({ sender: false, resume: null });
		transfers().resumeUploads([T1]);
		await flush();
		expect(resumes()).toHaveLength(2);
	});

	it.each([
		["goes on without asking when it is that version", 12, 12, WHEN + 5_000, false],
		["asks when it is the first version again, of the same size", 10, 10, WHEN, true],
		["asks when it has that version's date and another size", 12, 10, WHEN + 5_000, true],
	])(
		"after a changed file was sent again, a second resume %s",
		async (_, held, size, lastModified, asks) => {
			const photos = photosHandle(
				{
					"b.jpg": keptFile("b.jpg", size, lastModified),
					"c.jpg": keptFile("c.jpg", 10),
				},
				async () => "granted",
			);
			// What was kept is the first version, 10 bytes of WHEN; the hub is receiving the next one.
			keep(T1, photos.handle);
			const body = described(T1);
			hubHolds({
				...body,
				items: body.items.map((item) =>
					item.item_id === 2 ? { ...item, size: held, mtime: WHEN + 5_000 } : item,
				),
			});
			await started({ id: T1 });
			transfers().resumeUploads([T1]);
			await flush();
			if (!asks) {
				expect(resumes()).toEqual([{ type: "TRANSFER_RESUME", transferIds: [T1] }]);
				socket.hear({
					type: "TRANSFER_PROGRESS",
					transferId: T1,
					channelId: C1,
					items: [{ itemId: 2, state: "sending", acked: 5 }],
					folders: [],
					totals: { files: 3, bytes: 32, acked: 15, states: { placed: 1, sending: 1, queued: 1 } },
				});
				socket.hear({ type: "TRANSFER_STATE", transferId: T1, channelId: C1, state: "running" });
				await flush();
				expect(puts.map((p) => [p.transferId, p.itemId, p.offset, p.size])).toEqual([
					[T1, 2, 5, 7],
				]);
				return;
			}
			expect(resumes()).toEqual([]);
			expect(transfers().interrupted[0]?.resume).toMatchObject({
				phase: "changed",
				files: [
					{
						itemId: 2,
						was: { size: held, lastModified: WHEN + 5_000 },
						now: { size, lastModified },
					},
				],
			});
		},
	);

	it("does not start the first drop again once a resume sent a changed file anew", async () => {
		await startPhotos();
		const photos = photosHandle(
			{
				"a.jpg": keptFile("a.jpg", 10),
				"b.jpg": keptFile("b.jpg", 12, WHEN + 5_000),
				"c.jpg": keptFile("c.jpg", 10),
			},
			async () => "granted",
		);
		keep(T1, photos.handle);
		hubHolds(described(T1));
		socket.drop();
		transfers().rejoin();
		await flush();
		const starts = () => socket.sent.filter((msg) => msg.type === "TRANSFER_START");
		const again = starts()[1];
		if (again?.type !== "TRANSFER_START") throw new Error("no rejoin");
		socket.hear({
			type: "TRANSFER_ERROR",
			requestId: again.requestId,
			code: "HOST_NOT_CONNECTED",
			message: "This terminal's host could not be connected",
		});
		await flush();
		transfers().resumeUploads([T1]);
		await flush();
		transfers().answerChanged(T1, 2, "restart");
		expect(resumes()).toHaveLength(1);
		socket.hear({ type: "TRANSFER_STATE", transferId: T1, channelId: C1, state: "running" });
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [{ itemId: 2, state: "sending", acked: 0 }],
			folders: [],
			totals: { files: 3, bytes: 32, acked: 10, states: { placed: 1, sending: 1, queued: 1 } },
		});
		await flush();
		expect(transfers().uploads[0]).toMatchObject({ id: T1, state: "running", sender: true });
		socket.drop();
		transfers().rejoin();
		await flush();
		// It waits for a click: the tree first dropped is no longer the upload's.
		expect(starts()).toHaveLength(2);
		expect(transfers().interrupted[0]).toMatchObject({ id: T1, sender: false });
	});

	it("lets go of handles the hub no longer lists once they are 7 days old, and of no other", async () => {
		const old = WHEN - 8 * 24 * 60 * 60_000;
		vi.spyOn(Date, "now").mockReturnValue(WHEN);
		for (const [id, savedAt] of [
			[T1, old],
			[T2, old],
			["01ARZ3NDEKTSV4RRFFQ69G5FT3", WHEN - 60_000],
		] as const) {
			keep(id, null);
			handles.uploads.set(id, { ...(handles.uploads.get(id) as KeptUpload), savedAt });
		}
		// The hub still holds T1; T2 and the young one it no longer lists.
		hubHolds(described(T1));
		await started({ id: T1 });
		expect([...handles.uploads.keys()].sort()).toEqual([T1, "01ARZ3NDEKTSV4RRFFQ69G5FT3"].sort());
	});
});

// The settings that reach the hub and the sender (#937).
describe("the settings an upload carries", () => {
	const allSending = () =>
		socket.hear({
			type: "TRANSFER_PROGRESS",
			transferId: T1,
			channelId: C1,
			items: [1, 2, 3].map((itemId) => ({ itemId, state: "sending", acked: 0 })),
			folders: [],
			totals: { files: 3, bytes: 2 * MiB + 31, acked: 0, states: { sending: 3 } },
		});

	it("sends the target's onConflict in TRANSFER_START", async () => {
		const { start } = await startPhotos(target({ onConflict: "skip" }));
		expect(start.onConflict).toBe("skip");
	});

	it("sends one file at a time when transfer.maxConcurrent is 1", async () => {
		useConfigStore().uiConfig = { onChannelDead: "readonly", transfer: { maxConcurrent: 1 } };
		await startPhotos();
		allSending();
		await flush();
		expect(puts.map((p) => p.itemId)).toEqual([1]);
	});

	it("sends three files at once when transfer.maxConcurrent is 3", async () => {
		useConfigStore().uiConfig = { onChannelDead: "readonly", transfer: { maxConcurrent: 3 } };
		await startPhotos();
		allSending();
		await flush();
		expect(puts.map((p) => p.itemId)).toEqual([1, 2, 3]);
	});
});
