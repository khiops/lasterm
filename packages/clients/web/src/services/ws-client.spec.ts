// The browser's client, alone and under the session store. `desktop-ws-client.spec.ts` drives the desktop's over Tauri's IPC, and
// `stores/session.spec.ts` replaces the client altogether: neither runs this one.
import { decodeMessage, encodeMessage, isValidUlid, type ProtocolMessage } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConfigStore } from "../stores/config.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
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
	bufferedAmount = 0;
	readonly sent: string[] = [];
	/** The hub answers each PING, in order; a network that went silent brings nothing. */
	answers = false;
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
		if (message.type === "PING" && this.answers) this.bring({ type: "PONG" });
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
		this.bring({ type: "AUTH_OK", clientId });
	}

	bring(message: ProtocolMessage): void {
		this.onmessage?.({ data: encodeMessage(message).slice().buffer });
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
		// No retry is left: the one timer bounds this dial.
		expect(vi.getTimerCount()).toBe(1);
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

	describe("when the network goes away without closing the socket (#1562)", () => {
		const CHANNEL = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
		const output: ProtocolMessage = {
			type: "OUTPUT",
			channelId: CHANNEL,
			seq: 1,
			data: new Uint8Array([97]),
			ts: "2027-01-01T00:00:00.000Z",
		};
		const type = (text: string) =>
			client.send({ type: "INPUT", channelId: CHANNEL, data: new TextEncoder().encode(text) });
		const pings = (index: number) => socket(index).sent.filter((sent) => sent === "PING").length;
		const show = (state: "hidden" | "visible") => {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
			document.dispatchEvent(new Event("visibilitychange"));
		};

		/** Connected and signed in, with a hub that answers. */
		async function signedIn(): Promise<void> {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			await connected();
			client.send({ type: "AUTH", token: "t" });
			socket(0).answers = true;
			socket(0).receive("client-0");
		}

		it("gives the socket up within 30 s with nothing typed, and reconnects", async () => {
			await signedIn();
			await vi.advanceTimersByTimeAsync(15_000);
			expect(pings(0)).toBe(1);
			socket(0).answers = false;
			await vi.advanceTimersByTimeAsync(29_999);
			expect(client.isConnected).toBe(true);
			expect(disconnected).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(client.isConnected).toBe(false);
			expect(disconnected.mock.calls).toEqual([[false]]);
			expect(socket(0).readyState).toBe(FakeSocket.CLOSING);

			await vi.advanceTimersByTimeAsync(1000);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(0);
			expect(reconnected).toHaveBeenCalledTimes(1);
			// The old socket's end, when the network brings it at last, changes nothing.
			socket(0).closed();
			await vi.advanceTimersByTimeAsync(0);
			expect(client.isConnected).toBe(true);
			expect(disconnected).toHaveBeenCalledTimes(1);
		});

		it("gives it up 16 s after something typed, says it is in doubt, and never sends it again", async () => {
			await signedIn();
			socket(0).answers = false;
			type("ls\r");
			await vi.advanceTimersByTimeAsync(500);
			type("pwd\r");
			await vi.advanceTimersByTimeAsync(15_499);
			expect(disconnected).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected.mock.calls).toEqual([[true]]);
			expect(() => type("late")).toThrow("not connected");

			await vi.advanceTimersByTimeAsync(1000);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(0);
			client.send({ type: "AUTH", token: "t" });
			socket(1).answers = true;
			socket(1).receive("client-1");
			expect(socket(0).sent.filter((sent) => sent === "INPUT")).toHaveLength(2);
			expect(socket(1).sent).not.toContain("INPUT");
			// Nothing was typed on this one, which has answered no PING yet.
			socket(1).closed();
			expect(disconnected.mock.calls).toEqual([[true], [false]]);
		});

		it("says nothing is in doubt once the hub answered after it, and tells what came later apart", async () => {
			await signedIn();
			type("ls\r");
			await vi.advanceTimersByTimeAsync(1000);
			expect(pings(0)).toBe(1);
			socket(0).closed();
			expect(disconnected.mock.calls).toEqual([[false]]);

			await vi.advanceTimersByTimeAsync(1000);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(0);
			socket(1).receive("client-1");
			type("a");
			await vi.advanceTimersByTimeAsync(1000);
			type("b");
			// The answer to the PING sent before "b": it proves "a" alone.
			socket(1).bring({ type: "PONG" });
			// Output shows a live connection, and proves nothing of what was typed.
			socket(1).bring(output);
			socket(1).closed();
			expect(disconnected.mock.calls).toEqual([[false], [true]]);

			// Two PINGs on their way, and one answer: the first one's.
			await vi.advanceTimersByTimeAsync(1000);
			socket(2).open();
			await vi.advanceTimersByTimeAsync(0);
			socket(2).receive("client-2");
			type("a");
			await vi.advanceTimersByTimeAsync(1000);
			type("b");
			await vi.advanceTimersByTimeAsync(1000);
			expect(pings(2)).toBe(2);
			socket(2).bring({ type: "PONG" });
			socket(2).closed();
			expect(disconnected.mock.calls).toEqual([[false], [true], [true]]);

			// And both answers.
			await vi.advanceTimersByTimeAsync(1000);
			socket(3).open();
			await vi.advanceTimersByTimeAsync(0);
			socket(3).receive("client-3");
			type("a");
			await vi.advanceTimersByTimeAsync(1000);
			type("b");
			await vi.advanceTimersByTimeAsync(1000);
			socket(3).bring({ type: "PONG" });
			socket(3).bring({ type: "PONG" });
			socket(3).closed();
			expect(disconnected.mock.calls.at(-1)).toEqual([false]);
		});

		it.each([
			["the focus lost", "\u001b[O", false],
			["the focus taken", "\u001b[I", false],
			["a mouse event", "\u001b[<0;10;5M", false],
			["a mouse button let go", "\u001b[<0;10;5m", false],
			["its state", "\u001b[0n", false],
			["a mouse event in the old form", "\u001b[M !!", false],
			["its attributes", "\u001b[?1;2c", false],
			["a mode", "\u001b[?2004;1$y", false],
			["its size", "\u001b[8;24;80t", false],
			["a setting", "\u001bP1$r0m\u001b\\", false],
			["the cursor's position", "\u001b[24;80R", false],
			["a colour", "\u001b]11;rgb:0000/0000/0000\u001b\\", false],
			["an arrow key", "\u001b[A", true],
			["Alt+]", "\u001b]", true],
			["Shift+F3, or the cursor at the same place", "\u001b[1;2R", true],
			["Ctrl+F3", "\u001b[1;5R", true],
			["Shift+Ctrl+Alt+F3", "\u001b[1;8R", true],
			["a pasted text", "\u001b[200~ls\u001b[201~", true],
		])("counts %s as typed, or as sent by the terminal itself", async (_, data, typed) => {
			await signedIn();
			socket(0).answers = false;
			type(data);
			await vi.advanceTimersByTimeAsync(1000);
			expect(pings(0)).toBe(typed ? 1 : 0);
			socket(0).closed();
			expect(disconnected.mock.calls).toEqual([[typed]]);
		});

		it("keeps a connection on which anything comes, whatever the answers' delay", async () => {
			await signedIn();
			socket(0).answers = false;
			for (let second = 0; second < 300; second += 7) {
				await vi.advanceTimersByTimeAsync(7000);
				socket(0).bring(output);
			}
			expect(disconnected).not.toHaveBeenCalled();
		});

		it("keeps a connection on which a long message still leaves", async () => {
			await signedIn();
			socket(0).answers = false;
			socket(0).bufferedAmount = 1_000_000;
			for (let second = 0; second < 120; second++) {
				await vi.advanceTimersByTimeAsync(1000);
				socket(0).bufferedAmount -= 8000;
			}
			expect(disconnected).not.toHaveBeenCalled();
			// It leaves no more.
			await vi.advanceTimersByTimeAsync(22_500);
			expect(disconnected).toHaveBeenCalledTimes(1);

			// One wait with nothing leaving, then some: two more waits without any.
			await vi.advanceTimersByTimeAsync(1000);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(0);
			socket(1).receive("client-1");
			socket(1).bring({ type: "PONG" });
			socket(1).bufferedAmount = 1_000_000;
			await vi.advanceTimersByTimeAsync(15_000 + 7500);
			socket(1).bufferedAmount = 900_000;
			await vi.advanceTimersByTimeAsync(7500 + 14_999);
			expect(disconnected).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected).toHaveBeenCalledTimes(2);
		});

		it("keeps a connection whose output comes after something typed, which stays in doubt", async () => {
			await signedIn();
			socket(0).answers = false;
			type("a");
			await vi.advanceTimersByTimeAsync(10_000);
			socket(0).bring(output);
			// 16 s after the key, and on to the two waits of the next PING.
			await vi.advanceTimersByTimeAsync(19_999);
			expect(disconnected).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected.mock.calls).toEqual([[true]]);
		});

		it("waits longer on a wake as well, on a slow link", async () => {
			await signedIn();
			socket(0).answers = false;
			await vi.advanceTimersByTimeAsync(31_000);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(0);
			socket(1).receive("client-1");
			show("visible");
			await vi.advanceTimersByTimeAsync(11_999);
			expect(disconnected).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected).toHaveBeenCalledTimes(2);
		});

		it("takes an answer that comes in the second wait", async () => {
			await signedIn();
			socket(0).answers = false;
			await vi.advanceTimersByTimeAsync(15_000);
			await vi.advanceTimersByTimeAsync(7500);
			expect(pings(0)).toBe(2);
			await vi.advanceTimersByTimeAsync(7000);
			socket(0).bring({ type: "PONG" });
			socket(0).answers = true;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(disconnected).not.toHaveBeenCalled();
		});

		it.each([
			["the page is shown again", () => show("visible")],
			["the page comes back from the cache", () => window.dispatchEvent(new Event("pageshow"))],
			["the network comes back", () => window.dispatchEvent(new Event("online"))],
		])("asks at once when %s, and gives up after 6 s", async (_, wake) => {
			await signedIn();
			socket(0).answers = false;
			// A wait of the usual length is under way: the short one takes its place.
			await vi.advanceTimersByTimeAsync(15_000);
			expect(pings(0)).toBe(1);
			wake();
			expect(pings(0)).toBe(2);
			await vi.advanceTimersByTimeAsync(5999);
			expect(disconnected).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected).toHaveBeenCalledTimes(1);
		});

		it("gives up 6 s after the first of several wakes in a row", async () => {
			await signedIn();
			socket(0).answers = false;
			show("visible");
			await vi.advanceTimersByTimeAsync(5000);
			window.dispatchEvent(new Event("online"));
			await vi.advanceTimersByTimeAsync(999);
			expect(disconnected).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected).toHaveBeenCalledTimes(1);
		});

		it("keeps the connection when the page is shown again and the hub answers", async () => {
			await signedIn();
			show("hidden");
			expect(pings(0)).toBe(0);
			show("visible");
			expect(pings(0)).toBe(1);
			await vi.advanceTimersByTimeAsync(10_000);
			show("visible");
			expect(pings(0)).toBe(2);
			expect(disconnected).not.toHaveBeenCalled();
		});

		it.each([
			["the network comes back", () => window.dispatchEvent(new Event("online"))],
			["the page is shown again", () => show("visible")],
		])("dials the retry at once when %s, and only one", async (_, wake) => {
			await signedIn();
			socket(0).closed();
			wake();
			wake();
			expect(FakeSocket.dialed).toHaveLength(2);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(5000);
			expect(reconnected).toHaveBeenCalledTimes(1);
			expect(FakeSocket.dialed).toHaveLength(2);
		});

		it("gives up a retry that nobody answers after 15 s, for the next one", async () => {
			await signedIn();
			socket(0).closed();
			await vi.advanceTimersByTimeAsync(1000);
			await vi.advanceTimersByTimeAsync(14_999);
			expect(socket(1).readyState).toBe(FakeSocket.CONNECTING);
			await vi.advanceTimersByTimeAsync(1);
			expect(socket(1).readyState).toBe(FakeSocket.CLOSING);
			await vi.advanceTimersByTimeAsync(2000);
			socket(2).open();
			await vi.advanceTimersByTimeAsync(0);
			expect(client.isConnected).toBe(true);
			expect(reconnected).toHaveBeenCalledTimes(1);
			expect(disconnected).toHaveBeenCalledTimes(1);
		});

		it("gives up after 15 s a dial someone asked for after a loss, and tells them", async () => {
			await signedIn();
			socket(0).closed();
			const refused = expect(client.connect(HUB)).rejects.toThrow("connection failed");
			await vi.advanceTimersByTimeAsync(14_999);
			expect(socket(1).readyState).toBe(FakeSocket.CONNECTING);
			await vi.advanceTimersByTimeAsync(1);
			await refused;
			await vi.advanceTimersByTimeAsync(1000);
			expect(FakeSocket.dialed).toHaveLength(3);
		});

		it("says what was typed is in doubt when a dial replaces a socket still closing", async () => {
			await signedIn();
			type("ls\r");
			socket(0).readyState = FakeSocket.CLOSING;
			void client.connect(HUB);
			expect(disconnected.mock.calls).toEqual([[true]]);
			socket(1).open();
		});

		it("asks nothing before the hub answered the sign-in, and gives that up too", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			await connected();
			client.send({ type: "AUTH", token: "t" });
			show("visible");
			await vi.advanceTimersByTimeAsync(14_999);
			expect(socket(0).sent).toEqual(["AUTH"]);
			expect(disconnected).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected).toHaveBeenCalledTimes(1);
		});

		it("waits longer on each next connection until the hub answers one, for a slow link", async () => {
			await signedIn();
			socket(0).answers = false;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(disconnected).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1000);
			socket(1).open();
			await vi.advanceTimersByTimeAsync(0);
			// Signed in, then one message that takes long to come.
			socket(1).receive("client-1");
			await vi.advanceTimersByTimeAsync(15_000 + 29_999);
			expect(disconnected).toHaveBeenCalledTimes(1);
			// As long for a wake, which was 6 s.
			show("visible");
			await vi.advanceTimersByTimeAsync(11_999);
			expect(disconnected).toHaveBeenCalledTimes(1);
			socket(1).bring({ type: "PONG" });
			// An answer: the usual waits again, from the next PING, 60 s after the sign-in.
			await vi.advanceTimersByTimeAsync(3002 + 14_999);
			expect(disconnected).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(disconnected).toHaveBeenCalledTimes(2);
		});

		it("waits at most eight times longer, and no less for a message that is no PONG", async () => {
			await signedIn();
			socket(0).answers = false;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(disconnected).toHaveBeenCalledTimes(1);
			for (const [index, seconds] of [30, 60, 120, 120].entries()) {
				await vi.advanceTimersByTimeAsync(1000);
				const next = socket(index + 1);
				next.open();
				await vi.advanceTimersByTimeAsync(0);
				next.receive("client");
				next.bring(output);
				await vi.advanceTimersByTimeAsync((15 + seconds) * 1000 - 1);
				expect(disconnected).toHaveBeenCalledTimes(index + 1);
				await vi.advanceTimersByTimeAsync(1);
				expect(disconnected).toHaveBeenCalledTimes(index + 2);
			}
		});

		it("asks nothing more once closed on purpose", async () => {
			await signedIn();
			type("ls\r");
			client.close();
			expect(disconnected.mock.calls).toEqual([[false]]);
			expect(vi.getTimerCount()).toBe(0);
			show("visible");
			window.dispatchEvent(new Event("online"));
			await vi.advanceTimersByTimeAsync(60_000);
			expect(pings(0)).toBe(0);
			expect(FakeSocket.dialed).toHaveLength(1);
		});

		/** A session signed in, over the first socket. */
		async function session(): Promise<ReturnType<typeof useSessionStore>> {
			setActivePinia(createPinia());
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue();
			vi.spyOn(useConfigStore(), "loadUiConfig").mockResolvedValue();
			vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json([]));
			const store = useSessionStore();
			const first = store.connect();
			socket(0).open();
			await vi.advanceTimersByTimeAsync(0);
			socket(0).receive("client-0");
			await first;
			return store;
		}

		it("says once that what was typed may be lost, in the window's language, and keeps saying it", async () => {
			const store = await session();
			try {
				await useDisplayLanguageStore().choose("fr");
				const typed: ProtocolMessage = {
					type: "INPUT",
					channelId: CHANNEL,
					data: new Uint8Array([97]),
				};
				store.wsClient.send(typed);
				await vi.advanceTimersByTimeAsync(16_000);
				const said = [
					{
						level: "warning",
						text: "La connexion a été perdue. Votre dernière saisie n’est peut-être pas arrivée au terminal : vérifiez avant de la retaper.",
					},
				];
				expect(store.connected).toBe(false);
				expect(useToastStore().messages).toMatchObject(said);

				await vi.advanceTimersByTimeAsync(1000);
				socket(1).open();
				await vi.advanceTimersByTimeAsync(0);
				socket(1).receive("client-1");
				store.wsClient.send(typed);
				socket(1).closed();
				await vi.advanceTimersByTimeAsync(60_000);
				expect(useToastStore().messages).toMatchObject(said);
			} finally {
				store.disconnect();
			}
		});

		it("signs in again on an answer that comes later than a caller waits", async () => {
			const store = await session();
			try {
				socket(0).closed();
				const refused = vi.fn();
				store.connect().catch((err: Error) => refused(err.message));
				socket(1).open();
				await vi.advanceTimersByTimeAsync(9999);
				expect(refused).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(refused.mock.calls).toEqual([["AUTH timeout — no response after 10s"]]);
				await vi.advanceTimersByTimeAsync(2000);
				expect(store.authenticated).toBe(false);
				socket(1).receive("client-1");
				await vi.advanceTimersByTimeAsync(0);
				expect(store.authenticated).toBe(true);
				expect(store.reconnectCount).toBe(1);
				// Nothing was typed: nothing to warn of.
				expect(useToastStore().messages).toEqual([]);

				// The same on the client's own retry, and a late refusal.
				socket(1).closed();
				await vi.advanceTimersByTimeAsync(1000);
				socket(2).open();
				await vi.advanceTimersByTimeAsync(12_000);
				socket(2).receive("client-2");
				await vi.advanceTimersByTimeAsync(0);
				expect(store.reconnectCount).toBe(2);
				socket(2).closed();
				await vi.advanceTimersByTimeAsync(1000);
				socket(3).open();
				await vi.advanceTimersByTimeAsync(12_000);
				vi.spyOn(console, "error").mockImplementation(() => undefined);
				socket(3).bring({ type: "AUTH_FAIL", message: "no" });
				await vi.advanceTimersByTimeAsync(0);
				expect(store.authFailed).toBe(true);
				expect(store.reconnectCount).toBe(2);
			} finally {
				store.disconnect();
			}
		});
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
