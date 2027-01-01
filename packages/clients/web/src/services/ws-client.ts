import type { ProtocolMessage } from "@lasterm/shared";
import { decodeMessage, encodeMessage } from "@lasterm/shared";
import { isTauriRuntime } from "../utils/tauri-runtime.js";
import { renewWindowId } from "../utils/window-id.js";
import { DesktopWsClient } from "./desktop-ws-client.js";

type MessageListener = (msg: ProtocolMessage) => void;

/** Callback for client-side lifecycle events (not protocol messages). */
type LifecycleListener = () => void;

/**
 * Public interface for WsClient — used by composables to avoid
 * Pinia reactive proxy stripping private class members.
 */
export interface IWsClient {
	connect(url: string): Promise<void>;
	send(msg: ProtocolMessage): void;
	on(type: string, callback: MessageListener): () => void;
	/** Told of a connection the client's own retry made, not of one `connect()` made. */
	onReconnect(callback: LifecycleListener): () => void;
	/** Told of every end of an open connection, `close()` included. */
	onDisconnect(callback: LifecycleListener): () => void;
	/** End the connection, and dial no more until `connect()`. */
	close(): void;
	readonly isConnected: boolean;
}

/** Selects the only client allowed for the active runtime. */
export function createWsClient(): IWsClient {
	return isTauriRuntime() ? new DesktopWsClient() : new WsClient();
}

/**
 * WebSocket client for hub communication.
 * Messages are raw MessagePack (no length-prefix framing — that is TCP-only).
 * Encoding/decoding delegates to @lasterm/shared codec (browser-safe: no Buffer).
 *
 * It uses one socket and keeps one pending retry at most, whoever asks: the hub
 * takes two sockets for two clients, and the lock of a terminal can stay with the
 * one this window no longer sends on (#1466). A socket already closing is not
 * waited for: its close can take long to go through.
 */
export class WsClient implements IWsClient {
	/** The one socket, dialing or open. An event of any other changes nothing. */
	private ws: WebSocket | null = null;
	/** The dial in flight, which every request made meanwhile shares. */
	private dial: { promise: Promise<void>; reject: (reason: Error) => void } | null = null;
	/** The dial in flight is the retry's alone: nobody called `connect()` for it. */
	private retrying = false;
	private listeners = new Map<string, Set<MessageListener>>();
	private reconnectListeners = new Set<LifecycleListener>();
	private disconnectListeners = new Set<LifecycleListener>();
	private reconnectUrl: string | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;

	async connect(url: string): Promise<void> {
		if (this.isConnected) return;
		this._cancelReconnect();
		this.retrying = false;
		await this._dial(url);
	}

	private _dial(url: string): Promise<void> {
		if (this.dial !== null) return this.dial.promise;
		// The previous socket is closing and has not said so yet: said here, once
		// this dial can be joined, so a listener that connects shares it.
		const replaces = this.ws !== null;
		const ws = new WebSocket(url);
		ws.binaryType = "arraybuffer";
		this.ws = ws;

		ws.onmessage = (event: MessageEvent<ArrayBuffer>) => {
			if (this.ws !== ws) return;
			try {
				const data = new Uint8Array(event.data);
				const msg = decodeMessage(data);
				this._dispatch(msg);
			} catch (err) {
				console.error("[WsClient] Failed to decode message:", err);
			}
		};

		let opened: () => void = () => undefined;
		let refused: (reason: Error) => void = () => undefined;
		const promise = new Promise<void>((resolve, reject) => {
			opened = resolve;
			refused = reject;
		});
		this.dial = { promise, reject: refused };
		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.dial = null;
			this.reconnectUrl = url;
			this.reconnectAttempt = 0;
			opened();
		};
		// A refused dial ends here too, after its error event.
		ws.onclose = (event) => {
			if (this.ws !== ws) return;
			if (event.reason === "REPLACED") renewWindowId();
			const wasOpen = this.dial === null;
			this.ws = null;
			this.dial = null;
			// Before the listeners: one that connects cancels it.
			this._scheduleReconnect();
			if (wasOpen) this._notify(this.disconnectListeners);
			else refused(new Error(`WebSocket connection failed: ${url}`));
		};
		if (replaces) this._notify(this.disconnectListeners);
		return promise;
	}

	send(msg: ProtocolMessage): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			throw new Error("WebSocket not connected");
		}
		const encoded = encodeMessage(msg);
		this.ws.send(encoded);
	}

	/**
	 * Subscribe to messages of a specific type.
	 * Use \"*\" to receive all messages.
	 * Returns an unsubscribe function.
	 */
	on(type: string, callback: MessageListener): () => void {
		if (!this.listeners.has(type)) {
			this.listeners.set(type, new Set());
		}
		this.listeners.get(type)?.add(callback);
		return () => {
			this.listeners.get(type)?.delete(callback);
		};
	}

	/**
	 * Subscribe to client-side reconnect events.
	 * Unlike `on()`, this is NOT a protocol message — it fires when the WS
	 * auto-reconnects after a drop, so consumers can re-authenticate / refresh.
	 * Returns an unsubscribe function.
	 */
	onReconnect(callback: LifecycleListener): () => void {
		this.reconnectListeners.add(callback);
		return () => {
			this.reconnectListeners.delete(callback);
		};
	}

	/**
	 * Subscribe to client-side disconnect events.
	 * Fires when the WS connection drops (before auto-reconnect begins).
	 * Returns an unsubscribe function.
	 */
	onDisconnect(callback: LifecycleListener): () => void {
		this.disconnectListeners.add(callback);
		return () => {
			this.disconnectListeners.delete(callback);
		};
	}

	close(): void {
		this.reconnectUrl = null;
		this._cancelReconnect();
		const { ws, dial } = this;
		this.ws = null;
		this.dial = null;
		ws?.close();
		if (dial !== null) {
			dial.reject(new Error("WebSocket connection closed before it was established"));
		} else if (ws !== null) {
			this._notify(this.disconnectListeners);
		}
	}

	get isConnected(): boolean {
		return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
	}

	private _scheduleReconnect(): void {
		const url = this.reconnectUrl;
		if (!url) return;
		this._cancelReconnect();
		const delays = [1000, 2000, 4000, 8000, 15000, 30000];
		const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
		this.reconnectTimer = setTimeout(async () => {
			this.reconnectTimer = null;
			this.reconnectAttempt++;
			this.retrying = true;
			try {
				await this._dial(url);
			} catch {
				// The socket's close has scheduled the next retry.
				return;
			}
			if (this.retrying && this.isConnected) this._notify(this.reconnectListeners);
		}, delay);
	}

	private _cancelReconnect(): void {
		if (this.reconnectTimer === null) return;
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
	}

	/** A listener that fails must not stop the others, nor the reconnection. */
	private _notify(listeners: Set<LifecycleListener>): void {
		for (const listener of listeners) {
			try {
				listener();
			} catch (error) {
				console.error("[WsClient] Lifecycle listener failed:", error);
			}
		}
	}

	private _dispatch(msg: ProtocolMessage): void {
		// Type-specific listeners
		const typeListeners = this.listeners.get(msg.type);
		if (typeListeners) {
			for (const listener of typeListeners) {
				listener(msg);
			}
		}
		// Global catch-all listeners
		const globalListeners = this.listeners.get("*");
		if (globalListeners) {
			for (const listener of globalListeners) {
				listener(msg);
			}
		}
	}
}
