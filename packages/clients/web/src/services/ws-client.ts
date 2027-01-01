import type { ProtocolMessage } from "@lasterm/shared";
import {
	decodeMessage,
	encodeMessage,
	PING_ANSWER_MS,
	PING_INTERVAL_MS,
	PING_MISS_LIMIT,
	PING_WAKE_ANSWER_MS,
} from "@lasterm/shared";
import { isTauriRuntime } from "../utils/tauri-runtime.js";
import { isTerminalReport } from "../utils/terminal-report.js";
import { renewWindowId } from "../utils/window-id.js";
import { DesktopWsClient } from "./desktop-ws-client.js";

type MessageListener = (msg: ProtocolMessage) => void;

/** Callback for client-side lifecycle events (not protocol messages). */
type LifecycleListener = () => void;

/**
 * Callback for the end of a connection. `inputInDoubt`: something was typed that
 * the hub may not have received, and nothing will send it again (#1562).
 */
type DisconnectListener = (inputInDoubt?: boolean) => void;

/** How long after something typed the hub is asked whether it got it. */
const CONFIRM_INPUT_MS = 1_000;
/** How long a retry may dial before another one takes its place. */
const DIAL_LIMIT_MS = 15_000;
/** The most the waits for an answer grow, for a hub that never had the time to give one. */
const MAX_PATIENCE = 8;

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
	onDisconnect(callback: DisconnectListener): () => void;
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
 *
 * A network can go away without closing the socket, which then looks open for as
 * long as nothing is sent. So the client asks the hub for an answer (PING), every
 * `PING_INTERVAL_MS`, after something is typed and when the page is shown again.
 * Without any message for `PING_MISS_LIMIT` waits in a row, it gives the socket up
 * and reconnects (#1562).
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
	private disconnectListeners = new Set<DisconnectListener>();
	private reconnectUrl: string | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;
	private dialTimer: ReturnType<typeof setTimeout> | null = null;
	/** Set once the hub has sent something: before it, the hub takes an AUTH only. */
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	/** The wait for an answer under way; any message ends it. */
	private answerTimer: ReturnType<typeof setTimeout> | null = null;
	/** That wait is the short one of a wake: another wake leaves it its end. */
	private waking = false;
	private missed = 0;
	/** What was left to send when the wait began: less of it since is an answer too. */
	private buffered = 0;
	/**
	 * Multiplies the waits. Doubled each time a socket is given up, until a PONG: on a link
	 * so slow that one long message takes more than the waits, the next try gets the time.
	 */
	private patience = 1;
	private confirmTimer: ReturnType<typeof setTimeout> | null = null;
	/** How many things were typed on this socket, and how many of them the hub has received. */
	private typed = 0;
	private received = 0;
	/** What `typed` was at each PING not answered yet: the hub answers in order. */
	private pings: number[] = [];

	constructor() {
		document.addEventListener("visibilitychange", () => this._wake());
		window.addEventListener("pageshow", () => this._wake());
		window.addEventListener("online", () => this._wake());
	}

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
		const inputInDoubt = this._stopWatching();
		this.ws = ws;
		if (this.reconnectUrl !== null) {
			this.dialTimer = setTimeout(() => {
				if (this.ws !== ws) return;
				ws.close();
				ended();
			}, DIAL_LIMIT_MS);
		}

		ws.onmessage = (event: MessageEvent<ArrayBuffer>) => {
			if (this.ws !== ws) return;
			this._heard();
			this.pingTimer ??= setInterval(() => this._ping(), PING_INTERVAL_MS);
			try {
				const data = new Uint8Array(event.data);
				const msg = decodeMessage(data);
				if (msg.type === "PONG") this._ponged();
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
			this._cancelDialLimit();
			this.dial = null;
			this.reconnectUrl = url;
			this.reconnectAttempt = 0;
			opened();
		};
		const ended = () => {
			if (this.dial === null) return this._dropped();
			this._cancelDialLimit();
			this.ws = null;
			this.dial = null;
			this._scheduleReconnect();
			refused(new Error(`WebSocket connection failed: ${url}`));
		};
		// A refused dial ends here too, after its error event.
		ws.onclose = (event) => {
			if (this.ws !== ws) return;
			if (event.reason === "REPLACED") renewWindowId();
			ended();
		};
		if (replaces) this._notify(this.disconnectListeners, inputInDoubt);
		return promise;
	}

	send(msg: ProtocolMessage): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			throw new Error("WebSocket not connected");
		}
		const encoded = encodeMessage(msg);
		this.ws.send(encoded);
		if (msg.type === "AUTH") {
			this._awaitAnswer(PING_ANSWER_MS);
		} else if (msg.type === "INPUT" && !isTerminalReport(msg.data)) {
			this.typed++;
			this.confirmTimer ??= setTimeout(() => {
				this.confirmTimer = null;
				this._ping();
			}, CONFIRM_INPUT_MS);
		}
	}

	/** The open socket is gone: dial again, and say so. */
	private _dropped(): void {
		const inputInDoubt = this._stopWatching();
		this.ws = null;
		// Before the listeners: one that connects cancels it.
		this._scheduleReconnect();
		this._notify(this.disconnectListeners, inputInDoubt);
	}

	/** Ask the hub for an answer, unless it would take the question for a refused AUTH. */
	private _ping(): void {
		if (!this.isConnected || this.pingTimer === null) return;
		if (this.answerTimer === null) this._awaitAnswer(PING_ANSWER_MS);
		this.pings.push(this.typed);
		this.send({ type: "PING" });
	}

	/**
	 * Wait for any message, from now on. Two waits rather than a long one: after a sleep, or
	 * in a hidden page, a timer fires late and at once, before what the network brings. The
	 * wait that follows then leaves the hub its time.
	 */
	private _awaitAnswer(waitMs: number): void {
		this._heard();
		this.buffered = this.ws?.bufferedAmount ?? 0;
		const wait = () => {
			this.answerTimer = setTimeout(() => {
				this.answerTimer = null;
				const left = this.ws?.bufferedAmount ?? 0;
				if (left < this.buffered) this.missed = 0;
				else this.missed++;
				this.buffered = left;
				if (this.missed < PING_MISS_LIMIT) {
					wait();
					this._ping();
					return;
				}
				console.warn("[WsClient] The hub stopped answering: reconnecting");
				this.patience = Math.min(this.patience * 2, MAX_PATIENCE);
				// Nobody waits for its close, which may never go through.
				this.ws?.close();
				this._dropped();
			}, waitMs * this.patience);
		};
		wait();
	}

	/** Something came from the hub: the connection works. */
	private _heard(): void {
		if (this.answerTimer !== null) clearTimeout(this.answerTimer);
		this.answerTimer = null;
		this.waking = false;
		this.missed = 0;
	}

	private _ponged(): void {
		this.patience = 1;
		this.received = this.pings.shift() ?? this.received;
	}

	/** Watch this socket no more. Whether something typed on it may be lost. */
	private _stopWatching(): boolean {
		for (const timer of [this.answerTimer, this.confirmTimer, this.pingTimer]) {
			if (timer !== null) clearTimeout(timer);
		}
		this._cancelDialLimit();
		this.answerTimer = this.confirmTimer = this.pingTimer = null;
		const inputInDoubt = this.typed > this.received;
		this.missed = this.typed = this.received = 0;
		this.waking = false;
		this.pings = [];
		return inputInDoubt;
	}

	private _cancelDialLimit(): void {
		if (this.dialTimer !== null) clearTimeout(this.dialTimer);
		this.dialTimer = null;
	}

	/** The page is shown again, or the network is back: check now, or dial the retry due. */
	private _wake(): void {
		if (document.visibilityState === "hidden") return;
		if (this.reconnectTimer !== null) {
			this._cancelReconnect();
			void this._retry();
		} else if (this.isConnected && this.pingTimer !== null && !this.waking) {
			this._awaitAnswer(PING_WAKE_ANSWER_MS);
			this.waking = true;
			this._ping();
		}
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
	onDisconnect(callback: DisconnectListener): () => void {
		this.disconnectListeners.add(callback);
		return () => {
			this.disconnectListeners.delete(callback);
		};
	}

	close(): void {
		this.reconnectUrl = null;
		this._cancelReconnect();
		this._stopWatching();
		const { ws, dial } = this;
		this.ws = null;
		this.dial = null;
		ws?.close();
		if (dial !== null) {
			dial.reject(new Error("WebSocket connection closed before it was established"));
		} else if (ws !== null) {
			this._notify(this.disconnectListeners, false);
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
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this._retry();
		}, delay);
	}

	private async _retry(): Promise<void> {
		const url = this.reconnectUrl;
		if (!url) return;
		this.reconnectAttempt++;
		this.retrying = true;
		try {
			await this._dial(url);
		} catch {
			// The end of that dial has scheduled the next retry.
			return;
		}
		if (this.retrying && this.isConnected) this._notify(this.reconnectListeners);
	}

	private _cancelReconnect(): void {
		if (this.reconnectTimer === null) return;
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
	}

	/** A listener that fails must not stop the others, nor the reconnection. */
	private _notify(listeners: Set<DisconnectListener>, inputInDoubt?: boolean): void {
		for (const listener of listeners) {
			try {
				listener(inputInDoubt);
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
