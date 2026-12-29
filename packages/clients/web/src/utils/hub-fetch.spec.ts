import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import IPC_CONTRACT from "../../../desktop/src-tauri/ipc-contract.json";
import {
	hubFetch,
	RELAY_SLOTS,
	relaySlotUsage,
	resetRelaySlotsForTests,
	responseStream,
} from "./hub-fetch.js";
import { resetIpcFallbackForTests } from "./tauri-ipc-fallback.js";
import { markWindowDisconnected, resetWindowDisconnectedForTests } from "./window-disconnected.js";

function responseFrame(
	id: bigint,
	sequence: bigint,
	kind: number,
	payload = new Uint8Array(),
): ArrayBuffer {
	const frame = new Uint8Array(33 + payload.byteLength);
	const view = new DataView(frame.buffer);
	view.setBigUint64(0, id, true);
	view.setBigUint64(8, sequence, true);
	frame.fill(7, 16, 32);
	frame[32] = kind;
	frame.set(payload, 33);
	return frame.buffer;
}

describe("hubFetch desktop transport", () => {
	afterEach(() => {
		resetRelaySlotsForTests();
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("does not make a webview network request for a desktop hub URL", async () => {
		const webviewFetch = vi.fn(() => Promise.reject(new Error("webview network was used")));
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				return { id: 1, status: 204, statusText: "No Content", headers: [] };
			}
			return undefined;
		});
		vi.stubGlobal("fetch", webviewFetch);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});

		const response = await hubFetch("https://127.0.0.1:4242/api/health");

		expect(response.status).toBe(204);
		expect(invoke).toHaveBeenCalledWith(
			"relay_hub_request",
			expect.objectContaining({
				request: expect.objectContaining({ path: "/api/health" }),
			}),
			undefined,
		);
		expect(webviewFetch).not.toHaveBeenCalled();
	});

	it("refuses a desktop request whose URL names another hub port", async () => {
		const invoke = vi.fn(async (command: string, args?: { request?: { port?: number } }) => {
			if (command === "relay_hub_request" && args?.request?.port !== 4242) {
				throw new Error("relay request names a different hub endpoint");
			}
			return { id: "1", status: 204, statusText: "No Content", headers: [] };
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});

		await expect(hubFetch("https://127.0.0.1:9999/api/channels/dead")).rejects.toThrow(
			"different hub endpoint",
		);
		expect(invoke).toHaveBeenCalledWith(
			"relay_hub_request",
			expect.objectContaining({ request: expect.objectContaining({ port: 9999 }) }),
			undefined,
		);
	});

	it("refuses desktop hub URL userinfo instead of dropping it", async () => {
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke: vi.fn(), transformCallback: () => 1 },
		});
		await expect(hubFetch("https://user:secret@127.0.0.1:4242/api/health")).rejects.toThrow(
			"127.0.0.1",
		);
	});

	it.each([
		["HEAD", 200],
		["GET", 204],
		["GET", 205],
		["GET", 304],
	] as const)("returns a null body for %s %i", async (method, status) => {
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				return { id: 1, status, statusText: "No Content", headers: [] };
			}
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});

		const response = await hubFetch("https://127.0.0.1:4242/api/no-body", { method });

		expect(response.status).toBe(status);
		expect(response.body).toBeNull();
	});

	it("streams a large request body through bounded raw IPC frames", async () => {
		const body = new Uint8Array(256 * 1024 * 3 + 17);
		for (let index = 0; index < body.length; index++) body[index] = index % 251;
		const chunks: Uint8Array[] = [];
		const invoke = vi.fn(async (command: string, args?: unknown) => {
			if (command === "relay_hub_upload_start") return 33;
			if (command === "relay_hub_upload_chunk") {
				chunks.push(new Uint8Array(args as ArrayBuffer));
				return undefined;
			}
			if (command === "relay_hub_upload_finish") {
				return { id: 1, status: 204, statusText: "No Content", headers: [] };
			}
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});

		await hubFetch("https://127.0.0.1:4242/api/body", { method: "POST", body });

		expect(invoke).toHaveBeenCalledWith(
			"relay_hub_upload_start",
			expect.objectContaining({
				request: expect.not.objectContaining({ body: expect.anything() }),
			}),
			undefined,
		);
		expect(chunks).toHaveLength(4);
		expect(chunks.map((chunk) => chunk.byteLength)).toEqual([
			256 * 1024,
			256 * 1024,
			256 * 1024,
			17,
		]);
		const relayed = new Uint8Array(body.byteLength);
		let offset = 0;
		for (const chunk of chunks) {
			relayed.set(chunk, offset);
			offset += chunk.byteLength;
		}
		// toEqual walks 786 KiB element by element through vitest's generic
		// equality, which alone took over a second; the first differing offset
		// says as much when the bytes disagree.
		expect(relayed.findIndex((byte, index) => byte !== body[index])).toBe(-1);
		expect(invoke).not.toHaveBeenCalledWith("relay_hub_request", expect.anything(), undefined);
	});

	it("acknowledges an identified response frame delivered before its head", async () => {
		let channelCallback:
			| ((
					message: { index: number; message: ArrayBuffer } | { index: number; end: boolean },
			  ) => void)
			| undefined;
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				channelCallback?.({
					index: 0,
					message: responseFrame(55n, 1n, 0, new TextEncoder().encode("early")),
				});
				channelCallback?.({ index: 1, message: responseFrame(55n, 2n, 1) });
				return { id: 55, status: 200, statusText: "OK", headers: [] };
			}
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke,
				transformCallback: (callback: typeof channelCallback) => {
					channelCallback = callback;
					return 1;
				},
			},
		});

		const response = await hubFetch("https://127.0.0.1:4242/api/early");

		expect(await response.text()).toBe("early");
		await vi.waitFor(() =>
			expect(invoke).toHaveBeenCalledWith(
				"relay_hub_response_ack",
				{
					responseId: "55",
					sequence: "1",
					acknowledgementToken: "BwcHBwcHBwcHBwcHBwcHBw",
				},
				undefined,
			),
		);
		// The END frame is held to the same credit as the data before it (#219).
		await vi.waitFor(() =>
			expect(invoke).toHaveBeenCalledWith(
				"relay_hub_response_ack",
				{
					responseId: "55",
					sequence: "2",
					acknowledgementToken: "BwcHBwcHBwcHBwcHBwcHBw",
				},
				undefined,
			),
		);
	});

	it("acknowledges the ERROR frame that ends a response (#219)", async () => {
		let channelCallback: ((message: { index: number; message: ArrayBuffer }) => void) | undefined;
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				channelCallback?.({
					index: 0,
					message: responseFrame(56n, 1n, 2, new TextEncoder().encode("hub went away")),
				});
				return { id: 56, status: 200, statusText: "OK", headers: [] };
			}
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke,
				transformCallback: (callback: typeof channelCallback) => {
					channelCallback = callback;
					return 1;
				},
			},
		});

		await expect(hubFetch("https://127.0.0.1:4242/api/failing")).rejects.toThrow("hub went away");
		await vi.waitFor(() =>
			expect(invoke).toHaveBeenCalledWith(
				"relay_hub_response_ack",
				expect.objectContaining({ responseId: "56", sequence: "1" }),
				undefined,
			),
		);
	});

	it("settles a response body when its acknowledgement never arrives", async () => {
		let channelCallback:
			| ((
					message: { index: number; message: ArrayBuffer } | { index: number; end: boolean },
			  ) => void)
			| undefined;
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				return { id: 55, status: 200, statusText: "OK", headers: [] };
			}
			if (command === "relay_hub_response_ack") return new Promise<void>(() => undefined);
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke,
				transformCallback: (callback: typeof channelCallback) => {
					channelCallback = callback;
					return 1;
				},
			},
		});

		const response = await hubFetch("https://127.0.0.1:4242/api/ack-timeout");
		channelCallback?.({
			index: 0,
			message: responseFrame(55n, 1n, 0, new TextEncoder().encode("partial")),
		});
		channelCallback?.({
			index: 1,
			message: responseFrame(
				55n,
				2n,
				2,
				new TextEncoder().encode("desktop response relay acknowledgement timed out"),
			),
		});

		await expect(response.text()).rejects.toThrow("acknowledgement timed out");
	});

	it("settles a response body when its producer sends data then goes silent", async () => {
		vi.useFakeTimers();
		let channelCallback:
			| ((
					message: { index: number; message: ArrayBuffer } | { index: number; end: boolean },
			  ) => void)
			| undefined;
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				return { id: 55, status: 200, statusText: "OK", headers: [] };
			}
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke,
				transformCallback: (callback: typeof channelCallback) => {
					channelCallback = callback;
					return 1;
				},
			},
		});

		const response = await hubFetch("https://127.0.0.1:4242/api/silent-after-data");
		channelCallback?.({
			index: 0,
			message: responseFrame(55n, 1n, 0, new TextEncoder().encode("partial")),
		});
		const settled = expect(response.text()).rejects.toThrow(
			"timed out while waiting for its producer",
		);

		await vi.advanceTimersByTimeAsync(26_000);

		await settled;
		expect(invoke).toHaveBeenCalledWith(
			"relay_hub_response_cancel",
			{ responseId: "55" },
			undefined,
		);
	});

	it("rejects a protocol failure delivered before the response head without cancelling another relay", async () => {
		const invoke = vi.fn(async () => undefined);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const channel = { onmessage: null as ((frame: ArrayBuffer) => void) | null };
		const stream = responseStream(channel);

		channel.onmessage?.(responseFrame(99n, 1n, 2, new TextEncoder().encode("pre-head failure")));
		stream.setResponseId("55");

		expect(stream.failure()).toMatchObject({
			message: "hub relay response frame belongs to another relay",
		});
		await vi.waitFor(() =>
			expect(invoke).toHaveBeenCalledWith(
				"relay_hub_response_cancel",
				{ responseId: "55" },
				undefined,
			),
		);
		expect(invoke).not.toHaveBeenCalledWith(
			"relay_hub_response_cancel",
			{ responseId: "99" },
			undefined,
		);
	});

	it("rejects response frames whose sequence skips the outstanding frame", async () => {
		let channelCallback:
			| ((
					message: { index: number; message: ArrayBuffer } | { index: number; end: boolean },
			  ) => void)
			| undefined;
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_request") {
				return { id: 55, status: 200, statusText: "OK", headers: [] };
			}
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke,
				transformCallback: (callback: typeof channelCallback) => {
					channelCallback = callback;
					return 1;
				},
			},
		});

		const response = await hubFetch("https://127.0.0.1:4242/api/out-of-sequence");
		channelCallback?.({ index: 0, message: responseFrame(55n, 2n, 0, new Uint8Array([1])) });

		await expect(response.text()).rejects.toThrow("out of sequence");
	});

	it("keeps a 64-bit response relay identity exact across the JavaScript boundary", async () => {
		const invoke = vi.fn(async () => undefined);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const channel = { onmessage: null as ((frame: ArrayBuffer) => void) | null };
		const stream = responseStream(channel);
		const id = 9_007_199_254_740_993n;
		stream.setResponseId(id.toString());
		channel.onmessage?.(responseFrame(id, 1n, 0, new Uint8Array([1])));

		await vi.waitFor(() =>
			expect(invoke).toHaveBeenCalledWith(
				"relay_hub_response_ack",
				expect.objectContaining({ responseId: id.toString(), sequence: "1" }),
				undefined,
			),
		);
	});

	it("cancels a started upload when a chunk relay fails", async () => {
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_upload_start") return 33;
			if (command === "relay_hub_upload_chunk") throw new Error("IPC rejected the chunk");
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const form = new FormData();
		form.append("field", "value");

		await expect(
			hubFetch("https://127.0.0.1:4242/api/upload", { method: "POST", body: form }),
		).rejects.toThrow("IPC rejected the chunk");
		expect(invoke).toHaveBeenCalledWith("relay_hub_upload_cancel", { uploadId: "33" }, undefined);
	});

	it.each([
		["reloads the page once (#822)", false, 1],
		["not the page of a device someone disconnected (#96)", true, 0],
	])(
		"fails an upload whose chunk reached native as JSON, and %s",
		async (_, disconnected, reloads) => {
			if (disconnected) markWindowDisconnected();
			onTestFinished(resetWindowDisconnectedForTests);
			const reload = vi.fn();
			window.sessionStorage.clear();
			resetIpcFallbackForTests(reload);
			const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const invoke = vi.fn(async (command: string) => {
				if (command === "relay_hub_upload_start") return 33;
				if (command === "relay_hub_upload_chunk") {
					throw "multipart relay chunk must use Tauri raw IPC bytes";
				}
				return undefined;
			});
			Object.defineProperty(window, "__TAURI_INTERNALS__", {
				configurable: true,
				value: { invoke, transformCallback: () => 1 },
			});
			const form = new FormData();
			form.append("field", "value");

			try {
				await expect(
					hubFetch("https://127.0.0.1:4242/api/upload", { method: "POST", body: form }),
				).rejects.toThrow("must use Tauri raw IPC bytes");
				expect(invoke).toHaveBeenCalledWith(
					"relay_hub_upload_cancel",
					{ uploadId: "33" },
					undefined,
				);
				expect(reload).toHaveBeenCalledTimes(reloads);
			} finally {
				resetIpcFallbackForTests();
				window.sessionStorage.clear();
				consoleWarn.mockRestore();
			}
		},
	);

	it("cancels a body rejected on its first pull without finishing the request", async () => {
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_upload_start") return 33;
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const body = new ReadableStream<Uint8Array>({
			pull() {
				throw new Error("first body pull rejected");
			},
		});

		await expect(
			hubFetch("https://127.0.0.1:4242/api/upload", { method: "POST", body }),
		).rejects.toThrow("first body pull rejected");
		expect(invoke).toHaveBeenCalledWith("relay_hub_upload_cancel", { uploadId: "33" }, undefined);
		expect(invoke).not.toHaveBeenCalledWith(
			"relay_hub_upload_finish",
			expect.anything(),
			undefined,
		);
	});

	it("releases the body of an upload whose admission is refused (#219)", async () => {
		const invoke = vi.fn(async (command: string) => {
			if (command === "relay_hub_upload_start") throw new Error("too many active hub uploads");
			return undefined;
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel });

		await expect(
			hubFetch("https://127.0.0.1:4242/api/fonts", { method: "POST", body }),
		).rejects.toThrow("too many active hub uploads");
		await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
		expect(invoke).not.toHaveBeenCalledWith(
			"relay_hub_upload_cancel",
			expect.anything(),
			undefined,
		);
	});

	it("does not count empty body chunks as progress (#219)", async () => {
		vi.useFakeTimers();
		const invoke = vi.fn((command: string) => {
			if (command === "relay_hub_upload_start") return Promise.resolve(34);
			return Promise.resolve(undefined);
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		// A producer that yields nothing, forever, one empty chunk every ten seconds.
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				return new Promise<void>((resolve) => {
					setTimeout(() => {
						controller.enqueue(new Uint8Array());
						resolve();
					}, 10_000);
				});
			},
		});

		const pending = hubFetch("https://127.0.0.1:4242/api/empty-producer", {
			method: "POST",
			body,
		});
		const settled = expect(pending).rejects.toThrow("timed out while waiting for its producer");
		await vi.advanceTimersByTimeAsync(26_000);

		await settled;
		expect(invoke).not.toHaveBeenCalledWith(
			"relay_hub_upload_chunk",
			expect.anything(),
			expect.anything(),
		);
	});

	it("settles a stalled upload even when its producer and cancellation never resolve", async () => {
		vi.useFakeTimers();
		const invoke = vi.fn((command: string) => {
			if (command === "relay_hub_upload_start") return Promise.resolve(33);
			if (command === "relay_hub_upload_cancel") return new Promise<void>(() => undefined);
			return Promise.resolve(undefined);
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise<void>(() => undefined);
			},
			cancel() {
				return new Promise<void>(() => undefined);
			},
		});

		const pending = hubFetch("https://127.0.0.1:4242/api/stalled-upload", {
			method: "POST",
			body,
		});
		const settled = expect(pending).rejects.toThrow("timed out while waiting for its producer");
		await vi.advanceTimersByTimeAsync(26_000);

		await settled;
		expect(invoke).toHaveBeenCalledWith("relay_hub_upload_cancel", { uploadId: "33" }, undefined);
	});

	it("leaves room for the native deadline to report its diagnosis first", async () => {
		vi.useFakeTimers();
		const invoke = vi.fn((command: string) => {
			if (command === "relay_hub_upload_start") return Promise.resolve(33);
			if (command === "relay_hub_upload_cancel") return Promise.resolve();
			return Promise.resolve(undefined);
		});
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: { invoke, transformCallback: () => 1 },
		});
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise<void>((_resolve, reject) =>
					setTimeout(() => reject(new Error("native relay body deadline expired")), 25_000),
				);
			},
		});

		const pending = hubFetch("https://127.0.0.1:4242/api/deadline", { method: "POST", body });
		const settled = expect(pending).rejects.toThrow("native relay body deadline expired");
		await vi.advanceTimersByTimeAsync(25_000);
		await settled;
	});

	it("keeps browser requests on fetch", async () => {
		const browserFetch = vi.fn(async () => new Response("browser"));
		vi.stubGlobal("fetch", browserFetch);

		const response = await hubFetch("/api/health");

		expect(await response.text()).toBe("browser");
		expect(browserFetch).toHaveBeenCalledWith("/api/health", undefined);
	});
});

