import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import { isRawIpcRefusal, rawIpcWorked, reloadAfterIpcFallback } from "./tauri-ipc-fallback.js";

type RelayRequest = {
	method: string;
	path: string;
	port: number;
	headers: [string, string][];
};

type RelayHead = {
	id: string;
	status: number;
	statusText: string;
	headers: [string, string][];
};

const UPLOAD_CHUNK_BYTES = 256 * 1024;
const RELAY_FRAME_HEADER_BYTES = 33;
const RELAY_DATA_FRAME = 0;
const RELAY_END_FRAME = 1;
const RELAY_ERROR_FRAME = 2;
// Native owns the 25 s relay deadline and can report why it ended. Keep the
// renderer watchdog deliberately later so a simultaneous timer cannot replace
// that diagnosis with a generic browser-side timeout.
const HUB_RELAY_WAIT_TIMEOUT_MS = 26_000;

/**
 * How many relays this renderer holds open at once.
 *
 * Native admits eight (`MAX_ACTIVE_HUB_RELAYS` in src-tauri/src/lib.rs) and
 * refuses the ninth. The hub WebSocket holds one for as long as it lives, and a
 * socket being replaced can hold a second while the old one tears down. What
 * is left is what requests and uploads may use — and the app asks for more than
 * that in one moment: every pane resolves its profile as it mounts, so eight
 * tabs at startup or on a host switch meant a dozen relays at once, and those
 * past the bound failed. The pane then drew with the default profile, and
 * nothing on screen said why (#476).
 *
 * Refusing is right for native, which bounds threads and pipes. Work that merely
 * arrived together should wait its turn instead, so the waiting happens here.
 */
export const RELAY_SLOTS = 6;

type SlotRelease = () => void;
let slotsInUse = 0;
const slotWaiters: Array<() => void> = [];

/**
 * A place among the relays, released exactly once. A wait that outlasts the
 * relay deadline means slots are held and never given back: that fails loudly
 * rather than leaving every later request queued behind them for ever.
 */
function acquireRelaySlot(): Promise<SlotRelease> {
	return new Promise<SlotRelease>((resolve, reject) => {
		const grant = () => {
			slotsInUse++;
			let released = false;
			resolve(() => {
				if (released) return;
				released = true;
				slotsInUse--;
				slotWaiters.shift()?.();
			});
		};
		if (slotsInUse < RELAY_SLOTS) {
			grant();
			return;
		}
		const waiter = () => {
			clearTimeout(timer);
			grant();
		};
		const timer = setTimeout(() => {
			const index = slotWaiters.indexOf(waiter);
			if (index !== -1) slotWaiters.splice(index, 1);
			reject(
				new HubRelayTransportError(
					`no hub relay freed within ${HUB_RELAY_WAIT_TIMEOUT_MS} ms; ${slotsInUse} are held`,
				),
			);
		}, HUB_RELAY_WAIT_TIMEOUT_MS);
		slotWaiters.push(waiter);
	});
}

/** Relays this renderer holds right now, and requests waiting for one. */
export function relaySlotUsage(): { inUse: number; waiting: number } {
	return { inUse: slotsInUse, waiting: slotWaiters.length };
}

/**
 * For tests only: a mocked native that answers a head without ever sending the
 * frame that ends the response leaves its slot held, and the next test would
 * start with fewer places than the renderer really has.
 */
export function resetRelaySlotsForTests(): void {
	slotsInUse = 0;
	slotWaiters.length = 0;
}

type RelayFrame = {
	id: string;
	sequence: bigint;
	acknowledgementToken: string;
	kind: number;
	payload: ArrayBuffer;
};

/** Browser requests may supply a signal. The native relay enforces its own deadline. */
export type HubFetchInit = Pick<RequestInit, "method" | "headers" | "body" | "signal">;

/** A failed pinned-shell request, never an HTTP response with a synthetic status. */
export class HubRelayTransportError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HubRelayTransportError";
	}
}

/**
 * The only REST transport for hub calls.
 *
 * Browsers retain ordinary fetch semantics. In a desktop webview the command
 * sends the request from Rust, which is the process holding the hub SPKI pin.
 */
export function hubFetch(input: string | URL, init?: HubFetchInit): Promise<Response> {
	if (!isDesktopRelayRuntime()) return fetch(input, init);
	if (!isDesktopHubUrl(input)) {
		return Promise.reject(new HubRelayTransportError("desktop hub requests must target 127.0.0.1"));
	}
	return relayHubFetch(input, init);
}

