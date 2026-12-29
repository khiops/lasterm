import { decodeMessage, encodeMessage, type ProtocolMessage } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useConfigStore } from "../stores/config.js";
import { useHostsStore } from "../stores/hosts.js";
import { useRecordingsStore } from "../stores/recordings.js";
import { useSessionStore } from "../stores/session.js";
import { useToastStore } from "../stores/toast.js";
import { initHubPort } from "../utils/hub-url.js";
import { IPC_FALLBACK_RELOAD_KEY, resetIpcFallbackForTests } from "../utils/tauri-ipc-fallback.js";
import {
	markWindowDisconnected,
	resetWindowDisconnectedForTests,
} from "../utils/window-disconnected.js";
import { createWsClient } from "./ws-client.js";

const ipc = vi.hoisted(() => ({
	callback: undefined as
		| ((frame: ArrayBuffer | { event: "closed" | "transport_error" }) => void)
		| undefined,
	invoke: vi.fn((command: string) => {
		if (command === "relay_hub_ws_connect") return Promise.resolve(41);
		return Promise.resolve();
	}),
}));

vi.mock("@tauri-apps/api/core", () => ({
	Channel: class {
		constructor(callback: (frame: ArrayBuffer | { event: "closed" | "transport_error" }) => void) {
			ipc.callback = callback;
		}
	},
	invoke: ipc.invoke,
}));

function relayFrame(payload: Uint8Array, sequence = 1n, marker = 1): ArrayBuffer {
	const frame = new Uint8Array(34 + payload.byteLength);
	const view = new DataView(frame.buffer);
	view.setBigUint64(0, 41n, true);
	view.setBigUint64(8, sequence, true);
	frame.fill(7, 16, 32);
	frame[32] = 0;
	frame[33] = marker;
	frame.set(payload, 34);
	return frame.buffer;
}

