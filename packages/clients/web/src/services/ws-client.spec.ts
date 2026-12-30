// The browser's client, alone and under the session store. `desktop-ws-client.spec.ts` drives the desktop's over Tauri's IPC, and
// `stores/session.spec.ts` replaces the client altogether: neither runs this one.
import { decodeMessage, encodeMessage, isValidUlid } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConfigStore } from "../stores/config.js";
import { useHostsStore } from "../stores/hosts.js";
import { useRecordingsStore } from "../stores/recordings.js";
import { useSessionStore } from "../stores/session.js";
import { useToastStore } from "../stores/toast.js";
import { resetWindowDisconnectedForTests } from "../utils/window-disconnected.js";
import { windowId } from "../utils/window-id.js";
import { createWsClient } from "./ws-client.js";

const HUB = "wss://hub.lasterm.test/ws";

/** A socket whose network the test plays, with the events in a browser's order. */
class FakeSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static dialed: FakeSocket[] = [];

	readyState: number = FakeSocket.CONNECTING;
	binaryType = "blob";
	readonly sent: string[] = [];
	/** The window its AUTH named. */
	windowId: string | undefined;
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;

	constructor(readonly url: string) {
		FakeSocket.dialed.push(this);
	}

	send(data: Uint8Array): void {
		const message = decodeMessage(data);
		this.sent.push(message.type);
		if (message.type === "AUTH" && "windowId" in message) this.windowId = message.windowId;
	}

	/** Starts the close, as in a browser: its event comes later (`closed`). */
	close(): void {
		if (this.readyState !== FakeSocket.CLOSED) this.readyState = FakeSocket.CLOSING;
	}

	open(): void {
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}

	/** The connection ended: dropped by the network, or its close went through. */
	closed(code = 1006, reason = ""): void {
		this.readyState = FakeSocket.CLOSED;
		this.onclose?.({ code, reason });
	}

	/** Nobody answered: an error, then the close, promises settling in between. */
	async refuse(): Promise<void> {
		this.readyState = FakeSocket.CLOSED;
		this.onerror?.();
		await vi.advanceTimersByTimeAsync(0);
		this.onclose?.({ code: 1006, reason: "" });
		await vi.advanceTimersByTimeAsync(0);
	}

	receive(clientId: string): void {
		this.onmessage?.({ data: encodeMessage({ type: "AUTH_OK", clientId }).slice().buffer });
	}
}

const openSockets = () => FakeSocket.dialed.filter((s) => s.readyState === FakeSocket.OPEN);

function socket(index: number): FakeSocket {
	const found = FakeSocket.dialed[index];
	if (found === undefined) throw new Error(`the client dialed ${FakeSocket.dialed.length} times`);
	return found;
}

