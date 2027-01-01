import {
	type AuthMessage,
	type Channel,
	DEFAULT_PROFILE,
	isValidUlid,
	type ProtocolMessage,
} from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useWallpaper } from "../composables/useWallpaper.js";
import { clearAssetToken, initAssetAccess } from "../utils/hub-url.js";
import { factsFromAttachOk, factsFromRefusal, paneCover } from "../utils/pane-cover.js";
import { resetWindowDisconnectedForTests } from "../utils/window-disconnected.js";
import { windowId } from "../utils/window-id.js";
import { useChannelsStore } from "./channels.js";
import { useConfigStore } from "./config.js";
import { useDisplayLanguageStore } from "./display-language.js";
import { useFilesPanelStore } from "./files-panel.js";
import { HOSTS_CHANGED_READ_DELAY_MS, useHostsStore } from "./hosts.js";
import { useKeybindingsStore } from "./keybindings.js";
import { useLoggingStore } from "./logging.js";
import { useNotificationStore } from "./notifications.js";
import { useRecordingsStore } from "./recordings.js";
import { useSessionStore } from "./session.js";
import { useThemeStore } from "./theme.js";
import { useToastStore } from "./toast.js";
import { useTransfersStore } from "./transfers.js";
import { useWriteLockStore } from "./writelock.js";

type Listener = (msg: ProtocolMessage) => void;

interface MockWsInstance {
	sent: ProtocolMessage[];
	emit: (msg: ProtocolMessage) => void;
	emitDisconnect: () => void;
	emitReconnect: () => void;
	readonly isConnected: boolean;
	/** How many times the transport was dialed: a redial drops the live socket. */
	connectCalls: number;
}

const wsHarness = vi.hoisted(() => ({
	instances: [] as MockWsInstance[],
	/** Hold AUTH_OK back, the way a hub answering over the network does. */
	deferAuth: false,
	/** The hub's REST base, for the tests that answer its requests; the others make none. */
	hubBaseUrl: null as string | null,
	/** The key of the hub's files: how many times it was asked for, and what the hub answers. */
	assetAccess: { asked: 0, changed: false, fails: false },
	/** Ask the hub for that key for real, through `fetch`. */
	realAssetAccess: false,
}));

vi.mock("../utils/hub-url.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../utils/hub-url.js")>();
	return {
		...actual,
		hubWsUrl: () => "ws://lasterm.test",
		hubBaseUrl: () => {
			if (wsHarness.hubBaseUrl === null) throw new Error("no REST request in this test");
			return wsHarness.hubBaseUrl;
		},
		initAssetAccess: async (token: string | null) => {
			if (wsHarness.realAssetAccess) return actual.initAssetAccess(token);
			wsHarness.assetAccess.asked++;
			if (wsHarness.assetAccess.fails) throw new Error("no answer");
			return wsHarness.assetAccess.changed;
		},
	};
});

vi.mock("../services/ws-client.js", () => {
	class MockWsClient {
		private connected = false;
		private readonly listeners = new Map<string, Set<Listener>>();
		private readonly disconnectListeners = new Set<() => void>();
		private readonly reconnectListeners = new Set<() => void>();
		readonly sent: ProtocolMessage[] = [];

		constructor() {
			wsHarness.instances.push(this);
		}

		connectCalls = 0;

		async connect(): Promise<void> {
			this.connectCalls++;
			this.connected = true;
		}

		send(msg: ProtocolMessage): void {
			this.sent.push(msg);
			if (msg.type === "AUTH" && !wsHarness.deferAuth) {
				this.emit({ type: "AUTH_OK", clientId: "client-1" });
			}
		}

		on(type: string, callback: Listener): () => void {
			if (!this.listeners.has(type)) this.listeners.set(type, new Set());
			this.listeners.get(type)?.add(callback);
			return () => {
				this.listeners.get(type)?.delete(callback);
			};
		}

		onReconnect(callback: () => void): () => void {
			this.reconnectListeners.add(callback);
			return () => this.reconnectListeners.delete(callback);
		}

		onDisconnect(callback: () => void): () => void {
			this.disconnectListeners.add(callback);
			return () => this.disconnectListeners.delete(callback);
		}

		close(): void {
			this.connected = false;
		}

		get isConnected(): boolean {
			return this.connected;
		}

		emit(msg: ProtocolMessage): void {
			for (const listener of this.listeners.get(msg.type) ?? []) {
				listener(msg);
			}
			for (const listener of this.listeners.get("*") ?? []) {
				listener(msg);
			}
		}

		emitDisconnect(): void {
			this.connected = false;
			for (const listener of this.disconnectListeners) listener();
		}

		/** The transport reconnected on its own and must be authenticated again. */
		emitReconnect(): void {
			this.connected = true;
			for (const listener of this.reconnectListeners) listener();
		}
	}

	return { WsClient: MockWsClient, createWsClient: () => new MockWsClient() };
});

const localStorageMap = new Map<string, string>();

vi.stubGlobal("localStorage", {
	getItem: (key: string) => localStorageMap.get(key) ?? null,
	setItem: (key: string, value: string) => localStorageMap.set(key, value),
	removeItem: (key: string) => localStorageMap.delete(key),
	clear: () => localStorageMap.clear(),
});

describe("useSessionStore — agent sync messages", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("surfaces AGENT_SYNCED as an info toast", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();

		const toastStore = useToastStore();
		wsHarness.instances[0]?.emit({
			type: "AGENT_SYNCED",
			hostId: "host-1",
			hostname: "prod-box",
			message: "Agent on prod-box updated to the current version",
		});

		expect(toastStore.messages).toHaveLength(1);
		expect(toastStore.messages[0]).toMatchObject({
			level: "info",
			text: "Agent on prod-box updated to the current version",
		});
		expect(toastStore.messages[0]?.text).not.toContain("SHA256 mismatch");
	});

	it("lets no terminal connect again once someone disconnected this device (#96)", async () => {
		onTestFinished(resetWindowDisconnectedForTests);
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];

		ws?.emit({ type: "DISCONNECTED" });
		expect(ws?.isConnected).toBe(false);
		ws?.emitDisconnect();

		await expect(sessionStore.connect()).rejects.toThrow("This device was disconnected");
		expect(ws?.connectCalls).toBe(1);
	});

	it("clears connected when the transport fails", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		expect(sessionStore.connected).toBe(true);

		wsHarness.instances[0]?.emitDisconnect();
		expect(sessionStore.connected).toBe(false);
	});
});