async function relayHubFetch(input: string | URL, init?: HubFetchInit): Promise<Response> {
	// Fetch requires duplex when a request body is a ReadableStream.  Chromium
	// accepts neither an omitted value nor a late declaration after construction.
	const request = new Request(
		input,
		init?.body instanceof ReadableStream
			? ({ ...init, duplex: "half" } as RequestInit & { duplex: "half" })
			: init,
	);
	const endpoint = relayEndpoint(request.url);
	const relayRequest: RelayRequest = {
		method: request.method,
		path: `${endpoint.pathname}${endpoint.search}`,
		port: Number(endpoint.port || 443),
		headers: [...request.headers.entries()],
	};

	return request.body === null
		? relayRequestToResponse(relayRequest)
		: relayUploadToResponse(relayRequest, request.body);
}

function isDesktopHubUrl(input: string | URL): boolean {
	try {
		const url = new URL(input.toString(), window.location.href);
		return url.hostname === "127.0.0.1" && url.username === "" && url.password === "";
	} catch {
		return false;
	}
}

function isDesktopRelayRuntime(): boolean {
	if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return false;
	const internals = (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } })
		.__TAURI_INTERNALS__;
	return typeof internals?.invoke === "function";
}

function relayEndpoint(url: string): URL {
	const parsed = new URL(url);
	if (
		parsed.protocol !== "https:" ||
		parsed.hostname !== "127.0.0.1" ||
		parsed.username !== "" ||
		parsed.password !== ""
	) {
		throw new HubRelayTransportError("desktop hub requests must target the local hub");
	}
	return parsed;
}

async function relayRequestToResponse(request: RelayRequest): Promise<Response> {
	const { Channel, invoke } = await import("@tauri-apps/api/core");
	let release: SlotRelease | undefined;
	try {
		release = await acquireRelaySlot();
		// The slot is the response's until its stream ends: native keeps the
		// relay until the last frame has been taken, not until the head returns.
		const stream = responseStream(
			new Channel<ArrayBuffer>((frame) => {
				stream.receive(frame);
			}),
			release,
		);
		const head = await invoke<RelayHead>("relay_hub_request", {
			request,
			response: stream.channel,
		});
		stream.setResponseId(String(head.id));
		const failure = stream.failure();
		if (failure !== undefined) throw failure;
		stream.drain();
		return relayResponse(request.method, head, stream.body);
	} catch (error) {
		// A refused or failed command holds nothing natively, and a stream that
		// failed has already given its slot back; releasing is idempotent.
		release?.();
		throw relayTransportError(error);
	}
}

async function relayUploadToResponse(
	request: RelayRequest,
	body: ReadableStream<Uint8Array>,
): Promise<Response> {
	const { Channel, invoke } = await import("@tauri-apps/api/core");

	let uploadId: string | null = null;
	let release: SlotRelease | undefined;
	try {
		try {
			// Native admits an upload against the same bound as a request, and
			// holds it from start through the response its finish hands over.
			release = await acquireRelaySlot();
			uploadId = String(await invoke<string>("relay_hub_upload_start", { request }));
		} catch (error) {
			// Refused admission: no reader will ever take this body, so release its
			// producer now rather than leave it holding what it holds (#219).
			void relayWait(body.cancel(error), "hub relay request stream cancellation timed out").catch(
				(cancelError) =>
					console.error(`hub relay request stream cancellation failed: ${String(cancelError)}`),
			);
			throw error;
		}
		await sendRequestChunks(uploadId, body, invoke);

		const stream = responseStream(
			new Channel<ArrayBuffer>((frame) => {
				stream.receive(frame);
			}),
			release,
		);
		const head = await invoke<RelayHead>("relay_hub_upload_finish", {
			uploadId,
			response: stream.channel,
		});
		uploadId = null;
		stream.setResponseId(String(head.id));
		const failure = stream.failure();
		if (failure !== undefined) throw failure;
		stream.drain();
		return relayResponse(request.method, head, stream.body);
	} catch (error) {
		// Whatever failed, nothing downstream will give this slot back.
		release?.();
		throw relayTransportError(error);
	} finally {
		if (uploadId !== null) {
			// `finish` transfers and removes the slot. Every other outcome must
			// explicitly release the map entry and close the body's sender. This is
			// deliberately not awaited: a stuck IPC cancellation cannot keep the
			// caller's fetch Promise pending after its own deadline.
			cancelUpload(uploadId, invoke);
		}
	}
}

