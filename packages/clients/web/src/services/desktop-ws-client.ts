import type { ProtocolMessage } from "@lasterm/shared";
import { decodeMessage, encodeMessage } from "@lasterm/shared";
import {
	isRawIpcRefusal,
	rawIpcWorked,
	reloadAfterIpcFallback,
} from "../utils/tauri-ipc-fallback.js";
import type { IWsClient } from "./ws-client.js";

type MessageListener = (msg: ProtocolMessage) => void;
type LifecycleListener = () => void;
type RelayEvent = { event: "closed" | "transport_error"; message?: string | null };
type PendingRelaySend = {
	relayId: string;
	generation: number;
	payload: ArrayBuffer;
	/** Counted apart from the small messages: an upload's list, or a message over 1 MiB. */
	large: boolean;
};
type ConnectionState = "connected" | "closed" | "superseded";

/**
 * The largest message sent or received: the native relay's limit
 * (`HUB_WS_MAX_MESSAGE_BYTES` in the desktop's `lib.rs`), which is the hub's.
 */
const MAX_RELAYED_MESSAGE_BYTES = 100 * 1024 * 1024;
/**
 * Room for the burst every reconnect brings: one ATTACH per open pane, the
 * AUTH before them, and the resize each pane sends once it is attached. Two
 * was less than a three-tab window sends in a single tick, and overflowing
 * fails the transport — whose reconnect sent the same burst again.
 */
const MAX_PENDING_RELAY_SENDS = 64;
/**
 * What those sends may hold, so a bounded count cannot mean unbounded memory.
 * An upload's list, or a message larger than this, is not one of them (#1459):
 * it waits beside them, all such messages within `MAX_RELAYED_MESSAGE_BYTES`.
 */
const MAX_PENDING_RELAY_BYTES = 1024 * 1024;
const RELAY_FRAME_ENVELOPE_BYTES = 33;

/**
 * Whether this document has closed the sockets of the one it replaced.
 *
 * Module state on purpose: it lives and dies with the page. A reload leaves the
 * previous page's WebSocket relay running in native — nothing tells native the
 * page is gone — and the hub keeps that ghost attached to every terminal, so
 * the new page is never alone, never granted the write lock, and cannot type.
 */
let predecessorsClosed = false;

/**
 * Desktop implementation of IWsClient.
 *
 * The Rust shell owns the pinned WebSocket. A Channel is only a push transport,
 * so each raw frame is acknowledged after this client has consumed it; Rust does
 * not read the next hub frame until that acknowledgement returns.
 */
export class DesktopWsClient implements IWsClient {
	private relayId: string | null = null;
	private listeners = new Map<string, Set<MessageListener>>();
	private reconnectListeners = new Set<LifecycleListener>();
	private disconnectListeners = new Set<LifecycleListener>();
	private reconnectUrl: string | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;
	private connectionGeneration = 0;
	private pendingConnectionGenerations = new Set<number>();
	private connectionInvalidations = new Map<number, Exclude<ConnectionState, "connected">>();
	private pendingFrame: ArrayBuffer | RelayEvent | undefined;
	private messageParts: Uint8Array[] = [];
	private messageBytes = 0;
	private nextInboundSequence = 1n;
	private pendingSends: PendingRelaySend[] = [];
	private sendInFlight = false;

	async connect(_url: string): Promise<void> {
		const connection = await this._connect(_url);
		if (connection.state === "connected") return;
		if (connection.state === "superseded") {
			throw new Error("WebSocket connection was superseded by a newer connect");
		}
		throw new Error("WebSocket connection closed before it was established");
	}