describe("useSessionStore — connect()", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// The hub closes any connection whose first message is not AUTH. A pane that
	// awaited connect() while the handshake was still in flight was told it could
	// go ahead, sent its ATTACH, and lost the connection and its own work with it.
	it("holds every caller until the handshake is answered", async () => {
		wsHarness.deferAuth = true;
		const sessionStore = useSessionStore();

		const first = sessionStore.connect();
		await Promise.resolve();
		const ws = wsHarness.instances[0];
		expect(ws?.sent.map((m) => m.type)).toEqual(["AUTH"]);

		let secondResolved = false;
		const second = sessionStore.connect().then(() => {
			secondResolved = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(secondResolved, "a caller was let through before AUTH_OK").toBe(false);

		ws?.emit({ type: "AUTH_OK", clientId: "client-1" });
		await first;
		await second;

		expect(secondResolved).toBe(true);
		// One handshake for both callers, and no second connection.
		expect(ws?.sent.filter((m) => m.type === "AUTH")).toHaveLength(1);
		expect(wsHarness.instances).toHaveLength(1);
	});

	// Every socket gets a new client id from the hub. A write lock's holder
	// that reconnects is recognised by its window instead, and gets the lock
	// back within the hub's grace (#846).
	it("names this window in every AUTH, the same after a reconnect", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];

		ws?.emitDisconnect();
		wsHarness.deferAuth = true;
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);

		const auths = (ws?.sent ?? []).filter((m): m is AuthMessage => m.type === "AUTH");
		expect(auths.map((auth) => auth.windowId)).toEqual([windowId(), windowId()]);
		expect(isValidUlid(windowId())).toBe(true);
	});

	it("keeps that the hub holds a lock for a writer reconnecting, until someone holds it", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		const channelId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

		ws?.emit({ type: "WRITE_LOCK", channelId, holder: null, reserved: true });
		expect(useWriteLockStore().locks.get(channelId)).toEqual({ holder: null, reserved: true });

		ws?.emit({ type: "WRITE_LOCK", channelId, holder: "client-2" });
		expect(useWriteLockStore().locks.get(channelId)).toEqual({ holder: "client-2" });
	});
});

describe("useSessionStore — whether the hub names its answers to a SPAWN (#777)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = true;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("learns it from each AUTH_OK, a reconnect to an older hub included", async () => {
		const sessionStore = useSessionStore();
		const connected = sessionStore.connect();
		await vi.advanceTimersByTimeAsync(0);
		const ws = wsHarness.instances[0];
		ws?.emit({ type: "AUTH_OK", clientId: "client-1", echoesSpawnRequestId: true });
		await connected;
		expect(sessionStore.hubEchoesSpawnRequestId).toBe(true);

		// The socket comes back to a hub from before request ids.
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		ws?.emit({ type: "AUTH_OK", clientId: "client-2" });
		await vi.advanceTimersByTimeAsync(0);

		expect(sessionStore.hubEchoesSpawnRequestId).toBe(false);
	});
});

describe("useSessionStore — reconnect", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// Dialing a second socket closes the first under everyone, and that drop
	// starts the next reconnect: the app span its wheels, and no pane settled.
	// The transport can also be back before the store has re-authenticated, and
	// a caller landing in that window must wait rather than dial.
	it("joins the handshake of a reconnect instead of dialing again", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];

		// A reconnect whose AUTH_OK has not landed yet
		wsHarness.deferAuth = true;
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);

		let resolved = false;
		const joined = sessionStore.connect().then(() => {
			resolved = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(resolved, "a caller was let through mid-handshake").toBe(false);
		expect(ws?.connectCalls, "the live socket was dialed over").toBe(1);

		ws?.emit({ type: "AUTH_OK", clientId: "client-1" });
		await joined;
		expect(resolved).toBe(true);
		expect(ws?.connectCalls).toBe(1);
		expect(wsHarness.instances).toHaveLength(1);
	});

	it.each([
		["declares the fonts again when the hub gives another key", { changed: true, fails: false }, 1],
		["leaves them when the key is the same", { changed: false, fails: false }, 0],
		["leaves them when the hub gives none", { changed: false, fails: true }, 0],
	])("asks for the key of the hub's files again, and %s (#96)", async (_what, answer, times) => {
		wsHarness.assetAccess = { asked: 0, ...answer };
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const refreshFonts = vi.spyOn(useConfigStore(), "refreshFonts").mockResolvedValue();
		await useSessionStore().connect();
		expect(wsHarness.assetAccess.asked).toBe(0);
		wsHarness.instances[0]?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(wsHarness.assetAccess.asked).toBe(1);
		expect(refreshFonts).toHaveBeenCalledTimes(times);
	});

	it("shows the wallpaper and declares the fonts with the key of the hub that started again (#96)", async () => {
		let key = "first";
		const file = { url: "/public/fonts/Mono.woff2", weight: 400, style: "normal" };
		const system = {
			family: "Code",
			monospace: true,
			files: [{ ...file, url: "/public/system-fonts/code.ttf", localNames: [] }],
		};
		const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const { pathname } = new URL(String(url), "http://lasterm.test");
			if (pathname === "/api/assets/token") return Response.json({ assetToken: key });
			if (pathname === "/api/fonts/system") return Response.json([system]);
			if (pathname === "/api/fonts") return Response.json([{ family: "Mono", files: [file] }]);
			return Response.json({}, { status: 404 });
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		wsHarness.hubBaseUrl = "http://lasterm.test";
		wsHarness.realAssetAccess = true;
		const scope = effectScope();
		const sheets = ["lasterm-fonts", "lasterm-system-fonts"];
		// happy-dom loads no font.
		Object.defineProperty(document, "fonts", {
			configurable: true,
			value: { load: async () => [] },
		});
		onTestFinished(() => {
			scope.stop();
			wsHarness.hubBaseUrl = null;
			wsHarness.realAssetAccess = false;
			clearAssetToken();
			for (const id of sheets) document.getElementById(id)?.remove();
			Reflect.deleteProperty(document, "fonts");
			fetching.mockRestore();
		});
		await initAssetAccess("test-token");
		await useConfigStore().loadFonts();
		const wallpaper = scope.run(() =>
			useWallpaper(ref({ ...DEFAULT_PROFILE, wallpaper: "sea.png" })),
		);
		const shown = () => [
			wallpaper?.wallpaperStyle.value?.backgroundImage,
			...sheets.map(
				(id) => /url\("[^"]*"\)/.exec(document.getElementById(id)?.textContent ?? "")?.[0],
			),
		];
		const withKey = (key: string) => [
			`url("/public/wallpapers/sea.png?asset_token=${key}")`,
			`url("/public/fonts/Mono.woff2?asset_token=${key}")`,
			`url("/public/system-fonts/code.ttf?asset_token=${key}")`,
		];
		await vi.advanceTimersByTimeAsync(0);
		expect(shown()).toEqual(withKey("first"));

		await useSessionStore().connect();
		key = "next";
		wsHarness.instances[0]?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(shown()).toEqual(withKey("next"));
	});

	it("asks again for the key, then for the fonts, until it has both, and no more once the connection is gone (#96)", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		wsHarness.assetAccess = { asked: 0, changed: false, fails: true };
		const refreshFonts = vi
			.spyOn(useConfigStore(), "refreshFonts")
			.mockRejectedValueOnce(new Error("HTTP 502"))
			.mockResolvedValue();
		await useSessionStore().connect();
		const [ws] = wsHarness.instances;
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(wsHarness.assetAccess.asked).toBe(1);
		wsHarness.assetAccess = { asked: 0, changed: true, fails: false };
		await vi.advanceTimersByTimeAsync(5_000);
		expect([wsHarness.assetAccess.asked, refreshFonts.mock.calls.length]).toEqual([1, 1]);
		// The key is known by now, and the fonts still have the former one.
		wsHarness.assetAccess.changed = false;
		await vi.advanceTimersByTimeAsync(5_000);
		expect([wsHarness.assetAccess.asked, refreshFonts.mock.calls.length]).toEqual([2, 2]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect([wsHarness.assetAccess.asked, refreshFonts.mock.calls.length]).toEqual([2, 2]);

		wsHarness.assetAccess.fails = true;
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(wsHarness.assetAccess.asked).toBe(3);
		ws?.emitDisconnect();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(wsHarness.assetAccess.asked).toBe(3);
	});
});