async function sendRequestChunks(
	uploadId: string,
	body: ReadableStream<Uint8Array>,
	invoke: <T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions) => Promise<T>,
): Promise<void> {
	const reader = body.getReader();
	// The producer has one deadline for its next chunk that carries bytes. An empty
	// chunk is not progress and must not restart the watchdog (#219).
	let progressDeadline = Date.now() + HUB_RELAY_WAIT_TIMEOUT_MS;
	try {
		for (;;) {
			const { done, value } = await relayWait(
				reader.read(),
				"hub relay request body timed out while waiting for its producer",
				progressDeadline - Date.now(),
			);
			if (done) return;
			if (value.byteLength === 0) continue;
			for (let offset = 0; offset < value.byteLength; offset += UPLOAD_CHUNK_BYTES) {
				// Allocate only this IPC frame: some browser streams yield views onto a
				// larger backing buffer, which must not cross the boundary wholesale.
				const payload = new Uint8Array(value.subarray(offset, offset + UPLOAD_CHUNK_BYTES));
				try {
					await relayWait(
						invoke("relay_hub_upload_chunk", payload.buffer, {
							headers: { "X-Lasterm-Upload-Id": String(uploadId) },
						}),
						"hub relay request body timed out while sending a chunk",
					);
				} catch (error) {
					// The upload fails either way. A chunk that reached native as JSON
					// also says Tauri's IPC fell back for this page (#822).
					if (isRawIpcRefusal(error)) reloadAfterIpcFallback(String(error));
					throw error;
				}
				rawIpcWorked();
			}
			progressDeadline = Date.now() + HUB_RELAY_WAIT_TIMEOUT_MS;
		}
	} catch (error) {
		// Some underlying stream sources never settle `cancel`. Start cleanup but
		// do not make the caller wait for a producer that has already timed out.
		void relayWait(reader.cancel(error), "hub relay request stream cancellation timed out").catch(
			(cancelError) =>
				console.error(`hub relay request stream cancellation failed: ${String(cancelError)}`),
		);
		throw error;
	}
}

function relayWait<T>(
	promise: Promise<T>,
	timeoutMessage: string,
	timeoutMs = HUB_RELAY_WAIT_TIMEOUT_MS,
): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	return new Promise<T>((resolve, reject) => {
		timeout = setTimeout(
			() => reject(new HubRelayTransportError(timeoutMessage)),
			Math.max(0, timeoutMs),
		);
		promise.then(resolve, reject);
	}).finally(() => {
		if (timeout !== undefined) clearTimeout(timeout);
	});
}

function cancelUpload(
	uploadId: string,
	invoke: <T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions) => Promise<T>,
): void {
	void relayWait(
		invoke("relay_hub_upload_cancel", { uploadId }),
		"hub relay cancellation timed out",
	).catch((cancelError) => console.error(`hub relay cancellation failed: ${String(cancelError)}`));
}