	private async _connect(url: string): Promise<{ state: ConnectionState; generation: number }> {
		// All before the first wait: a `close()` during it supersedes this attempt too.
		this._cancelReconnect();
		this._invalidatePendingConnections("superseded");
		const generation = ++this.connectionGeneration;
		this.pendingConnectionGenerations.add(generation);
		const previousRelayId = this.relayId;
		// A new connect supersedes the old receive callback immediately. Leaving
		// the old id live until the new native dial succeeds makes a failed
		// replacement look connected even though it can no longer receive frames.
		this.relayId = null;
		this.pendingFrame = undefined;
		this._resetMessage();
		this.nextInboundSequence = 1n;
		if (previousRelayId !== null) {
			this.pendingSends = this.pendingSends.filter((send) => send.relayId !== previousRelayId);
		}

		try {
			const { Channel, invoke } = await import("@tauri-apps/api/core");
			if (previousRelayId !== null) {
				// Waited for, not fired off, though its failure stops nothing. The hub
				// counts one client per connection and hands the write lock to the first
				// one attached, so a replacement that authenticates while its predecessor
				// is still up finds the lock held by itself, one connection ago, and
				// cannot type (#465).
				await invoke("relay_hub_ws_close", { relayId: previousRelayId }).catch(() => undefined);
			}
			if (!predecessorsClosed) {
				// Before the first connect of this document, nothing native holds can
				// be ours: anything still open belongs to a page that was reloaded.
				predecessorsClosed = true;
				await invoke("relay_hub_ws_close_all").catch(() => undefined);
			}
			if (generation !== this.connectionGeneration) return this._replaced(generation);
			const stream = new Channel<ArrayBuffer | RelayEvent>((frame) => {
				if (generation !== this.connectionGeneration) return;
				this.pendingFrame = frame;
				this._drain();
			});
			const relayId = String(await invoke<string>("relay_hub_ws_connect", { stream }));
			if (generation !== this.connectionGeneration) {
				void invoke("relay_hub_ws_close", { relayId }).catch(() => undefined);
				return this._replaced(generation);
			}
			this.relayId = relayId;
			this.reconnectUrl = url;
			this.reconnectAttempt = 0;
			this._drain();
			return {
				state: this._isCurrentRelay(relayId, generation) ? "connected" : "closed",
				generation,
			};
		} catch (error) {
			// Whoever asked for it, a refused connection leaves the next retry due,
			// since it cancelled the one before. None after a first connection
			// (`reconnectUrl` is not set yet), nor for an attempt already replaced.
			if (generation === this.connectionGeneration) this._scheduleReconnect();
			throw error;
		} finally {
			this.pendingConnectionGenerations.delete(generation);
			this.connectionInvalidations.delete(generation);
		}
	}

	/** How an attempt ends once a newer one, or `close()`, has taken its place. */
	private _replaced(generation: number): { state: ConnectionState; generation: number } {
		return { state: this.connectionInvalidations.get(generation) ?? "superseded", generation };
	}

	send(msg: ProtocolMessage): void {
		const relayId = this.relayId;
		if (relayId === null) throw new Error("WebSocket not connected");
		const generation = this.connectionGeneration;
		// Encode before reserving a queue slot. Invalid work must not consume the
		// bounded capacity needed by valid protocol messages behind it.
		const payload = encodeMessage(msg).slice().buffer;
		// Work for a relay that is gone can never leave: it must not hold room a
		// live connection needs. The entry in flight is removed by identity when
		// it settles, so dropping it here is safe.
		this.pendingSends = this.pendingSends.filter((pending) =>
			this._isCurrentRelay(pending.relayId, pending.generation),
		);
		if (payload.byteLength > MAX_RELAYED_MESSAGE_BYTES) {
			this._transportFailure(
				"WebSocket relay message exceeds its bounded size",
				relayId,
				generation,
			);
			return;
		}
		const large = msg.type === "TRANSFER_START" || payload.byteLength > MAX_PENDING_RELAY_BYTES;
		if (!this._hasRoomFor(payload, large)) {
			this._transportFailure("WebSocket relay send queue is full", relayId, generation);
			return;
		}
		this.pendingSends.push({ relayId, generation, payload, large });
		void this._drainSends();
	}

	private _hasRoomFor(payload: ArrayBuffer, large: boolean): boolean {
		const alike = this.pendingSends.filter((pending) => pending.large === large);
		const bytes = alike.reduce(
			(total, pending) => total + pending.payload.byteLength,
			payload.byteLength,
		);
		if (large) return bytes <= MAX_RELAYED_MESSAGE_BYTES;
		return alike.length < MAX_PENDING_RELAY_SENDS && bytes <= MAX_PENDING_RELAY_BYTES;
	}