describe("useSessionStore — connect() with the transport already back", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("waits for the handshake the reconnect will run, and dials nothing", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];

		// The drop and its reconnect, as the transport reports them: the socket
		// is live again before the store has authenticated it.
		ws?.emitDisconnect();
		wsHarness.deferAuth = true;
		ws?.emitReconnect();

		let resolved = false;
		const waiting = sessionStore.connect().then(() => {
			resolved = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(resolved, "a caller was let through unauthenticated").toBe(false);
		expect(ws?.connectCalls, "the live socket was dialed over").toBe(1);

		ws?.emit({ type: "AUTH_OK", clientId: "client-1" });
		await waiting;
		expect(resolved).toBe(true);
		expect(ws?.connectCalls).toBe(1);
	});
});

// A terminal opened, or Retry pressed, between a drop and the client's own retry (#1466).
describe("useSessionStore — connect() after a drop, before the retry", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	function connectedStore() {
		const fetchHosts = vi.spyOn(useHostsStore(), "fetchHosts").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadProfile").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadUiConfig").mockResolvedValue();
		const rejoin = vi.spyOn(useTransfersStore(), "rejoin");
		return { sessionStore: useSessionStore(), fetchHosts, rejoin };
	}

	const agentSynced = {
		type: "AGENT_SYNCED",
		hostId: "host-1",
		hostname: "prod-box",
		message: "updated",
	} as const;

	it("does the work of a reconnection once, and handles each message once", async () => {
		const { sessionStore, fetchHosts, rejoin } = connectedStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];

		ws?.emitDisconnect();
		await sessionStore.connect();
		await vi.advanceTimersByTimeAsync(0);
		expect(rejoin).toHaveBeenCalledTimes(1);

		expect(ws?.sent.map((m) => m.type)).toEqual(["AUTH", "AUTH"]);
		// Every pane attaches again on this count, not only the one that asked.
		expect(sessionStore.reconnectCount).toBe(1);
		expect(fetchHosts).toHaveBeenCalledTimes(1);
		ws?.emit(agentSynced);
		expect(useToastStore().messages).toHaveLength(1);

		// And the client's own reconnection, later.
		ws?.emitDisconnect();
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(ws?.sent.map((m) => m.type)).toEqual(["AUTH", "AUTH", "AUTH"]);
		expect(sessionStore.reconnectCount).toBe(2);
		expect(fetchHosts).toHaveBeenCalledTimes(2);
		expect(rejoin).toHaveBeenCalledTimes(2);
	});

	it("counts one reconnection when the connection drops again during its handshake", async () => {
		const { sessionStore, fetchHosts } = connectedStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		ws?.emitDisconnect();
		wsHarness.deferAuth = true;
		let settled = false;
		const asked = sessionStore.connect().finally(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(ws?.sent.map((m) => m.type)).toEqual(["AUTH", "AUTH"]);
		ws?.emitDisconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(sessionStore.connected).toBe(false);
		expect(settled).toBe(false);
		ws?.emitReconnect();
		const refresh = vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue();
		ws?.emit({ type: "AUTH_OK", clientId: "client-3" });
		await asked;
		await vi.advanceTimersByTimeAsync(0);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sessionStore.reconnectCount).toBe(1);
		expect(fetchHosts).toHaveBeenCalledTimes(1);
	});

	it("announces each reconnection before it reads the hosts again, and goes no further after a drop", async () => {
		const { sessionStore, fetchHosts } = connectedStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		let read: () => void = () => undefined;
		let announced = -1;
		fetchHosts.mockImplementationOnce(() => {
			announced = sessionStore.reconnectCount;
			return new Promise<void>((resolve) => (read = resolve));
		});
		ws?.emitDisconnect();
		await sessionStore.connect();
		await vi.advanceTimersByTimeAsync(0);
		expect(sessionStore.refreshingHostsAfterReconnect).toBe(true);
		// The panes wait for no read (#1562).
		expect(announced).toBe(1);

		ws?.emitDisconnect();
		expect(sessionStore.refreshingHostsAfterReconnect).toBe(false);
		const hubChanged = vi.spyOn(useHostsStore(), "hubChanged");
		read();
		await vi.advanceTimersByTimeAsync(0);
		expect(hubChanged).not.toHaveBeenCalled();
		expect(sessionStore.reconnectCount).toBe(1);

		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(sessionStore.reconnectCount).toBe(2);
	});

	it("tells its caller when the hub refuses it", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { sessionStore } = connectedStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		ws?.emitDisconnect();
		wsHarness.deferAuth = true;
		const refused = expect(sessionStore.connect()).rejects.toThrow("AUTH_FAIL: no");
		await vi.advanceTimersByTimeAsync(0);
		ws?.emit({ type: "AUTH_FAIL", message: "no" } as never);
		await refused;
		expect(sessionStore.authFailed).toBe(true);
		expect(sessionStore.reconnectCount).toBe(0);
	});

	it.each([
		["the connection drops", "drop"],
		["the store disconnects", "disconnect"],
	])(
		"takes no further step when %s while it reads the terminals or the profile",
		async (_, how) => {
			const { sessionStore } = connectedStore();
			const channels = useChannelsStore();
			channels.channels = [{ id: "ch-1" } as Channel];
			channels.activeHostId = "host-1";
			const setActivity = vi.spyOn(useNotificationStore(), "setActivity");
			const loadProfile = vi.mocked(useConfigStore().loadProfile);
			const fetchChannels = vi.spyOn(channels, "fetchChannels").mockResolvedValue();
			const ws = () => wsHarness.instances[0];
			for (const held of [fetchChannels, loadProfile]) {
				await sessionStore.connect();
				await vi.advanceTimersByTimeAsync(0);
				ws()?.emitDisconnect();
				let read: (() => void) | undefined;
				held.mockImplementationOnce(() => new Promise<void>((resolve) => (read = resolve)));
				await sessionStore.connect();
				await vi.advanceTimersByTimeAsync(0);
				expect(read).toBeDefined();
				loadProfile.mockClear();
				setActivity.mockClear();
				const announced = sessionStore.reconnectCount;
				if (how === "drop") ws()?.emitDisconnect();
				else sessionStore.disconnect();
				read?.();
				await vi.advanceTimersByTimeAsync(0);
				expect(loadProfile).not.toHaveBeenCalled();
				expect(setActivity).not.toHaveBeenCalled();
				expect(sessionStore.reconnectCount).toBe(announced);
			}
		},
	);

	it("still says it reads the hosts when an earlier read ends meanwhile", async () => {
		const { sessionStore, fetchHosts } = connectedStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		const reads: (() => void)[] = [];
		fetchHosts.mockImplementation(() => new Promise<void>((resolve) => reads.push(resolve)));
		ws?.emitDisconnect();
		await sessionStore.connect();
		await vi.advanceTimersByTimeAsync(0);
		ws?.emitDisconnect();
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		reads[0]?.();
		await vi.advanceTimersByTimeAsync(0);
		expect(sessionStore.refreshingHostsAfterReconnect).toBe(true);
		reads[1]?.();
		await vi.advanceTimersByTimeAsync(0);
		expect(sessionStore.refreshingHostsAfterReconnect).toBe(false);
		expect(sessionStore.reconnectCount).toBe(2);
	});

	it("handles each message once after pairing again, which disconnects first", async () => {
		const { sessionStore } = connectedStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		sessionStore.disconnect();
		expect(sessionStore.connected).toBe(false);
		await sessionStore.connect();
		expect(ws?.sent.map((m) => m.type)).toEqual(["AUTH", "AUTH"]);
		ws?.emit(agentSynced);
		expect(useToastStore().messages).toHaveLength(1);
		// Still told of a drop, and of the reconnection after it.
		ws?.emitDisconnect();
		expect(sessionStore.connected).toBe(false);
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		expect(ws?.sent.map((m) => m.type)).toEqual(["AUTH", "AUTH", "AUTH"]);
		expect(sessionStore.reconnectCount).toBe(1);
	});
});