export function responseStream(
	channel: { onmessage: ((message: ArrayBuffer) => void) | null },
	onSettled?: () => void,
): {
	channel: typeof channel;
	body: ReadableStream<Uint8Array>;
	receive: (frame: ArrayBuffer) => void;
	setResponseId: (id: string) => void;
	drain: () => void;
	failure: () => HubRelayTransportError | undefined;
} {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const pending: RelayFrame[] = [];
	let finished = false;
	let responseId: string | null = null;
	let cancelAttempted = false;
	let expectedSequence = 1n;
	let failure: HubRelayTransportError | undefined;
	let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
	let settled = false;

	// The response is over for native once its last frame is acknowledged or
	// the relay is cancelled; only then is its relay free for another request.
	const settle = () => {
		if (settled) return;
		settled = true;
		onSettled?.();
	};

	const clearInactivityTimer = () => {
		if (inactivityTimer !== undefined) {
			clearTimeout(inactivityTimer);
			inactivityTimer = undefined;
		}
	};
	const resetInactivityTimer = () => {
		clearInactivityTimer();
		inactivityTimer = setTimeout(() => {
			fail("hub relay response timed out while waiting for its producer");
		}, HUB_RELAY_WAIT_TIMEOUT_MS);
	};

	const cancelRelay = () => {
		if (cancelAttempted || responseId === null) {
			// No relay identity yet: the command that would name one either failed,
			// holding nothing natively, or has not returned, and its caller settles.
			if (responseId === null) settle();
			return;
		}
		cancelAttempted = true;
		void import("@tauri-apps/api/core")
			.then(({ invoke }) =>
				invoke("relay_hub_response_cancel", { responseId }).catch((error) =>
					console.error(`hub relay response cancellation failed: ${String(error)}`),
				),
			)
			.finally(settle);
	};
	const fail = (message: string) => {
		if (finished) return;
		finished = true;
		clearInactivityTimer();
		cancelRelay();
		failure = new HubRelayTransportError(message);
		controller?.error(failure);
	};

	const acknowledge = (frame: RelayFrame, last = false) => {
		void import("@tauri-apps/api/core")
			.then(({ invoke }) =>
				invoke("relay_hub_response_ack", {
					responseId: frame.id,
					sequence: frame.sequence.toString(),
					acknowledgementToken: frame.acknowledgementToken,
				}),
			)
			.catch((error) => fail(`hub relay acknowledgement failed: ${String(error)}`))
			.finally(() => {
				if (last) settle();
			});
	};
	const drain = () => {
		if (controller === undefined || pending.length === 0 || finished) {
			return;
		}
		const frame = pending[0];
		if (frame === undefined) return;
		if (frame.kind === RELAY_DATA_FRAME && controller.desiredSize === 0) return;
		pending.shift();
		if (frame.kind === RELAY_DATA_FRAME) {
			controller.enqueue(new Uint8Array(frame.payload));
			acknowledge(frame);
			return;
		}
		// The last frame carries credit like the others (#219): native holds the
		// relay until it has been taken.
		if (frame.kind === RELAY_END_FRAME) {
			finished = true;
			clearInactivityTimer();
			controller.close();
			acknowledge(frame, true);
			return;
		}
		if (frame.kind === RELAY_ERROR_FRAME) {
			finished = true;
			clearInactivityTimer();
			failure = new HubRelayTransportError(new TextDecoder().decode(frame.payload));
			controller.error(failure);
			acknowledge(frame, true);
			return;
		}
		fail("hub relay sent an unknown response frame");
	};
	const receive = (frame: ArrayBuffer) => {
		let decoded: RelayFrame;
		try {
			decoded = decodeRelayFrame(frame);
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error));
			return;
		}
		if (pending.length !== 0 && responseId !== null) {
			fail("hub relay sent a response frame before its preceding frame was consumed");
			return;
		}
		if (responseId !== null && responseId !== decoded.id) {
			fail("hub relay response frame belongs to another relay");
			return;
		}
		if (decoded.sequence !== expectedSequence) {
			fail("hub relay response frame is out of sequence");
			return;
		}
		expectedSequence++;
		pending.push(decoded);
		if (responseId !== null) {
			if (decoded.kind === RELAY_END_FRAME || decoded.kind === RELAY_ERROR_FRAME) {
				clearInactivityTimer();
			} else {
				resetInactivityTimer();
			}
		}
		// A pre-head frame is not trusted to identify a relay. Native guarantees
		// only one outstanding frame, so retain it until the command returns the
		// authoritative head id; that avoids cancelling an unrelated relay.
		if (responseId !== null) drain();
	};
	channel.onmessage = receive;

	return {
		channel,
		body: new ReadableStream<Uint8Array>({
			start(nextController) {
				controller = nextController;
				drain();
			},
			pull() {
				drain();
			},
			cancel() {
				finished = true;
				clearInactivityTimer();
				cancelRelay();
			},
		}),
		receive,
		setResponseId(id: string) {
			if (responseId !== null && responseId !== id) {
				fail("hub relay response head belongs to another relay");
				return;
			}
			responseId = id;
			if (failure !== undefined) {
				cancelRelay();
				return;
			}
			if (pending.some((frame) => frame.id !== id)) {
				fail("hub relay response frame belongs to another relay");
				return;
			}
			const terminal = pending.some(
				(frame) => frame.kind === RELAY_END_FRAME || frame.kind === RELAY_ERROR_FRAME,
			);
			if (terminal) clearInactivityTimer();
			else resetInactivityTimer();
			drain();
		},
		drain,
		failure: () => failure,
	};
}

function decodeRelayFrame(frame: ArrayBuffer): RelayFrame {
	if (frame.byteLength < RELAY_FRAME_HEADER_BYTES) {
		throw new HubRelayTransportError("hub relay sent a truncated response frame");
	}
	const view = new DataView(frame);
	const id = view.getBigUint64(0, true);
	const sequence = view.getBigUint64(8, true);
	if (id < 1n || sequence < 1n) {
		throw new HubRelayTransportError("hub relay sent an invalid response frame identity");
	}
	return {
		id: id.toString(),
		sequence,
		acknowledgementToken: base64Url(new Uint8Array(frame, 16, 16)),
		kind: view.getUint8(32),
		payload: frame.slice(RELAY_FRAME_HEADER_BYTES),
	};
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function relayResponse(
	method: string,
	head: RelayHead,
	body: ReadableStream<Uint8Array>,
): Response {
	// Keep this exact Fetch null-body set aligned with packages/hub/src/cli.ts.
	const responseBody =
		method === "HEAD" || head.status === 204 || head.status === 205 || head.status === 304
			? null
			: body;
	return new Response(responseBody, {
		status: head.status,
		statusText: head.statusText,
		headers: head.headers,
	});
}

function relayTransportError(error: unknown): HubRelayTransportError {
	return new HubRelayTransportError(
		`hub relay failed: ${error instanceof Error ? error.message : String(error)}`,
	);
}