describe("DesktopWsClient", () => {
	/** Closed after each test: one that failed its relay would reconnect in the next. */
	const stalled: ReturnType<typeof createWsClient>[] = [];

	afterEach(() => {
		for (const client of stalled.splice(0)) client.close();
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		ipc.callback = undefined;
		ipc.invoke.mockClear();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("does not construct a webview WebSocket in the desktop runtime", async () => {
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const webSocket = vi.fn();
		vi.stubGlobal("WebSocket", webSocket);

		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		expect(webSocket).not.toHaveBeenCalled();
		expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_connect", expect.any(Object));
		client.close();
	});

	it("acknowledges a consumed raw relay frame before Rust may read another", async () => {
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		const received: string[] = [];
		client.on("AUTH_OK", (message) => received.push(message.type));
		await client.connect("ws://127.0.0.1:4100/ws");

		const message = encodeMessage({ type: "AUTH_OK", clientId: "client-1" });
		ipc.callback?.(relayFrame(message));
		await vi.waitFor(() => expect(received).toEqual(["AUTH_OK"]));

		await vi.waitFor(() =>
			expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_ack", {
				relayId: "41",
				sequence: "1",
				acknowledgementToken: "BwcHBwcHBwcHBwcHBwcHBw",
			}),
		);
		client.close();
	});

	it("acknowledges a valid empty binary relay message without disconnecting", async () => {
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		ipc.callback?.(relayFrame(new Uint8Array()));

		await vi.waitFor(() =>
			expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_ack", {
				relayId: "41",
				sequence: "1",
				acknowledgementToken: "BwcHBwcHBwcHBwcHBwcHBw",
			}),
		);
		expect(client.isConnected).toBe(true);
		expect(consoleError).not.toHaveBeenCalledWith(
			"[DesktopWsClient] Transport failure:",
			expect.anything(),
		);
		client.close();
	});

	it("reports a transport failure as disconnected before reconnecting", async () => {
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const client = createWsClient();
		const disconnected = vi.fn();
		client.onDisconnect(disconnected);
		await client.connect("ws://127.0.0.1:4100/ws");

		ipc.callback?.({ event: "transport_error" });
		expect(disconnected).toHaveBeenCalledTimes(1);
		expect(client.isConnected).toBe(false);
		expect(consoleError).toHaveBeenCalledWith(
			"[DesktopWsClient] Transport failure:",
			"pinned hub WebSocket transport failed",
		);
		client.close();
	});

	it("serializes fire-and-forget sends until native capacity accepts each one", async () => {
		let acceptFirst: (() => void) | undefined;
		let sendCount = 0;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(41);
			if (command !== "relay_hub_ws_send") return Promise.resolve();
			sendCount++;
			if (sendCount === 1) return new Promise<void>((resolve) => (acceptFirst = resolve));
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "first" });
		client.send({ type: "ATTACH", channelId: "channel-1" });
		await vi.waitFor(() => expect(sendCount).toBe(1));
		expect(sendCount).toBe(1);

		acceptFirst?.();
		await vi.waitFor(() => expect(sendCount).toBe(2));
		client.close();
	});

	/** A relay that accepts a connect and never settles a send. */
	async function clientWithStalledSends(): Promise<{
		client: ReturnType<typeof createWsClient>;
		consoleError: ReturnType<typeof vi.spyOn>;
	}> {
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(41);
			if (command !== "relay_hub_ws_send") return Promise.resolve();
			return new Promise<void>(() => undefined);
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const client = createWsClient();
		stalled.push(client);
		await client.connect("ws://127.0.0.1:4100/ws");
		return { client, consoleError };
	}

	// Every reconnect brings one ATTACH per open pane at once. Room for two was
	// less than a three-tab window sends, and the overflow failed the transport,
	// whose reconnect sent the same burst again: the app span until it was shut.
	it("carries the burst a reconnect brings, one attach per pane", async () => {
		const { client } = await clientWithStalledSends();

		for (let i = 0; i < 12; i++) {
			client.send({ type: "ATTACH", channelId: `01ARZ3NDEKTSV4RRFFQ69G5FA${i}` });
		}

		expect(client.isConnected).toBe(true);
		client.close();
	});

	it("fails the relay rather than retaining sends without end", async () => {
		const { client, consoleError } = await clientWithStalledSends();

		// Sending past the failure would throw on a relay that is already gone.
		for (let i = 0; i < 80 && client.isConnected; i++) {
			client.send({ type: "ATTACH", channelId: `01ARZ3NDEKTSV4RRFFQ69G5FA${i % 10}` });
		}

		expect(client.isConnected).toBe(false);
		expect(consoleError).toHaveBeenCalledWith(
			"[DesktopWsClient] Transport failure:",
			"WebSocket relay send queue is full",
		);
		client.close();
	});

	it("fails the relay rather than holding more bytes than it may", async () => {
		const { client, consoleError } = await clientWithStalledSends();

		// Two sends, each a third of a megabyte, fit; the third does not.
		const wide = new Uint8Array(340 * 1024).fill(120);
		for (let i = 0; i < 4 && client.isConnected; i++) {
			client.send({ type: "INPUT", channelId: "c1", data: wide });
		}

		expect(client.isConnected).toBe(false);
		expect(consoleError).toHaveBeenCalledWith(
			"[DesktopWsClient] Transport failure:",
			"WebSocket relay send queue is full",
		);
		client.close();
	});

	/** What native was handed. */
	const handed = () =>
		ipc.invoke.mock.calls
			.filter(([command]) => command === "relay_hub_ws_send")
			.map((call) => (call as unknown as [string, ArrayBuffer])[1]);

	/** An upload's list, its paths of 60 characters. */
	const list = (files: number, dir = "/home/me"): ProtocolMessage => ({
		type: "TRANSFER_START",
		requestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
		channelId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
		dir,
		onConflict: "ask",
		items: Array.from({ length: files }, (_, i) => ({
			relPath: `${String(i).padStart(6, "0")}${"x".repeat(50)}.txt`,
			kind: "file" as const,
			size: 48_213,
			mtime: 1_735_064_000_123,
		})),
	});

	/** From here on native takes a message only when told to. */
	const releaseOneByOne = (): (() => void) => {
		ipc.invoke.mockClear();
		let release = (): void => undefined;
		ipc.invoke.mockImplementation((command: string) =>
			command === "relay_hub_ws_send"
				? new Promise<void>((resolve) => {
						release = resolve;
					})
				: Promise.resolve(),
		);
		return () => release();
	};

	/** What native is handed as it takes `count` messages, one after the other. */
	const taken = async (count: number, release: () => void): Promise<unknown[]> => {
		for (let sent = 1; sent <= count; sent++) {
			await vi.waitFor(() => expect(handed()).toHaveLength(sent));
			release();
		}
		return handed().map((payload) => decodeMessage(new Uint8Array(payload)));
	};

	// 12,000 files make a list of 1.3 MB, more than all the small messages that may wait (#1459).
	it("sends an upload's long list in its turn, between what is typed before and after", async () => {
		const { client } = await clientWithStalledSends();
		const release = releaseOneByOne();
		const typed = (text: string): ProtocolMessage => ({
			type: "INPUT",
			channelId: "c1",
			data: new TextEncoder().encode(text),
		});
		const messages = [typed("before"), list(12_000), typed("after")];

		for (const message of messages) client.send(message);

		expect(await taken(3, release)).toEqual(messages);
		expect(client.isConnected).toBe(true);
	});

	it.each(["before", "after"])(
		"holds 64 small messages beside a long list sent %s them",
		async (when) => {
			const { client } = await clientWithStalledSends();
			const small: ProtocolMessage = { type: "ATTACH", channelId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };

			if (when === "before") client.send(list(5_000));
			for (let i = 0; i < 64; i++) client.send(small);
			if (when === "after") client.send(list(5_000));
			expect(client.isConnected).toBe(true);
			client.send(small);

			expect(client.isConnected).toBe(false);
		},
	);

	it("still bounds the bytes of the small messages that wait behind a long list", async () => {
		const { client } = await clientWithStalledSends();
		const third = new Uint8Array(340 * 1024).fill(120);

		client.send(list(5_000));
		for (let i = 0; i < 3; i++) client.send({ type: "INPUT", channelId: "c1", data: third });
		expect(client.isConnected).toBe(true);
		client.send({ type: "INPUT", channelId: "c1", data: third });

		expect(client.isConnected).toBe(false);
	});

	// A reconnection starts again every upload that was under way, all at once. Each of
	// these lists is 525 KB: small on its own, and over 1 MiB with the other.
	it("sends the lists of two uploads that start again together", async () => {
		const { client } = await clientWithStalledSends();
		const release = releaseOneByOne();
		const lists = [list(5_000, "/home/me/one"), list(5_000, "/home/me/two")];

		for (const message of lists) client.send(message);

		expect(await taken(2, release)).toEqual(lists);
		expect(client.isConnected).toBe(true);
	});

	// Two messages of 49.75 MiB fit on their own: only with the two lists do they pass 100 MiB.
	it("bounds the lists and the long messages that wait to 100 MiB in all", async () => {
		const { client } = await clientWithStalledSends();
		const long: ProtocolMessage = {
			type: "INPUT",
			channelId: "c1",
			data: new Uint8Array(49.75 * 1024 * 1024),
		};

		client.send(list(5_000));
		client.send(list(5_000));
		client.send(long);
		expect(client.isConnected).toBe(true);
		client.send(long);

		expect(client.isConnected).toBe(false);
	});

	it("does not hand native a message over 100 MiB", async () => {
		const { client, consoleError } = await clientWithStalledSends();
		ipc.invoke.mockClear();

		client.send({ type: "INPUT", channelId: "c1", data: new Uint8Array(100 * 1024 * 1024) });

		expect(client.isConnected).toBe(false);
		expect(consoleError).toHaveBeenCalledWith(
			"[DesktopWsClient] Transport failure:",
			"WebSocket relay message exceeds its bounded size",
		);
		await vi.waitFor(() =>
			expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_close", { relayId: "41" }),
		);
		expect(handed()).toEqual([]);
	});

	it("receives the answer to thousands of files that are all there already", async () => {
		const { client } = await clientWithStalledSends();
		const answer: ProtocolMessage = {
			type: "TRANSFER_ACCEPTED",
			requestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
			transferId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
			channelId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
			hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
			dir: "/home/me/photos/summer-holidays",
			joined: false,
			folderConflicts: [],
			items: Array.from({ length: 6_098 }, (_, itemId) => ({
				itemId,
				state: "conflict" as const,
				existing: { kind: "file" as const, size: 48_213, mtime: "2024-12-24T18:13:20.123Z" },
			})),
		};
		const received: ProtocolMessage[] = [];
		client.on("TRANSFER_ACCEPTED", (message) => received.push(message));
		const bytes = encodeMessage(answer);
		expect(bytes.byteLength).toBeGreaterThan(512 * 1024);

		// As native sends it: 256 KiB at a time, the last one marked.
		const chunk = 256 * 1024;
		for (let i = 0; i * chunk < bytes.byteLength; i++) {
			const last = (i + 1) * chunk >= bytes.byteLength;
			ipc.callback?.(
				relayFrame(bytes.slice(i * chunk, (i + 1) * chunk), BigInt(i + 1), last ? 1 : 0),
			);
		}

		expect(received).toEqual([answer]);
		expect(client.isConnected).toBe(true);
		client.close();
	});

	it("does not reserve a send slot when message encoding fails", async () => {
		let sendCount = 0;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(41);
			if (command === "relay_hub_ws_send") {
				sendCount++;
				return new Promise<void>(() => undefined);
			}
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");
		const invalid = { type: "AUTH", token: "invalid" } as Record<string, unknown>;
		invalid.self = invalid;

		expect(() => client.send(invalid as never)).toThrow();
		client.send({ type: "AUTH", token: "one" });
		client.send({ type: "AUTH", token: "two" });
		await vi.waitFor(() => expect(sendCount).toBe(1));
		expect(client.isConnected).toBe(true);
		client.close();
	});

	it("discards a late send rejection from a replaced relay", async () => {
		let nextRelayId = 41;
		let rejectFirst: ((error: Error) => void) | undefined;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(nextRelayId++);
			if (command === "relay_hub_ws_send") {
				return new Promise<void>((_resolve, reject) => (rejectFirst = reject));
			}
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "old" });
		await vi.waitFor(() => expect(rejectFirst).toBeTypeOf("function"));
		ipc.callback?.({ event: "transport_error" });
		await client.connect("ws://127.0.0.1:4100/ws");
		rejectFirst?.(new Error("late failure"));
		await Promise.resolve();
		await Promise.resolve();

		expect(client.isConnected).toBe(true);
		client.close();
	});

	it("closes the prior relay when an overlapping connect supersedes it", async () => {
		let nextRelayId = 41;
		let resolveSecond: ((relayId: number) => void) | undefined;
		let acceptOldSend: (() => void) | undefined;
		let oldSendCount = 0;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") {
				if (nextRelayId++ === 41) return Promise.resolve(41);
				return new Promise<number>((resolve) => (resolveSecond = resolve));
			}
			if (command === "relay_hub_ws_send") {
				oldSendCount++;
				if (oldSendCount === 1) {
					return new Promise<void>((resolve) => (acceptOldSend = resolve));
				}
			}
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");
		client.send({ type: "AUTH", token: "old-first" });
		client.send({ type: "AUTH", token: "old-queued" });
		await vi.waitFor(() => expect(oldSendCount).toBe(1));

		const replacement = client.connect("ws://127.0.0.1:4100/ws");
		await vi.waitFor(() => expect(resolveSecond).toBeTypeOf("function"));
		resolveSecond?.(42);
		await replacement;

		expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_close", { relayId: "41" });
		acceptOldSend?.();
		await Promise.resolve();
		await Promise.resolve();
		expect(oldSendCount).toBe(1);
		expect(client.isConnected).toBe(true);
		client.close();
	});

	it("does not report a failed replacement connection as live", async () => {
		let calls = 0;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") {
				calls++;
				return calls === 1 ? Promise.resolve(41) : Promise.reject<number>(new Error("dial failed"));
			}
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		stalled.push(client);
		await client.connect("ws://127.0.0.1:4100/ws");

		await expect(client.connect("ws://127.0.0.1:4100/ws")).rejects.toThrow("dial failed");

		expect(client.isConnected).toBe(false);
		expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_close", { relayId: "41" });
	});

	it("rejects when the hub closes immediately after its handshake", async () => {
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") {
				ipc.callback?.({ event: "closed" });
				return Promise.resolve(41);
			}
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();

		await expect(client.connect("ws://127.0.0.1:4100/ws")).rejects.toThrow(
			"WebSocket connection closed before it was established",
		);

		expect(client.isConnected).toBe(false);
		client.close();
	});

	it("reports a superseded connection attempt differently from an immediate close", async () => {
		let resolveFirst: ((relayId: number) => void) | undefined;
		let connects = 0;
		ipc.invoke.mockImplementation((command: string) => {
			if (command !== "relay_hub_ws_connect") return Promise.resolve();
			connects++;
			if (connects === 1) return new Promise<number>((resolve) => (resolveFirst = resolve));
			return Promise.resolve(42);
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();

		const superseded = client.connect("ws://127.0.0.1:4100/ws");
		await vi.waitFor(() => expect(resolveFirst).toBeTypeOf("function"));
		await client.connect("ws://127.0.0.1:4100/ws");
		resolveFirst?.(41);

		await expect(superseded).rejects.toThrow(
			"WebSocket connection was superseded by a newer connect",
		);
		expect(client.isConnected).toBe(true);
		client.close();
	});

	it("does not emit reconnect after close supersedes an in-flight reconnect", async () => {
		vi.useFakeTimers();
		let calls = 0;
		let resolveReconnect: ((relayId: number) => void) | undefined;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") {
				calls++;
				if (calls === 1) return Promise.resolve(41);
				return new Promise<number>((resolve) => (resolveReconnect = resolve));
			}
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		const reconnected = vi.fn();
		client.onReconnect(reconnected);
		await client.connect("ws://127.0.0.1:4100/ws");
		ipc.callback?.({ event: "closed" });

		await vi.advanceTimersByTimeAsync(1000);
		expect(resolveReconnect).toBeTypeOf("function");
		client.close();
		resolveReconnect?.(42);
		await Promise.resolve();
		await Promise.resolve();

		expect(reconnected).not.toHaveBeenCalled();
		expect(client.isConnected).toBe(false);
		expect(ipc.invoke).toHaveBeenCalledWith("relay_hub_ws_close", { relayId: "42" });
	});

	/** A client whose dials the test settles, and the number of dials so far. */
	function heldDials() {
		const dials: { answer: (relayId: number) => void; refuse: () => void }[] = [];
		const closed: unknown[] = [];
		ipc.invoke.mockImplementation(((command: string, args?: { relayId?: unknown }) => {
			if (command === "relay_hub_ws_close") closed.push(args?.relayId);
			if (command !== "relay_hub_ws_connect") return Promise.resolve();
			return new Promise<number>((resolve, reject) => {
				dials.push({ answer: resolve, refuse: () => reject(new Error("dial refused")) });
			});
		}) as typeof ipc.invoke);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		stalled.push(client);
		return { client, dials, closed };
	}
	const HUB = "ws://127.0.0.1:4100/ws";
	const settle = () => vi.advanceTimersByTimeAsync(0);

	/** Connected once, then dropped: the first retry is due in a second. */
	async function dropped() {
		vi.useFakeTimers();
		const held = heldDials();
		const first = held.client.connect(HUB);
		await settle();
		held.dials[0]?.answer(41);
		await first;
		ipc.callback?.({ event: "closed" });
		expect(held.client.isConnected).toBe(false);
		return held;
	}

	it("keeps retrying, at the usual delays, after a connection asked for is refused", async () => {
		const { client, dials } = await dropped();
		const reconnected = vi.fn();
		client.onReconnect(reconnected);

		const asked = client.connect(HUB);
		await settle();
		const refused = expect(asked).rejects.toThrow("dial refused");
		dials[1]?.refuse();
		await refused;
		expect(vi.getTimerCount()).toBe(1);

		let count = 2;
		for (const delay of [1000, 2000, 4000, 8000, 15000, 30000, 30000]) {
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(dials).toHaveLength(count);
			await vi.advanceTimersByTimeAsync(1);
			expect(dials).toHaveLength(++count);
			dials[count - 1]?.refuse();
			await settle();
			expect(vi.getTimerCount()).toBe(1);
		}
		await vi.advanceTimersByTimeAsync(30000);
		dials[count]?.answer(42);
		await settle();
		expect(client.isConnected).toBe(true);
		expect(reconnected).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("schedules no retry when the first connection is refused", async () => {
		vi.useFakeTimers();
		const { client, dials } = heldDials();
		const refused = expect(client.connect(HUB)).rejects.toThrow("dial refused");
		await settle();
		dials[0]?.refuse();
		await refused;
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["before", "after"])(
		"leaves the connection asked for alone when the retry it replaced is refused %s it opens",
		async (when) => {
			const { client, dials, closed } = await dropped();
			await vi.advanceTimersByTimeAsync(1000);
			const asked = client.connect(HUB);
			await settle();
			if (when === "before") {
				dials[1]?.refuse();
				await vi.advanceTimersByTimeAsync(60_000);
			}
			dials[2]?.answer(43);
			await asked;
			dials[1]?.refuse();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(dials).toHaveLength(3);
			expect(closed).toEqual([]);
			expect(client.isConnected).toBe(true);
		},
	);

	it("reconnects by itself after a transport error, with nothing asked", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { client, dials } = heldDials();
		const first = client.connect(HUB);
		await settle();
		dials[0]?.answer(41);
		await first;
		ipc.callback?.({ event: "transport_error" });
		await vi.advanceTimersByTimeAsync(999);
		expect(dials).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(dials).toHaveLength(2);
	});

	it("never reconnects once closed before a connection asked for is dialed", async () => {
		const { client, dials } = await dropped();
		const asked = expect(client.connect(HUB)).rejects.toThrow("closed before it was established");
		client.close();
		await asked;
		await vi.advanceTimersByTimeAsync(300_000);
		expect(dials).toHaveLength(1);
		expect(client.isConnected).toBe(false);
	});

	it("never reconnects once closed while a connection asked for is dialed", async () => {
		const { client, dials, closed } = await dropped();
		const asked = expect(client.connect(HUB)).rejects.toThrow("closed before it was established");
		await settle();
		client.close();
		// Native was dialing already: the client asks it to close what it opens.
		dials[1]?.answer(42);
		await asked;
		await vi.advanceTimersByTimeAsync(300_000);
		expect(client.isConnected).toBe(false);
		expect(closed).toEqual(["42"]);
		expect(dials).toHaveLength(2);
	});

	it("waits the delay it had reached, counted from the refusal", async () => {
		const { client, dials } = await dropped();
		await vi.advanceTimersByTimeAsync(1000);
		dials[1]?.refuse();
		await settle();
		// The next retry is due in 2 s; the connection asked for takes 5 s to be refused.
		const asked = expect(client.connect(HUB)).rejects.toThrow("dial refused");
		await vi.advanceTimersByTimeAsync(5000);
		expect(dials).toHaveLength(3);
		dials[2]?.refuse();
		await asked;
		await vi.advanceTimersByTimeAsync(1999);
		expect(dials).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(dials).toHaveLength(4);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["closed", "transport_error"] as const)(
		"keeps the connection a listener asks for as it hears of the drop (%s)",
		async (event) => {
			vi.useFakeTimers();
			vi.spyOn(console, "error").mockImplementation(() => undefined);
			const { client, dials, closed } = heldDials();
			const first = client.connect(HUB);
			await settle();
			dials[0]?.answer(41);
			await first;
			client.onDisconnect(() => void client.connect(HUB));
			ipc.callback?.({ event });
			await settle();
			dials[1]?.answer(42);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(dials).toHaveLength(2);
			expect(closed).not.toContain("42");
			expect(client.isConnected).toBe(true);
		},
	);

	it("never reconnects once closed while a connection asked for is refused", async () => {
		const { client, dials } = await dropped();
		const asked = expect(client.connect(HUB)).rejects.toThrow("dial refused");
		await settle();
		client.close();
		dials[1]?.refuse();
		await asked;
		await vi.advanceTimersByTimeAsync(300_000);
		expect(dials).toHaveLength(2);
	});

	it("does not let a pending reconnect timer replace a newer manual connection", async () => {
		vi.useFakeTimers();
		let connects = 0;
		ipc.invoke.mockImplementation((command: string) => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(++connects + 40);
			return Promise.resolve();
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");
		ipc.callback?.({ event: "closed" });
		await client.connect("ws://127.0.0.1:4100/ws");
		await vi.advanceTimersByTimeAsync(30_000);

		expect(connects).toBe(2);
		expect(client.isConnected).toBe(true);
		client.close();
	});
});

// ─── The session store over this client ──────────────────────────────────────

describe("DesktopWsClient — under the session store", () => {
	afterEach(() => {
		resetWindowDisconnectedForTests();
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		ipc.invoke.mockReset();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	// Its connect() cancels the retry, which alone announced a reconnection: the other terminals
	// stayed detached, and each message was handled twice from then on (#1466).
	it("does the work of a reconnection once when a terminal connects before the retry, and none once disconnected by someone", async () => {
		vi.useFakeTimers();
		let connects = 0;
		// The hub's REST answers come on channels too: this one is the relay's.
		let relay: typeof ipc.callback;
		const sent: string[] = [];
		ipc.invoke.mockImplementation(((command: string, payload: unknown) => {
			if (command === "get_hub_port") return Promise.resolve(4100);
			if (command === "relay_hub_ws_connect") {
				connects++;
				relay = ipc.callback;
				return Promise.resolve(41);
			}
			if (command === "relay_hub_ws_send") {
				const { type } = decodeMessage(new Uint8Array(payload as ArrayBuffer));
				sent.push(type);
				if (type === "AUTH") {
					relay?.(relayFrame(encodeMessage({ type: "AUTH_OK", clientId: "client-1" })));
				}
			}
			return Promise.resolve();
		}) as typeof ipc.invoke);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		setActivePinia(createPinia());
		vi.spyOn(useHostsStore(), "fetchHosts").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadProfile").mockResolvedValue();
		vi.spyOn(useConfigStore(), "loadUiConfig").mockResolvedValue();
		vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue();
		await initHubPort();
		const session = useSessionStore();
		try {
			await session.connect();

			relay?.({ event: "closed" });
			await session.connect();
			await vi.advanceTimersByTimeAsync(60_000);

			expect(connects).toBe(2);
			expect(sent).toEqual(["AUTH", "AUTH"]);
			expect(session.reconnectCount).toBe(1);
			const synced = { type: "AGENT_SYNCED", hostId: "h", hostname: "box", message: "m" } as const;
			relay?.(relayFrame(encodeMessage(synced), 2n));
			expect(useToastStore().messages).toHaveLength(1);

			// The client's own reconnection, later, still reaches the store.
			relay?.({ event: "closed" });
			await vi.advanceTimersByTimeAsync(1000);
			expect(sent).toEqual(["AUTH", "AUTH", "AUTH"]);
			expect(session.reconnectCount).toBe(2);

			// Someone disconnects this device (#96): told once, and dialed by nobody.
			const disconnected = vi.fn();
			session.wsClient.onDisconnect(disconnected);
			relay?.(relayFrame(encodeMessage({ type: "DISCONNECTED" }), 2n));
			relay?.({ event: "closed" });
			expect(session.connected).toBe(false);
			expect(disconnected).toHaveBeenCalledTimes(1);
			await expect(session.connect()).rejects.toThrow("disconnected");
			await vi.advanceTimersByTimeAsync(60_000);
			expect(connects).toBe(3);
		} finally {
			session.disconnect();
		}
	});
});

// ─── A reloaded page ─────────────────────────────────────────────────────────
//
// A reload does not tell native its page is gone. The previous page's relay
// stayed open, the hub kept that ghost attached to every terminal, and the new
// page — never alone — was granted no write lock: typing went nowhere.

describe("DesktopWsClient — a reloaded page", () => {
	afterEach(() => {
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		ipc.invoke.mockClear();
	});

	it("closes what a previous document left open, before its first connect and only then", async () => {
		vi.resetModules();
		const { createWsClient: createInFreshDocument } = await import("./ws-client.js");
		ipc.invoke.mockImplementation((command: string) =>
			command === "relay_hub_ws_connect" ? Promise.resolve(41) : Promise.resolve(),
		);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
		const commands = () => ipc.invoke.mock.calls.map(([command]) => command);

		const client = createInFreshDocument();
		await client.connect("ws://127.0.0.1:4100/ws");

		expect(commands()).toContain("relay_hub_ws_close_all");
		expect(commands().indexOf("relay_hub_ws_close_all")).toBeLessThan(
			commands().indexOf("relay_hub_ws_connect"),
		);

		// A reconnect within the same document replaces its own relay only.
		await client.connect("ws://127.0.0.1:4100/ws");
		expect(commands().filter((command) => command === "relay_hub_ws_close_all")).toHaveLength(1);
		client.close();
	});
});

// ─── Tauri's IPC fell back to postMessage (#822) ─────────────────────────────
//
// One failed custom-protocol fetch makes Tauri send every later command through
// postMessage, as JSON, for the life of the page. Native refuses WebSocket input
// that is not raw bytes, so each reconnect was refused the same way and the
// window said "Reconnecting" for good. Only a new document resets Tauri's flag.

describe("DesktopWsClient — Tauri's IPC fell back to postMessage (#822)", () => {
	const reload = vi.fn();
	const REFUSAL = "WebSocket input must use Tauri raw IPC bytes";

	beforeEach(() => {
		window.sessionStorage.clear();
		reload.mockClear();
		resetIpcFallbackForTests(reload);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			value: { invoke: ipc.invoke, transformCallback: () => 1 },
			configurable: true,
		});
	});

	afterEach(() => {
		resetIpcFallbackForTests();
		window.sessionStorage.clear();
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		ipc.invoke.mockReset();
		ipc.invoke.mockImplementation((command: string) =>
			command === "relay_hub_ws_connect" ? Promise.resolve(41) : Promise.resolve(),
		);
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Native as it answers once Tauri sends raw bytes as JSON: every send refused. */
	function refuseEverySend(): () => number {
		let connects = 0;
		ipc.invoke.mockImplementation((command: string): Promise<void> | Promise<number> => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(40 + ++connects);
			if (command === "relay_hub_ws_send") return Promise.reject<void>(REFUSAL);
			return Promise.resolve();
		});
		return () => connects;
	}

	it("reloads the page once instead of reconnecting for ever", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const connects = refuseEverySend();
		const client = createWsClient();
		const disconnected = vi.fn();
		client.onDisconnect(disconnected);
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "t" });
		await vi.advanceTimersByTimeAsync(0);

		expect(reload).toHaveBeenCalledTimes(1);
		expect(disconnected).toHaveBeenCalledTimes(1);
		expect(window.sessionStorage.getItem(IPC_FALLBACK_RELOAD_KEY)).toContain(REFUSAL);

		// The page is going: nothing dials the hub again in the meantime.
		await vi.advanceTimersByTimeAsync(120_000);
		expect(connects()).toBe(1);
		expect(reload).toHaveBeenCalledTimes(1);
		client.close();
	});

	it("does not reload for a send refused once someone disconnected this device (#96)", async () => {
		onTestFinished(resetWindowDisconnectedForTests);
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		refuseEverySend();
		const client = createWsClient();
		onTestFinished(() => client.close());
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "t" });
		markWindowDisconnected();
		await vi.advanceTimersByTimeAsync(0);

		expect(ipc.invoke).toHaveBeenCalledWith(
			"relay_hub_ws_send",
			expect.anything(),
			expect.anything(),
		);
		expect(reload).not.toHaveBeenCalled();
	});

	it("does not reload again when the reload before it brought no raw bytes through", async () => {
		vi.useFakeTimers();
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		window.sessionStorage.setItem(IPC_FALLBACK_RELOAD_KEY, "2026-10-31T15:00:00.000Z earlier");
		const connects = refuseEverySend();
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "t" });
		await vi.advanceTimersByTimeAsync(120_000);

		expect(reload).not.toHaveBeenCalled();
		// Nothing in this page can carry raw bytes: it stops instead of retrying.
		expect(connects()).toBe(1);
		expect(client.isConnected).toBe(false);
		expect(consoleError).toHaveBeenCalledWith(
			"[DesktopWsClient] This page can no longer send raw bytes to the hub; reload the window to reconnect:",
			REFUSAL,
		);
		client.close();
	});

	it("takes a send that goes through as proof the reload worked, so a later fallback reloads again", async () => {
		vi.spyOn(console, "info").mockImplementation(() => undefined);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		window.sessionStorage.setItem(IPC_FALLBACK_RELOAD_KEY, "2026-10-31T15:00:00.000Z earlier");
		let refuse = false;
		ipc.invoke.mockImplementation((command: string): Promise<void> | Promise<number> => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(41);
			if (command === "relay_hub_ws_send" && refuse) return Promise.reject<void>(REFUSAL);
			return Promise.resolve();
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "t" });
		await vi.waitFor(() =>
			expect(window.sessionStorage.getItem(IPC_FALLBACK_RELOAD_KEY)).toBeNull(),
		);

		refuse = true;
		client.send({ type: "AUTH", token: "t" });
		await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
		client.close();
	});

	it("still reconnects after a send failure that is not that refusal", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		let connects = 0;
		ipc.invoke.mockImplementation((command: string): Promise<void> | Promise<number> => {
			if (command === "relay_hub_ws_connect") return Promise.resolve(40 + ++connects);
			if (command === "relay_hub_ws_send" && connects === 1) {
				return Promise.reject<void>("WebSocket relay input queue is full");
			}
			return Promise.resolve();
		});
		const client = createWsClient();
		await client.connect("ws://127.0.0.1:4100/ws");

		client.send({ type: "AUTH", token: "t" });
		await vi.advanceTimersByTimeAsync(1000);

		expect(reload).not.toHaveBeenCalled();
		expect(connects).toBe(2);
		client.close();
	});
});