// ─── Configuration written elsewhere (#479) ─────────────────────────────────

describe("useSessionStore — CONFIG_CHANGED", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("re-reads the UI sections when another client changed them", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const configStore = useConfigStore();
		const loadUiConfig = vi.spyOn(configStore, "loadUiConfig").mockResolvedValue();

		wsHarness.instances[0]?.emit({ type: "CONFIG_CHANGED", scope: "ui" });

		expect(loadUiConfig).toHaveBeenCalledOnce();
	});

	it("reads detailed logging again on a change made elsewhere and once a lost connection is back, while a page shows it", async () => {
		wsHarness.hubBaseUrl = "https://hub.lasterm.test";
		let on = false;
		const reads: string[] = [];
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const { pathname } = new URL(String(input));
			if (pathname !== "/api/logging") return Response.json([]);
			reads.push(pathname);
			const local = {
				id: "local",
				on,
				state: null,
				date: null,
				agent_connected: true,
				logs_dir: null,
			};
			return Response.json({ by_hand: null, machines: [local] });
		});
		try {
			await useSessionStore().connect();
			const ws = wsHarness.instances[0];
			const logging = useLoggingStore();
			ws?.emit({ type: "CONFIG_CHANGED", scope: "logging" });
			await vi.advanceTimersByTimeAsync(0);
			expect(reads, "read with no page to show it").toHaveLength(0);

			logging.show();
			await vi.advanceTimersByTimeAsync(0);
			expect(logging.state?.machines[0]?.on).toBe(false);
			on = true;
			ws?.emit({ type: "CONFIG_CHANGED", scope: "logging" });
			await vi.advanceTimersByTimeAsync(0);
			expect(logging.state?.machines[0]?.on).toBe(true);

			// Changed while nothing could say so: the hub tells a window once it is authenticated.
			ws?.emitDisconnect();
			wsHarness.deferAuth = true;
			ws?.emitReconnect();
			await vi.advanceTimersByTimeAsync(0);
			on = false;
			ws?.emit({ type: "AUTH_OK", clientId: "client-2" });
			await vi.advanceTimersByTimeAsync(0);
			expect(logging.state?.machines[0]?.on).toBe(false);
		} finally {
			fetch.mockRestore();
			wsHarness.hubBaseUrl = null;
		}
	});

	it("waits for a read begun after a lost shortcut receipt before making edits available", async () => {
		wsHarness.hubBaseUrl = "https://hub.lasterm.test";
		const deferred = () => {
			let resolve: (value: Response) => void = () => {};
			const promise = new Promise<Response>((release) => {
				resolve = release;
			});
			return { promise, resolve };
		};
		const beforeReceipt = deferred();
		const afterReceipt = deferred();
		const snapshot = (chord: string) =>
			Response.json({
				onChannelDead: "readonly",
				keybindings: { overrides: { "palette.open": chord }, diagnostic: null },
			});
		let reads = 0;
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname === "/api/config/keybindings" && init?.method === "PUT") {
				throw new Error("Shortcut receipt lost");
			}
			if (!url.searchParams.has("keybindings")) return Response.json([]);
			reads++;
			if (reads === 1) return snapshot("ctrl+shift+y");
			return reads === 2 ? beforeReceipt.promise : afterReceipt.promise;
		});
		const session = useSessionStore();
		const bindings = useKeybindingsStore();
		try {
			await session.connect();
			await vi.advanceTimersByTimeAsync(0);
			expect(bindings.status).toBe("ready");
			wsHarness.instances[0]?.emit({
				type: "CONFIG_CHANGED",
				scope: "ui",
				uiSection: "keybindings",
			});
			expect(reads).toBe(2);
			expect(await bindings.save("palette.open", "ctrl+shift+j")).toEqual({ kind: "unknown" });
			beforeReceipt.resolve(snapshot("ctrl+shift+y"));
			await vi.advanceTimersByTimeAsync(0);
			expect(reads).toBe(3);
			expect(bindings.status).toBe("unavailable");
			afterReceipt.resolve(snapshot("ctrl+shift+k"));
			await vi.advanceTimersByTimeAsync(0);
			expect(bindings.status).toBe("ready");
			expect(bindings.snapshot?.overrides).toEqual({ "palette.open": "ctrl+shift+k" });
			expect(bindings.operations["palette.open"]).toEqual({ kind: "unknown" });
			expect(fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
		} finally {
			session.disconnect();
			fetch.mockRestore();
			wsHarness.hubBaseUrl = null;
		}
	});

	it("tells the panes of a host that its profile changed", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const configStore = useConfigStore();
		const events: unknown[] = [];
		configStore.onProfileChange((event) => events.push(event));

		wsHarness.instances[0]?.emit({ type: "CONFIG_CHANGED", scope: "host", hostId: "host-pi" });

		expect(events).toEqual([{ scope: "host", hostId: "host-pi" }]);
	});
});

// ─── A terminal's live directory (#834), for the files panel (#836) ────────