	on(type: string, callback: MessageListener): () => void {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)?.add(callback);
		return () => this.listeners.get(type)?.delete(callback);
	}

	onReconnect(callback: LifecycleListener): () => void {
		this.reconnectListeners.add(callback);
		return () => this.reconnectListeners.delete(callback);
	}

	onDisconnect(callback: LifecycleListener): () => void {
		this.disconnectListeners.add(callback);
		return () => this.disconnectListeners.delete(callback);
	}

	close(): void {
		this.reconnectUrl = null;
		this._invalidatePendingConnections("closed");
		this.connectionGeneration++;
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		const relayId = this.relayId;
		this.relayId = null;
		this.pendingFrame = undefined;
		this._resetMessage();
		this.pendingSends = [];
		if (relayId !== null) {
			void import("@tauri-apps/api/core")
				.then(({ invoke }) => invoke("relay_hub_ws_close", { relayId }))
				.catch(() => undefined);
			this._notify(this.disconnectListeners);
		}
	}

	get isConnected(): boolean {
		return this.relayId !== null;
	}

	private _drain(): void {
		if (this.relayId === null || this.pendingFrame === undefined) return;
		const frame = this.pendingFrame;
		this.pendingFrame = undefined;
		if (frame instanceof ArrayBuffer) {
			this._receiveChunk(frame);
		} else if (frame.event === "closed") {
			this._closed();
		} else {
			this._transportFailure(frame.message ?? "pinned hub WebSocket transport failed");
		}
	}

	private _receiveChunk(frame: ArrayBuffer): void {
		const bytes = new Uint8Array(frame);
		if (bytes.byteLength < RELAY_FRAME_ENVELOPE_BYTES) {
			this._transportFailure("invalid WebSocket relay frame");
			return;
		}
		const view = new DataView(frame);
		const relayId = view.getBigUint64(0, true).toString();
		const sequence = view.getBigUint64(8, true);
		if (relayId !== this.relayId || sequence !== this.nextInboundSequence) {
			this._transportFailure("WebSocket relay frame belongs to another relay or position");
			return;
		}
		const end = bytes[RELAY_FRAME_ENVELOPE_BYTES - 1];
		const marker = bytes[RELAY_FRAME_ENVELOPE_BYTES];
		if (end !== 0 || (marker !== 0 && marker !== 1)) {
			this._transportFailure("invalid WebSocket relay frame");
			return;
		}
		this.nextInboundSequence++;
		const acknowledgementToken = base64Url(bytes.slice(16, 32));
		const chunk = bytes.slice(RELAY_FRAME_ENVELOPE_BYTES + 1);
		this.messageBytes += chunk.byteLength;
		if (this.messageBytes > MAX_RELAYED_MESSAGE_BYTES) {
			this._transportFailure("WebSocket relay message exceeds its bounded size");
			return;
		}
		this.messageParts.push(chunk);
		if (marker === 1) {
			const message = new Uint8Array(this.messageBytes);
			let offset = 0;
			for (const part of this.messageParts) {
				message.set(part, offset);
				offset += part.byteLength;
			}
			this._resetMessage();
			try {
				this._dispatch(decodeMessage(message));
			} catch (error) {
				console.error("[DesktopWsClient] Failed to decode message:", error);
			}
		}
		this._acknowledge(relayId, sequence.toString(), acknowledgementToken);
	}

	private _acknowledge(relayId: string, sequence: string, acknowledgementToken: string): void {
		if (!this._isCurrentRelay(relayId)) return;
		const generation = this.connectionGeneration;
		void import("@tauri-apps/api/core")
			.then(({ invoke }) => invoke("relay_hub_ws_ack", { relayId, sequence, acknowledgementToken }))
			.catch((error: unknown) => this._transportFailure(String(error), relayId, generation));
	}

	private _closed(): void {
		if (this.relayId === null) return;
		this.relayId = null;
		this.pendingFrame = undefined;
		this._resetMessage();
		this.pendingSends = [];
		// Before the listeners: one that connects at once cancels this retry.
		this._scheduleReconnect();
		this._notify(this.disconnectListeners);
	}

	private _transportFailure(error: string, relayId?: string, generation?: number): void {
		if (
			this.relayId === null ||
			(relayId !== undefined && !this._isCurrentRelay(relayId, generation))
		) {
			return;
		}
		console.error("[DesktopWsClient] Transport failure:", error);
		this._dropRelay();
	}

	/**
	 * Native refused a send because its bytes reached it as JSON: Tauri's IPC
	 * fell back to postMessage for the rest of this page (#822), and every
	 * reconnect would be refused the same way. The page reloads once to get raw
	 * IPC back; if it will not, retrying is pointless, so the client stops.
	 */
	private _ipcFallback(reason: string): void {
		const reloading = reloadAfterIpcFallback(reason);
		if (!reloading) {
			console.error(
				"[DesktopWsClient] This page can no longer send raw bytes to the hub; reload the window to reconnect:",
				reason,
			);
		}
		this.reconnectUrl = null;
		this._cancelReconnect();
		if (this.relayId !== null) this._dropRelay();
	}

	/**
	 * Forget the current relay, close it natively, and say the link is down. A
	 * retry is due then, unless reconnecting was given up (`reconnectUrl`).
	 */
	private _dropRelay(): void {
		const activeRelayId = this.relayId;
		this.relayId = null;
		this.pendingFrame = undefined;
		this._resetMessage();
		this.pendingSends = [];
		if (activeRelayId !== null) {
			void import("@tauri-apps/api/core")
				.then(({ invoke }) => invoke("relay_hub_ws_close", { relayId: activeRelayId }))
				.catch((closeError: unknown) =>
					console.error("[DesktopWsClient] Failed to close relay:", closeError),
				);
		}
		this._scheduleReconnect();
		this._notify(this.disconnectListeners);
	}

	private _isCurrentRelay(relayId: string, generation = this.connectionGeneration): boolean {
		return this.relayId === relayId && this.connectionGeneration === generation;
	}

	/**
	 * Tauri commands are asynchronous even when Rust immediately accepts a
	 * message. Keep exactly one call in flight so the native input queue observes
	 * the caller's order; the bounded JS queue is the only place B may wait for A.
	 */
	private async _drainSends(): Promise<void> {
		if (this.sendInFlight) return;
		const send = this.pendingSends[0];
		if (!send) return;
		this.sendInFlight = true;
		try {
			const { invoke } = await import("@tauri-apps/api/core");
			await invoke("relay_hub_ws_send", send.payload, {
				headers: { "X-Lasterm-Ws-Id": String(send.relayId) },
			});
			rawIpcWorked();
		} catch (error) {
			// Whichever relay it was for, this refusal says no relay of this page
			// can take input any more.
			if (isRawIpcRefusal(error)) {
				this._ipcFallback(String(error));
			} else if (this._isCurrentRelay(send.relayId, send.generation)) {
				this._transportFailure(String(error), send.relayId, send.generation);
			}
		} finally {
			// `close` and a replacement connect may already have discarded this
			// entry. Remove only this completed work, never a newer relay's head.
			const index = this.pendingSends.indexOf(send);
			if (index !== -1) this.pendingSends.splice(index, 1);
			this.sendInFlight = false;
			void this._drainSends();
		}
	}

	private _scheduleReconnect(): void {
		const url = this.reconnectUrl;
		if (!url) return;
		const delays = [1000, 2000, 4000, 8000, 15000, 30000];
		const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
		const scheduledGeneration = this.connectionGeneration;
		this.reconnectTimer = setTimeout(async () => {
			this.reconnectTimer = null;
			if (scheduledGeneration !== this.connectionGeneration || this.reconnectUrl !== url) return;
			this.reconnectAttempt++;
			try {
				const connection = await this._connect(url);
				if (
					connection.state === "connected" &&
					this.reconnectUrl === url &&
					this.relayId !== null &&
					this._isCurrentRelay(this.relayId, connection.generation)
				) {
					this._notify(this.reconnectListeners);
				}
			} catch {
				// `_connect` has decided whether another retry follows.
			}
		}, delay);
	}

	private _cancelReconnect(): void {
		if (this.reconnectTimer === null) return;
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
	}

	private _invalidatePendingConnections(reason: Exclude<ConnectionState, "connected">): void {
		for (const generation of this.pendingConnectionGenerations) {
			if (!this.connectionInvalidations.has(generation)) {
				this.connectionInvalidations.set(generation, reason);
			}
		}
	}

	private _resetMessage(): void {
		this.messageParts = [];
		this.messageBytes = 0;
	}

	/** A consumer exception must not interrupt the reconnect state machine. */
	private _notify(listeners: Set<LifecycleListener>): void {
		for (const listener of listeners) {
			try {
				listener();
			} catch (error) {
				console.error("[DesktopWsClient] Lifecycle listener failed:", error);
			}
		}
	}

	private _dispatch(msg: ProtocolMessage): void {
		for (const listener of this.listeners.get(msg.type) ?? []) {
			try {
				listener(msg);
			} catch (error) {
				console.error("[DesktopWsClient] Message listener failed:", error);
			}
		}
		for (const listener of this.listeners.get("*") ?? []) {
			try {
				listener(msg);
			} catch (error) {
				console.error("[DesktopWsClient] Message listener failed:", error);
			}
		}
	}
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