describe("the browser's hub client", () => {
	let client: ReturnType<typeof createWsClient>;
	const reconnected = vi.fn();
	const disconnected = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers();
		FakeSocket.dialed = [];
		vi.stubGlobal("WebSocket", FakeSocket);
		reconnected.mockReset();
		disconnected.mockReset();
		client = createWsClient();
		client.onReconnect(reconnected);
		client.onDisconnect(disconnected);
	});

	afterEach(() => {
		client.close();
		resetWindowDisconnectedForTests();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	async function connected(): Promise<void> {
		const connecting = client.connect(HUB);
		socket(0).open();
		await connecting;
	}

	it("dials once when a connection is made before the retry is due", async () => {
		await connected();
		socket(0).closed();
		await vi.advanceTimersByTimeAsync(500);

		const asked = client.connect(HUB);
		expect(vi.getTimerCount()).toBe(0);
		// Past the retry's time while this dial is still unanswered.
		await vi.advanceTimersByTimeAsync(5000);
		socket(1).open();
		await asked;
		await vi.advanceTimersByTimeAsync(60_000);
		for (const late of FakeSocket.dialed.slice(2)) late.open();

		expect(FakeSocket.dialed).toHaveLength(2);
		expect(openSockets()).toEqual([socket(1)]);
		const received = vi.fn();
		client.on("AUTH_OK", received);
		for (const open of openSockets()) open.receive("client-2");
		expect(received).toHaveBeenCalledTimes(1);
		// Its caller knows it is connected; only the client's own retry announces itself.
		expect(reconnected).not.toHaveBeenCalled();
	});

	it.each([
		["a drop", 1006],
		["an ordinary close of the hub", 1000],
	])("reconnects by itself after %s, once", async (_, code) => {
		await connected();
		socket(0).closed(code);
		expect(disconnected).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(999);
		expect(FakeSocket.dialed).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeSocket.dialed).toHaveLength(2);

		socket(1).open();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(client.isConnected).toBe(true);
		expect(reconnected).toHaveBeenCalledTimes(1);
		expect(FakeSocket.dialed).toHaveLength(2);
	});

	it("takes an id of its own once another page came with this one's, and at no other close (#96)", async () => {
		await connected();
		const shared = windowId();
		socket(0).closed(1000);
		expect(windowId()).toBe(shared);
		await vi.advanceTimersByTimeAsync(1000);
		socket(1).open();
		socket(1).closed(1000, "REPLACED");
		const own = windowId();
		expect(own).not.toBe(shared);
		expect(isValidUlid(own)).toBe(true);
		await vi.advanceTimersByTimeAsync(1000);
		expect(FakeSocket.dialed).toHaveLength(3);
	});

	it("keeps one retry pending while the hub stays away, at the growing delays", async () => {
		await connected();
		socket(0).closed();
		for (const delay of [1000, 2000, 4000, 8000, 15_000, 30_000, 30_000]) {
			const before = FakeSocket.dialed.length;
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(FakeSocket.dialed).toHaveLength(before);
			await vi.advanceTimersByTimeAsync(1);
			expect(FakeSocket.dialed).toHaveLength(before + 1);
			await socket(before).refuse();
			expect(vi.getTimerCount()).toBe(1);
		}
		// One drop, whatever the attempts that followed it.
		expect(disconnected).toHaveBeenCalledTimes(1);

		// Back, then dropped again: the delays start over.
		await vi.advanceTimersByTimeAsync(30_000);
		socket(8).open();
		await vi.advanceTimersByTimeAsync(0);
		socket(8).closed();
		await vi.advanceTimersByTimeAsync(1000);
		expect(FakeSocket.dialed).toHaveLength(10);
	});

	it("goes on retrying when the connection asked for is refused", async () => {
		await connected();
		socket(0).closed();
		const asked = client.connect(HUB);
		const refusal = expect(asked).rejects.toThrow("WebSocket connection failed");
		await socket(1).refuse();
		await refusal;

		await vi.advanceTimersByTimeAsync(1000);
		expect(FakeSocket.dialed).toHaveLength(3);
		socket(2).open();
		await vi.advanceTimersByTimeAsync(0);
		expect(reconnected).toHaveBeenCalledTimes(1);
	});

	it("does not retry a first connection that failed", async () => {
		const refusal = expect(client.connect(HUB)).rejects.toThrow("WebSocket connection failed");
		await socket(0).refuse();
		await refusal;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(1);
	});

	it("shares one dial between simultaneous requests", async () => {
		const settled = vi.fn();
		const both = [client.connect(HUB), client.connect(HUB)];
		for (const one of both) void one.then(settled, settled);
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).not.toHaveBeenCalled();
		expect(FakeSocket.dialed).toHaveLength(1);
		socket(0).open();
		await Promise.all(both);
		await client.connect(HUB);
		expect(FakeSocket.dialed).toHaveLength(1);
	});

	it("tells every request sharing a dial that it was refused", async () => {
		const refusals = [client.connect(HUB), client.connect(HUB)].map((one) =>
			expect(one).rejects.toThrow("WebSocket connection failed"),
		);
		await socket(0).refuse();
		await Promise.all(refusals);
	});

	it("gives a request the retry already dialing, which then is that request's", async () => {
		await connected();
		socket(0).closed();
		await vi.advanceTimersByTimeAsync(1000);
		const asked = client.connect(HUB);
		expect(FakeSocket.dialed).toHaveLength(2);
		socket(1).open();
		await asked;
		await vi.advanceTimersByTimeAsync(0);
		expect(reconnected).not.toHaveBeenCalled();
	});

	it("ignores what comes late from a connection it closed", async () => {
		await connected();
		client.close();
		expect(socket(0).readyState).toBe(FakeSocket.CLOSING);
		// Whoever waits on the connection hears that it is gone, without the network's delay.
		expect(disconnected).toHaveBeenCalledTimes(1);
		const again = client.connect(HUB);
		socket(1).open();
		await again;
		const received = vi.fn();
		client.on("AUTH_OK", received);

		socket(0).receive("client-1");
		socket(0).closed();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(received).not.toHaveBeenCalled();
		expect(disconnected).toHaveBeenCalledTimes(1);
		expect(client.isConnected).toBe(true);
		expect(FakeSocket.dialed).toHaveLength(2);
	});

	it("says a connection still closing is gone when another replaces it", async () => {
		await connected();
		socket(0).readyState = FakeSocket.CLOSING;
		const again = client.connect(HUB);
		expect(disconnected).toHaveBeenCalledTimes(1);
		// Its close goes through while the other is still dialing.
		socket(0).closed();
		socket(1).open();
		await again;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(disconnected).toHaveBeenCalledTimes(1);
		expect(client.isConnected).toBe(true);
		expect(FakeSocket.dialed).toHaveLength(2);
	});

	it("never reconnects once closed on purpose, a pending retry or dial included", async () => {
		await connected();
		client.close();
		socket(0).closed();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(1);

		const again = client.connect(HUB);
		socket(1).open();
		await again;
		socket(1).closed();
		client.close();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(2);

		const abandoned = expect(client.connect(HUB)).rejects.toThrow("closed before");
		client.close();
		await abandoned;
		expect(socket(2).readyState).toBe(FakeSocket.CLOSING);
		socket(2).closed();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(3);
	});

	it("abandons the retry being dialed when closed on purpose", async () => {
		await connected();
		socket(0).closed();
		await vi.advanceTimersByTimeAsync(1000);
		client.close();
		expect(socket(1).readyState).toBe(FakeSocket.CLOSING);
		socket(1).onopen?.();
		socket(1).closed();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(2);
		expect(reconnected).not.toHaveBeenCalled();
	});

	it("ignores an abandoned dial that opens while another is under way", async () => {
		const abandoned = expect(client.connect(HUB)).rejects.toThrow("closed before");
		client.close();
		await abandoned;
		const asked = client.connect(HUB);
		socket(0).onopen?.();
		const joined = client.connect(HUB);
		expect(FakeSocket.dialed).toHaveLength(2);
		socket(1).open();
		await Promise.all([asked, joined]);
		expect(client.isConnected).toBe(true);
	});

	it("serves the session store across a connection it asked for, then one of the client's own", async () => {
		setActivePinia(createPinia());
		vi.spyOn(useHostsStore(), "fetchHosts").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadProfile").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadUiConfig").mockResolvedValue();
		vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json([]));
		const session = useSessionStore();
		const answered = async (index: number) => {
			socket(index).open();
			await vi.advanceTimersByTimeAsync(0);
			expect(socket(index).sent).toEqual(["AUTH"]);
			socket(index).receive(`client-${index}`);
			await vi.advanceTimersByTimeAsync(0);
		};
		try {
			const first = session.connect();
			await answered(0);
			await first;
			socket(0).closed();
			const asked = session.connect();
			await answered(1);
			await asked;
			expect(session.reconnectCount).toBe(1);

			socket(1).closed();
			await vi.advanceTimersByTimeAsync(1000);
			await answered(2);
			expect(session.reconnectCount).toBe(2);
			expect(FakeSocket.dialed).toHaveLength(3);
			const synced = { type: "AGENT_SYNCED", hostId: "h", hostname: "box", message: "m" } as const;
			socket(2).onmessage?.({ data: encodeMessage(synced).slice().buffer });
			expect(useToastStore().messages).toHaveLength(1);
		} finally {
			session.disconnect();
		}
	});

	it("signs in as another window once another page took its place (#96)", async () => {
		setActivePinia(createPinia());
		vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadUiConfig").mockResolvedValue();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json([]));
		const session = useSessionStore();
		const first = session.connect();
		socket(0).open();
		await vi.advanceTimersByTimeAsync(0);
		socket(0).receive("client-0");
		await first;
		socket(0).closed(1000, "REPLACED");
		await vi.advanceTimersByTimeAsync(1000);
		socket(1).open();
		await vi.advanceTimersByTimeAsync(0);
		expect(socket(1).sent).toEqual(["AUTH"]);
		expect(isValidUlid(socket(1).windowId)).toBe(true);
		expect(socket(1).windowId).not.toBe(socket(0).windowId);
		session.disconnect();
	});

	it("dials no more once someone disconnected this device, whoever asks (#96)", async () => {
		setActivePinia(createPinia());
		vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue();
		const session = useSessionStore();
		session.wsClient.onDisconnect(disconnected);
		const first = session.connect();
		socket(0).open();
		await vi.advanceTimersByTimeAsync(0);
		socket(0).receive("client-0");
		await first;

		const notice = encodeMessage({ type: "DISCONNECTED" }).slice().buffer;
		socket(0).onmessage?.({ data: notice });
		socket(0).closed();
		expect(session.connected).toBe(false);
		expect(disconnected).toHaveBeenCalledTimes(1);

		// A terminal that opens asks for a connection.
		await expect(session.connect()).rejects.toThrow("disconnected");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(1);
	});

	it("shares its dial with a listener that connects as soon as it hears of the drop", async () => {
		await connected();
		const asked: Promise<void>[] = [];
		client.onDisconnect(() => asked.push(client.connect(HUB)));
		socket(0).closed();
		expect(FakeSocket.dialed).toHaveLength(2);
		socket(1).open();
		await Promise.all(asked);

		// The same when a request replaces a connection still closing.
		socket(1).readyState = FakeSocket.CLOSING;
		asked.push(client.connect(HUB));
		expect(FakeSocket.dialed).toHaveLength(3);
		socket(2).open();
		await Promise.all(asked);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(FakeSocket.dialed).toHaveLength(3);
	});

	it("reconnects even when a listener fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		client.onDisconnect(() => {
			throw new Error("listener");
		});
		client.onReconnect(() => {
			throw new Error("listener");
		});
		const after = { disconnected: vi.fn(), reconnected: vi.fn() };
		client.onDisconnect(after.disconnected);
		client.onReconnect(after.reconnected);
		await connected();
		socket(0).closed();
		await vi.advanceTimersByTimeAsync(1000);
		socket(1).open();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(client.isConnected).toBe(true);
		expect(FakeSocket.dialed).toHaveLength(2);
		expect(after.disconnected).toHaveBeenCalledTimes(1);
		expect(after.reconnected).toHaveBeenCalledTimes(1);
	});
});