describe("useSessionStore — live directories", () => {
	const CH = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// The messages a hub that relays them sends; one that does not sends none of them, and
	// ATTACH_OK and STATE_SYNC without their fields, which leave nothing behind.
	it("hands CWD_CHANGE, ATTACH_OK and STATE_SYNC to the files panel, and forgets an ended terminal's", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		const panel = useFilesPanelStore();

		ws?.emit({ type: "ATTACH_OK", channelId: CH } as unknown as ProtocolMessage);
		expect(panel.liveCwdFor(CH)).toBeUndefined();
		ws?.emit({
			type: "ATTACH_OK",
			channelId: CH,
			cwd: "/home/pi",
			cwdSource: "process",
		} as unknown as ProtocolMessage);
		expect(panel.liveCwdFor(CH)).toEqual({ cwd: "/home/pi", source: "process" });
		ws?.emit({
			type: "CWD_CHANGE",
			channelId: CH,
			cwd: "/home/pi/src",
			source: "shell",
			atPrompt: true,
		} as unknown as ProtocolMessage);
		expect(panel.liveCwdFor(CH)).toEqual({ cwd: "/home/pi/src", source: "shell", atPrompt: true });
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [],
			channels: [
				{ channelId: CH, sessionId: "s", status: "live", cwd: "/srv", cwdSource: "process" },
			],
		} as unknown as ProtocolMessage);
		expect(panel.liveCwdFor(CH)?.cwd).toBe("/srv");
		ws?.emit({
			type: "CHANNEL_STATE",
			channelId: CH,
			status: "dead",
		} as unknown as ProtocolMessage);
		expect(panel.liveCwdFor(CH)).toBeUndefined();
	});
});

// ─── The writer's files panel, shared (#838) ─────────────────────────────────

describe("useSessionStore — the writer's files panel", () => {
	const CH = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("hands FILES_PANEL, ATTACH_OK's and STATE_SYNC's to the panel, and says the window's own back", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const ws = wsHarness.instances[0];
		const panel = useFilesPanelStore();
		const say = (msg: unknown) => ws?.emit(msg as ProtocolMessage);

		say({
			type: "STATE_SYNC",
			sessions: [],
			channels: [{ channelId: CH, sessionId: "s", status: "live", filesPanel: { open: true } }],
		});
		expect(panel.writerOpenOn(CH)).toBe(true);
		say({ type: "FILES_PANEL", channelId: CH, open: false });
		expect(panel.writerOpenOn(CH)).toBe(false);
		say({ type: "ATTACH_OK", channelId: CH, filesPanel: { open: true } });
		expect(panel.writerOpenOn(CH)).toBe(true);
		// A hub older than it says nothing of it: what was said stands.
		say({ type: "ATTACH_OK", channelId: CH });
		expect(panel.writerOpenOn(CH)).toBe(true);
		say({ type: "FILES_PANEL", channelId: CH, open: false });

		// This window takes the lock and opens its panel there: the hub hears it on this socket.
		panel.setChannelsInTabs(new Set([CH]));
		panel.setFocused(CH);
		say({ type: "WRITE_LOCK", channelId: CH, holder: "client-1" });
		panel.openFor(null);
		await nextTick();
		expect(ws?.sent.filter((msg) => msg.type === "FILES_PANEL")).toEqual([
			{ type: "FILES_PANEL", channelId: CH, open: true },
		]);
	});
});

describe("useSessionStore — CONFIG_CHANGED for the appearance", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("re-reads and shows the appearance another client changed", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const reload = vi.spyOn(useThemeStore(), "reloadAppearance").mockResolvedValue();

		wsHarness.instances[0]?.emit({ type: "CONFIG_CHANGED", scope: "appearance" });

		expect(reload).toHaveBeenCalledOnce();
	});
});

// ─── Hosts and groups written elsewhere (#783) ───────────────────────────────

describe("useSessionStore — HOSTS_CHANGED", () => {
	let hostRows: Record<string, unknown>[];
	let reads: string[];

	const row = (id: string, label: string, type = "ssh") => ({
		id,
		label,
		type,
		host_group_id: id === "local" ? null : "g1",
		sort_order: 0,
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
	});

	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		wsHarness.hubBaseUrl = "https://hub.lasterm.test";
		setActivePinia(createPinia());
		hostRows = [row("local", "local", "local"), row("pi", "pi")];
		reads = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const path = new URL(String(input)).pathname;
			reads.push(path);
			const groups = [{ id: "g1", name: "lab", sort_order: 0, created_at: "", updated_at: "" }];
			const body =
				path === "/api/host-groups"
					? groups
					: path === "/api/hosts"
						? hostRows
						: path === "/api/config/ui"
							? { onChannelDead: "readonly" }
							: undefined;
			return new Response(body === undefined ? null : JSON.stringify(body), {
				status: body === undefined ? 404 : 200,
				headers: { "Content-Type": "application/json" },
			});
		});
	});

	afterEach(() => {
		wsHarness.hubBaseUrl = null;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	/** Connected, with the hosts and their groups loaded as at startup. */
	async function connected() {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const hostsStore = useHostsStore();
		await hostsStore.fetchHosts();
		reads.length = 0;
		return { ws: wsHarness.instances[0], hostsStore };
	}

	it("reads the hosts again once another client changed them", async () => {
		const { ws, hostsStore } = await connected();
		hostRows = [...hostRows, row("nas", "nas")];

		ws?.emit({ type: "HOSTS_CHANGED", scope: "hosts" });
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);

		expect(reads).toEqual(["/api/hosts"]);
		expect(hostsStore.hosts.map((h) => h.label)).toEqual(["local", "pi", "nas"]);
	});

	it("reads them once for a burst of news", async () => {
		const { ws } = await connected();

		for (let i = 0; i < 10; i++) {
			ws?.emit({ type: "HOSTS_CHANGED", scope: i % 2 === 0 ? "hosts" : "groups" });
			await vi.advanceTimersByTimeAsync(10);
		}
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS * 2);

		expect(reads).toEqual(["/api/host-groups", "/api/hosts"]);
	});

	it("reads the groups again after a reconnect, news sent meanwhile having reached nobody", async () => {
		const { ws } = await connected();

		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);

		expect(reads).toContain("/api/hosts");
		expect(reads).toContain("/api/host-groups");
	});
});

// ─── Reconnect, in a pane of a host not in view (#556) ──────────────────────
//
// Tabs are global, the channel list is the host in view's. A pane fronting a
// terminal on another host was answered from memory after a hub restart and
// said "Not connected". Its Reconnect brought the host back with the terminal
// gone, and the hub said so; the pane never heard it, and kept the banner
// until the page was reloaded.