// ─── The renderer's share of native relays (#476) ─────────────────────────────
//
// Native admits a fixed number of relays and refuses the one past it. Every
// pane resolving its profile as it mounts asked for a dozen at once — at each
// startup with eight tabs, and at each host switch — and the refused ones left
// their panes drawn with the default profile, with nothing on screen to say so.

describe("hubFetch relay slots", () => {
	afterEach(() => {
		resetRelaySlotsForTests();
		Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
	});

	/** A native side that answers every head at once and ends each response on demand. */
	function nativeHoldingResponses() {
		const callbacks = new Map<number, (message: { index: number; message: ArrayBuffer }) => void>();
		const responses: Array<{ id: bigint; channelId: number }> = [];
		let nextCallback = 1;
		let nextResponse = 1n;
		const invoke = vi.fn(
			async (command: string, args?: { response?: { id: number } }): Promise<unknown> => {
				if (command === "relay_hub_request") {
					const id = nextResponse++;
					responses.push({ id, channelId: args?.response?.id ?? -1 });
					return { id: String(id), status: 200, statusText: "OK", headers: [] };
				}
				return undefined;
			},
		);
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke,
				transformCallback: (
					callback: (message: { index: number; message: ArrayBuffer }) => void,
				) => {
					const id = nextCallback++;
					callbacks.set(id, callback);
					return id;
				},
			},
		});
		const requests = () => invoke.mock.calls.filter(([command]) => command === "relay_hub_request");
		const end = (which: number) => {
			const response = responses[which];
			if (response === undefined) throw new Error(`no response #${which}`);
			callbacks.get(response.channelId)?.({ index: 0, message: responseFrame(response.id, 1n, 1) });
		};
		return { invoke, requests, end };
	}

	it("makes a request past the bound wait for a place, not fail", async () => {
		const native = nativeHoldingResponses();

		const all = Array.from({ length: RELAY_SLOTS + 2 }, (_, i) =>
			hubFetch(`https://127.0.0.1:4242/api/config/cascade?channel_id=${i}`),
		);

		await vi.waitFor(() => expect(native.requests()).toHaveLength(RELAY_SLOTS));
		expect(relaySlotUsage()).toEqual({ inUse: RELAY_SLOTS, waiting: 2 });

		// One response ends: its place goes to the first request waiting.
		native.end(0);
		await vi.waitFor(() => expect(native.requests()).toHaveLength(RELAY_SLOTS + 1));

		native.end(1);
		await vi.waitFor(() => expect(native.requests()).toHaveLength(RELAY_SLOTS + 2));
		for (let i = 2; i < RELAY_SLOTS + 2; i++) native.end(i);

		const responses = await Promise.all(all);
		expect(responses.every((response) => response.status === 200)).toBe(true);
		await vi.waitFor(() => expect(relaySlotUsage()).toEqual({ inUse: 0, waiting: 0 }));
	});

	it("holds a place until the response has ended, not until its head", async () => {
		const native = nativeHoldingResponses();

		const response = await hubFetch("https://127.0.0.1:4242/api/hosts");
		expect(response.status).toBe(200);
		// Native keeps the relay until the last frame is taken.
		expect(relaySlotUsage().inUse).toBe(1);

		native.end(0);
		await vi.waitFor(() => expect(relaySlotUsage().inUse).toBe(0));
	});

	it("gives the place back when native refuses the command", async () => {
		Object.defineProperty(window, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {
				invoke: vi.fn(async () => {
					throw new Error("too many active hub relays");
				}),
				transformCallback: () => 1,
			},
		});

		await expect(hubFetch("https://127.0.0.1:4242/api/hosts")).rejects.toThrow(
			"too many active hub relays",
		);
		expect(relaySlotUsage()).toEqual({ inUse: 0, waiting: 0 });
	});

	// Native's bound, which its own test holds equal to ipc-contract.json.
	it("leaves native room for the hub socket and the one replacing it", () => {
		// The WebSocket holds a relay for its whole life, and a reconnecting one
		// can hold a second while the old one tears down.
		expect(RELAY_SLOTS).toBeLessThanOrEqual(IPC_CONTRACT.maxActiveHubRelays - 2);
	});
});