describe("useSessionStore — a pane over another host's terminal, after Reconnect (#556)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const PI_CHANNEL = "ch-on-the-pi";
	const LOCAL_CHANNEL: Channel = {
		id: "ch-local",
		sessionId: "s-local",
		shell: "pwsh",
		cols: 80,
		rows: 24,
		status: "live",
		createdAt: "2026-09-25T00:00:00Z",
		updatedAt: "2026-09-25T00:00:00Z",
	};

	/**
	 * The page as it loads after a hub restart: the rail shows the local host,
	 * and a tab shows a terminal on the Pi that the hub restored from meta.db.
	 */
	async function pageLoaded() {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const channels = useChannelsStore();
		channels.activeHostId = "host-local";
		channels.channels = [LOCAL_CHANNEL];
		const ws = wsHarness.instances[0];
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [
				{ sessionId: "s-local", hostId: "host-local", status: "active" },
				{ sessionId: "s-pi", hostId: "host-pi", status: "disconnected" },
			],
			channels: [
				{ channelId: LOCAL_CHANNEL.id, sessionId: "s-local", status: "live" },
				{ channelId: PI_CHANNEL, sessionId: "s-pi", status: "orphan" },
			],
		});
		return { ws, channels };
	}

	/** The Pi pane, whose attach was answered from what the hub remembers. */
	function piPane(channels: ReturnType<typeof useChannelsStore>) {
		return paneCover({
			status: channels.statusOf(PI_CHANNEL),
			ended: false,
			gone: false,
			detached: true,
		});
	}

	it("replaces Not connected with the exit overlay once the hub says the terminal ended", async () => {
		const { ws, channels } = await pageLoaded();
		expect(piPane(channels)).toBe("not-connected");

		// Reconnect: the hub reaches the Pi, whose new daemon holds nothing.
		ws?.emit({ type: "SESSION_STATE", sessionId: "s-pi", hostId: "host-pi", status: "active" });
		ws?.emit({ type: "CHANNEL_STATE", channelId: PI_CHANNEL, sessionId: "s-pi", status: "dead" });

		expect(piPane(channels)).toBe("exited");
		// The sidebar still lists the host in view, and only it.
		expect(channels.channels.map((c) => c.id)).toEqual([LOCAL_CHANNEL.id]);
	});

	// The pane attaches again when the hub says its terminal is live, and that
	// is said of a terminal that already was: each report has to be news.
	it("hands the pane every report that its terminal is live, the same one twice included", async () => {
		const { ws, channels } = await pageLoaded();
		const live = {
			type: "CHANNEL_STATE",
			channelId: PI_CHANNEL,
			sessionId: "s-pi",
			status: "live",
		} as const;

		ws?.emit(live);
		const first = channels.reportOf(PI_CHANNEL);
		ws?.emit(live);
		const second = channels.reportOf(PI_CHANNEL);

		expect(first?.status).toBe("live");
		expect(second?.status).toBe("live");
		expect(second).not.toBe(first);
		// Live is no ending: the banner stays until the attach answers.
		expect(piPane(channels)).toBe("not-connected");
	});

	// A pane keeps the end it saw by its id, which only the report carries (#932).
	it("hands the pane the id of each end the hub reports", async () => {
		const { ws, channels } = await pageLoaded();

		ws?.emit({
			type: "CHANNEL_STATE",
			channelId: PI_CHANNEL,
			sessionId: "s-pi",
			status: "dead",
			exitCode: 3,
			endId: "E1",
		});

		expect(channels.reportOf(PI_CHANNEL)).toEqual({ status: "dead", exitCode: 3, endId: "E1" });
	});

	// The pane must not bring back a terminal that was stopped from elsewhere,
	// and only the report says it was (#580).
	it("hands the pane why the hub ended a terminal, when the hub ended it", async () => {
		const { ws, channels } = await pageLoaded();

		ws?.emit({
			type: "CHANNEL_STATE",
			channelId: PI_CHANNEL,
			sessionId: "s-pi",
			status: "dead",
			endReason: "killed",
		});
		expect(channels.reportOf(PI_CHANNEL)).toEqual({ status: "dead", endReason: "killed" });

		ws?.emit({
			type: "CHANNEL_STATE",
			channelId: PI_CHANNEL,
			sessionId: "s-pi",
			status: "dead",
			endReason: "stopped",
		});
		expect(channels.reportOf(PI_CHANNEL)).toEqual({ status: "dead", endReason: "stopped" });

		ws?.emit({
			type: "CHANNEL_STATE",
			channelId: PI_CHANNEL,
			sessionId: "s-pi",
			status: "dead",
			exitCode: 0,
		});
		expect(channels.reportOf(PI_CHANNEL)).toEqual({ status: "dead", exitCode: 0 });
	});

	// A STATE_SYNC follows every new socket, and the pane attaches again. What
	// both say is what holds now, not what this window heard before (#559).
	it("takes what the STATE_SYNC of a new socket says over a report from before it", async () => {
		const { ws, channels } = await pageLoaded();
		// The Pi terminal ends while this window watches, and the pane is told.
		ws?.emit({ type: "CHANNEL_STATE", channelId: PI_CHANNEL, sessionId: "s-pi", status: "dead" });
		const ended = factsFromRefusal("CHANNEL_DEAD");
		if (ended === null) throw new Error("expected an answer");
		expect(paneCover({ status: channels.statusOf(PI_CHANNEL), ...ended })).toBe("exited");

		// The socket drops. Meanwhile the terminal is restarted from another
		// window, and this one misses the news. The socket comes back.
		const sync: ProtocolMessage = {
			type: "STATE_SYNC",
			sessions: [
				{ sessionId: "s-local", hostId: "host-local", status: "active" },
				{ sessionId: "s-pi-2", hostId: "host-pi", status: "active" },
			],
			channels: [
				{ channelId: LOCAL_CHANNEL.id, sessionId: "s-local", status: "live" },
				{ channelId: PI_CHANNEL, sessionId: "s-pi-2", status: "live" },
			],
		};
		ws?.emit(sync);

		// The pane attaches again, and reaches the terminal: nothing covers it.
		expect(channels.statusOf(PI_CHANNEL)).toBe("live");
		expect(
			paneCover({ status: channels.statusOf(PI_CHANNEL), ...factsFromAttachOk(false) }),
		).toBeNull();
		// Said again, the same status is no news for the pane to act on.
		const report = channels.reportOf(PI_CHANNEL);
		ws?.emit(sync);
		expect(channels.reportOf(PI_CHANNEL)).toBe(report);
		// And the sidebar still lists the host in view, and only it.
		expect(channels.channels.map((c) => c.id)).toEqual([LOCAL_CHANNEL.id]);
	});

	// Killed from another window while this one's socket was down: no report
	// reached it. The pane that finds the terminal ended must still know it was
	// meant, or "When a terminal ends" would bring it back (#592).
	it("hands a pane that finds its terminal ended why, from the STATE_SYNC of the new socket", async () => {
		const { ws, channels } = await pageLoaded();
		expect(channels.endReasonOf(PI_CHANNEL)).toBeUndefined();

		ws?.emit({
			type: "STATE_SYNC",
			sessions: [{ sessionId: "s-local", hostId: "host-local", status: "active" }],
			channels: [
				{ channelId: LOCAL_CHANNEL.id, sessionId: "s-local", status: "live" },
				{ channelId: PI_CHANNEL, sessionId: "s-pi", status: "dead", endReason: "killed" },
			],
		});

		expect(channels.statusOf(PI_CHANNEL)).toBe("dead");
		expect(channels.endReasonOf(PI_CHANNEL)).toBe("killed");
		// The sidebar still lists the host in view, and only it.
		expect(channels.channels.map((c) => c.id)).toEqual([LOCAL_CHANNEL.id]);
	});
});

// ─── A host coming back, as a waiting pane hears it (#605) ──────────────────
//
// A pane whose restart found its host away restarts it when the hub says the
// host is connected again. That is SESSION_STATE, for a local host as for a
// remote one: the rail's dot for a local host goes by this window's socket,
// and says nothing of a local agent being restarted.

describe("useSessionStore — a host coming back (#605)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("hears a local host and a remote one come back", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const hosts = useHostsStore();
		hosts.hosts = [
			{ id: "host-local", label: "This machine", type: "local" } as never,
			{ id: "host-pi", label: "raspberrypi", type: "ssh" } as never,
		];
		const ws = wsHarness.instances[0];
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [
				{ sessionId: "s-local", hostId: "host-local", status: "disconnected" },
				{ sessionId: "s-pi", hostId: "host-pi", status: "disconnected" },
			],
			channels: [],
		});
		expect(hosts.isHostConnected("host-local")).toBe(false);
		expect(hosts.isHostConnected("host-pi")).toBe(false);
		// What the rail shows of a local host is this window's socket.
		expect(hosts.getHostStatus("host-local")).toBe("live");

		ws?.emit({
			type: "SESSION_STATE",
			sessionId: "s-local",
			hostId: "host-local",
			status: "active",
		});
		expect(hosts.isHostConnected("host-local")).toBe(true);
		expect(hosts.isHostConnected("host-pi")).toBe(false);

		ws?.emit({ type: "SESSION_STATE", sessionId: "s-pi", hostId: "host-pi", status: "active" });
		expect(hosts.isHostConnected("host-pi")).toBe(true);
		// Nobody attached is still connected.
		ws?.emit({ type: "SESSION_STATE", sessionId: "s-pi", hostId: "host-pi", status: "detached" });
		expect(hosts.isHostConnected("host-pi")).toBe(true);
	});

	// The pane over the terminal says it waits for its host: no toast besides.
	it("leaves a host away to the pane of the terminal it was brought back for", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const toastStore = useToastStore();
		const ws = wsHarness.instances[0];

		ws?.emit({
			type: "ERROR",
			code: "HOST_UNREACHABLE",
			message: "raspberrypi cannot be reached right now.",
			hostId: "host-pi",
			hostStatus: "disconnected",
			channelId: "ch-on-the-pi",
		});
		expect(toastStore.messages).toHaveLength(0);

		// A new terminal has no pane that waits: it is said.
		ws?.emit({
			type: "ERROR",
			code: "HOST_UNREACHABLE",
			message: "raspberrypi cannot be reached right now.",
			hostId: "host-pi",
			hostStatus: "disconnected",
		});
		expect(toastStore.messages).toHaveLength(1);
	});

	// The person cancelled the passphrase asked for: nothing failed (#812). A
	// connection that did fail is still said.
	it("says nothing of a cancelled prompt, and still says a failed connection", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const toastStore = useToastStore();
		const ws = wsHarness.instances[0];

		ws?.emit({
			type: "ERROR",
			code: "AUTH_CANCELLED",
			message: "Authentication cancelled by user",
		});
		expect(toastStore.messages).toHaveLength(0);

		ws?.emit({
			type: "ERROR",
			code: "SSH_CONNECT_FAILED",
			message: "connect ECONNREFUSED 192.0.2.7:22",
		});
		expect(toastStore.messages).toHaveLength(1);
		expect(toastStore.messages[0]).toMatchObject({
			level: "error",
			text: "connect ECONNREFUSED 192.0.2.7:22",
		});

		await useDisplayLanguageStore().choose("fr");
		ws?.emit({
			type: "ERROR",
			code: "SSH_CONNECT_FAILED",
			message: "connect ECONNREFUSED 192.0.2.7:22",
		});
		ws?.emit({
			type: "ERROR",
			code: "AUTH_CANCELLED",
			message: "Authentication cancelled by user",
		});
		await useDisplayLanguageStore().choose("en-US");
		expect(toastStore.messages).toHaveLength(2);
		expect(toastStore.messages[1]).toMatchObject({
			level: "error",
			text: "La connexion SSH a échoué. Détails : connect ECONNREFUSED 192.0.2.7:22",
		});
	});
});

describe("what keeping the agent left on a host says (#701)", () => {
	it.each([
		["NO_AGENT_RUNNING", "No Lasterm agent is running on this host."],
		[
			"DAEMON_UNREACHABLE",
			"Lasterm could not reach an agent on this host, and cannot tell whether one is running.",
		],
		["AGENT_REFUSED_HUB", "The agent on this host refused this hub."],
	])("shows %s with its message", async (code, message) => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const toastStore = useToastStore();
		wsHarness.instances[0]?.emit({ type: "ERROR", code, message, hostId: "pi" });
		expect(toastStore.messages).toContainEqual(
			expect.objectContaining({ level: "error", text: message }),
		);
	});
});

// ─── A host its user disconnected (#648) ─────────────────────────────────────
//
// The hub says it in each SESSION_STATE of that host, and lists every such
// host in the STATE_SYNC of a new socket: one whose connection ran its
// terminals has no session left to carry it.

describe("useSessionStore — a host its user disconnected (#648)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("shows it disconnected, apart from offline and lost, until the hub says otherwise", async () => {
		const sessionStore = useSessionStore();
		await sessionStore.connect();
		const hosts = useHostsStore();
		hosts.hosts = [
			{ id: "host-pi", label: "raspberrypi", type: "ssh" } as never,
			{ id: "host-box", label: "box", type: "ssh" } as never,
		];
		const ws = wsHarness.instances[0];

		ws?.emit({
			type: "STATE_SYNC",
			sessions: [{ sessionId: "s-pi", hostId: "host-pi", status: "disconnected" }],
			channels: [],
			userDisconnectedHosts: ["host-pi", "host-box"],
		});
		expect(hosts.getHostStatus("host-pi")).toBe("disconnected");
		expect(hosts.getHostStatus("host-box")).toBe("disconnected");

		// Someone connected it: the SESSION_STATE that says so carries no flag.
		ws?.emit({ type: "SESSION_STATE", sessionId: "s-pi", hostId: "host-pi", status: "starting" });
		expect(hosts.getHostStatus("host-pi")).toBe("reconnecting");
		ws?.emit({ type: "SESSION_STATE", sessionId: "s-pi", hostId: "host-pi", status: "active" });
		expect(hosts.getHostStatus("host-pi")).toBe("live");

		// Disconnected again, its terminals ending with it.
		ws?.emit({
			type: "SESSION_STATE",
			sessionId: "s-pi",
			hostId: "host-pi",
			status: "closed",
			disconnectedByUser: true,
		});
		expect(hosts.getHostStatus("host-pi")).toBe("disconnected");
		expect(hosts.isDisconnectedByUser("host-pi")).toBe(true);

		// A new socket's STATE_SYNC says it all again: here, none.
		ws?.emit({ type: "STATE_SYNC", sessions: [], channels: [] });
		expect(hosts.getHostStatus("host-pi")).toBe("offline");
		expect(hosts.getHostStatus("host-box")).toBe("offline");
	});
});

describe("daemon connection facts", () => {
	it("sets, clears, and replaces facts from the message handlers", async () => {
		await useSessionStore().connect();
		const hosts = useHostsStore();
		const ws = wsHarness.instances[0];
		const state = {
			type: "SESSION_STATE",
			sessionId: "s",
			hostId: "pi",
			status: "active",
		} as const;
		ws?.emit({ ...state, connectedThroughRemoteDaemon: true });
		expect(hosts.isConnectedThroughRemoteDaemon("pi")).toBe(true);
		ws?.emit(state);
		expect(hosts.isConnectedThroughRemoteDaemon("pi")).toBe(false);
		ws?.emit({ ...state, connectedThroughRemoteDaemon: true });
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [
				{ sessionId: "s2", hostId: "box", status: "active", connectedThroughRemoteDaemon: true },
			],
			channels: [],
		});
		expect(hosts.isConnectedThroughRemoteDaemon("pi")).toBe(false);
		expect(hosts.isConnectedThroughRemoteDaemon("box")).toBe(true);
		ws?.emit({ type: "STATE_SYNC", sessions: [], channels: [] });
		expect(hosts.isConnectedThroughRemoteDaemon("box")).toBe(false);
	});
});

describe("a server that offers no SFTP (#722)", () => {
	it("is remembered from SESSION_STATE and STATE_SYNC, and forgotten when they stop saying it", async () => {
		await useSessionStore().connect();
		const hosts = useHostsStore();
		const ws = wsHarness.instances[0];
		const state = {
			type: "SESSION_STATE",
			sessionId: "s",
			hostId: "router",
			status: "active",
		} as const;
		ws?.emit({ ...state, sftpUnavailable: true });
		expect(hosts.isSftpUnavailable("router")).toBe(true);
		ws?.emit(state);
		expect(hosts.isSftpUnavailable("router")).toBe(false);
		ws?.emit({ ...state, sftpUnavailable: true });
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [{ sessionId: "s2", hostId: "nas", status: "active", sftpUnavailable: true }],
			channels: [],
		});
		expect(hosts.isSftpUnavailable("router")).toBe(false);
		expect(hosts.isSftpUnavailable("nas")).toBe(true);
	});
});

describe("a server that refuses socket forwarding (#765)", () => {
	it("is remembered from SESSION_STATE and STATE_SYNC, and forgotten when they stop saying it", async () => {
		await useSessionStore().connect();
		const hosts = useHostsStore();
		const ws = wsHarness.instances[0];
		const state = {
			type: "SESSION_STATE",
			sessionId: "s",
			hostId: "pi",
			status: "active",
		} as const;
		ws?.emit({ ...state, socketForwardingRefused: true });
		expect(hosts.isSocketForwardingRefused("pi")).toBe(true);
		ws?.emit(state);
		expect(hosts.isSocketForwardingRefused("pi")).toBe(false);
		ws?.emit({ ...state, socketForwardingRefused: true });
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [
				{ sessionId: "s2", hostId: "nas", status: "active", socketForwardingRefused: true },
			],
			channels: [],
		});
		expect(hosts.isSocketForwardingRefused("pi")).toBe(false);
		expect(hosts.isSocketForwardingRefused("nas")).toBe(true);
	});
});

describe("a Windows host that keeps no daemon (#755)", () => {
	beforeEach(() => {
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	// AC-W2 / cleared-by-daemon: the store forgets the reason once the hub
	// stops saying it. Mutation: a store that keeps it.
	it("remembers why from SESSION_STATE and STATE_SYNC, and forgets it when they stop saying it", async () => {
		await useSessionStore().connect();
		const hosts = useHostsStore();
		const ws = wsHarness.instances[0];
		const state = {
			type: "SESSION_STATE",
			sessionId: "s",
			hostId: "pc",
			status: "active",
		} as const;
		ws?.emit({ ...state, remoteDaemonUnavailable: "its job forbids it" });
		expect(hosts.remoteDaemonUnavailable("pc")).toBe("its job forbids it");
		ws?.emit(state);
		expect(hosts.remoteDaemonUnavailable("pc")).toBeNull();
		ws?.emit({ ...state, remoteDaemonUnavailable: "its job forbids it" });
		ws?.emit({
			type: "STATE_SYNC",
			sessions: [
				{
					sessionId: "s2",
					hostId: "box",
					status: "active",
					remoteDaemonUnavailable: "no breakaway",
				},
			],
			channels: [],
		});
		expect(hosts.remoteDaemonUnavailable("pc")).toBeNull();
		expect(hosts.remoteDaemonUnavailable("box")).toBe("no breakaway");
	});
});

// AC-UI-STATE-ORDER / other-host-resync, missed-end (#80): every authentication reads the list again.
describe("useSessionStore — recordings", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// Mutation caught: no refresh at AUTH_OK (a start or end missed while away stays wrong).
	// Mutation caught: list reads still tried after the session is let go.
	it("stops the recordings' list reads when it disconnects", async () => {
		const stop = vi.spyOn(useRecordingsStore(), "stopRetrying");
		const sessionStore = useSessionStore();
		const connected = sessionStore.connect();
		await vi.advanceTimersByTimeAsync(0);
		wsHarness.instances[0]?.emit({ type: "AUTH_OK", clientId: "client-1" });
		await connected;
		sessionStore.disconnect();
		expect(stop).toHaveBeenCalled();
	});

	it("reads the recordings again at each AUTH_OK, and routes RECORDING_STATE", async () => {
		const recordings = useRecordingsStore();
		const refresh = vi.spyOn(recordings, "refresh").mockResolvedValue();
		const sessionStore = useSessionStore();
		const connected = sessionStore.connect();
		await vi.advanceTimersByTimeAsync(0);
		const ws = wsHarness.instances[0];
		ws?.emit({ type: "AUTH_OK", clientId: "client-1" });
		await connected;
		const afterFirst = refresh.mock.calls.length;
		expect(afterFirst).toBeGreaterThan(0);
		ws?.emitReconnect();
		await vi.advanceTimersByTimeAsync(0);
		ws?.emit({ type: "AUTH_OK", clientId: "client-2" });
		await vi.advanceTimersByTimeAsync(0);
		expect(refresh.mock.calls.length).toBeGreaterThan(afterFirst);
		ws?.emit({
			type: "RECORDING_STATE",
			channelId: "ch-9",
			recordingId: "01REC",
			title: "t",
			hostLabel: "h",
			startedAt: "2026-11-22T10:00:00.000Z",
		} as never);
		expect(recordings.open.get("ch-9")?.recordingId).toBe("01REC");
	});
});

describe("useSessionStore — desktop notifications", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("titles a bell and a terminal's notification in the display language", async () => {
		localStorageMap.clear();
		localStorageMap.set("lasterm_token", "test-token");
		wsHarness.instances.length = 0;
		wsHarness.deferAuth = false;
		setActivePinia(createPinia());
		vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		const titles: string[] = [];
		vi.stubGlobal(
			"Notification",
			class {
				static permission = "granted";
				constructor(title: string) {
					titles.push(title);
				}
			},
		);
		const sessionStore = useSessionStore();
		const connected = sessionStore.connect();
		wsHarness.instances[0]?.emit({ type: "AUTH_OK", clientId: "client-1" });
		await connected;
		const ring = () => {
			wsHarness.instances[0]?.emit({ type: "BELL", channelId: "ch-1" });
			wsHarness.instances[0]?.emit({ type: "NOTIFICATION", channelId: "ch-1", message: "done" });
		};
		ring();
		await useDisplayLanguageStore().choose("fr");
		ring();
		sessionStore.disconnect();
		expect(titles).toEqual([
			"Bell in Terminal",
			"Terminal Notification",
			"Signal sonore dans Terminal",
			"Notification du terminal",
		]);
	});
});
