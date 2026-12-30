import * as http from "node:http";
import type { Socket } from "node:net";
import type { FastifyBaseLogger } from "fastify";
import {
	type AccessDecision,
	type AccessField,
	type AccessSettings,
	readAccess,
} from "./access-settings.js";

/**
 * The remote access (#96): a second listener on the hub's one application, for what a private
 * network or a proxy of this computer sends it. It exists only while `[access]` asks for it.
 *
 * It speaks plain HTTP, on 127.0.0.1 and the port written in the settings, never another. What
 * comes through it is told by the socket it accepted, never by an address or a header: a proxy
 * makes every request look local.
 */

/** The most connections the listener keeps at once, whatever they have sent: this computer's window has its own. */
export const REMOTE_MAX_CONNECTIONS = 256;

/** How often a port that could not be had is tried again. */
export const REMOTE_RETRY_MS = 60_000;

const REMOTE_HOST = "127.0.0.1";

/** The sockets the remote listener accepted. */
const remoteSockets = new WeakSet<object>();

/** Whether a request, or the request a WebSocket opened with, came through the remote access. */
export function isRemoteRequest(request: { readonly raw: http.IncomingMessage }): boolean {
	const { socket } = request.raw;
	return typeof socket === "object" && socket !== null && remoteSockets.has(socket);
}

/** Why the access is not open though it is on. */
export type AccessBlock =
	| {
			readonly code: "INVALID_SETTING";
			readonly field: AccessField | "access";
			readonly message: string;
	  }
	| { readonly code: "PORT_UNAVAILABLE"; readonly message: string };

export type AccessState =
	| { readonly state: "off" | "open"; readonly reason: null }
	| { readonly state: "blocked"; readonly reason: AccessBlock };

export interface RemoteAccessOptions {
	/** The private listener's HTTP server, whose routing, hooks and upgrades both listeners share. */
	readonly application: http.Server;
	readonly configDir: string;
	readonly log: FastifyBaseLogger;
}

/** What is open now. */
interface OpenListener {
	readonly server: http.Server;
	readonly sockets: Set<Socket>;
}

export class RemoteAccess {
	private settings: AccessSettings;
	private current: AccessState = { state: "off", reason: null };
	private listener: OpenListener | null = null;
	/** The last change; what an earlier one began finds itself out of date. */
	private latest = 0;
	/** The changes and tries, one at a time, in the order they were made. */
	private work: Promise<void> = Promise.resolve();
	private retry: NodeJS.Timeout | null = null;
	private stopped = false;

	constructor(private readonly options: RemoteAccessOptions) {
		this.settings = readAccess(options.configDir);
	}

	/** Do what the settings ask. Called once the private listener has its port, so that it has it first. */
	start(): Promise<void> {
		return this.apply();
	}

	/** Read the settings again, just written, and do what they ask; settles once the last change made is done. */
	async reload(): Promise<void> {
		this.settings = readAccess(this.options.configDir);
		await this.apply();
	}

	/** The settings and the state, once no change is under way. */
	async describe(): Promise<AccessSettings["shown"] & AccessState> {
		await this.settled();
		return { ...this.settings.shown, ...this.current };
	}

	/** Whether `origin` is the address the devices open, while they can. */
	acceptsOrigin(origin: string): boolean {
		const { decision } = this.settings;
		return this.current.state === "open" && decision.kind === "open" && decision.address === origin;
	}

	/**
	 * The hub stops: nothing opens any more, and what is open takes no new connection. Resolves
	 * once those it had are over, which `destroyConnections` hastens.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.latest++;
		this.cancelRetry();
		await this.settled();
		const { listener } = this;
		if (listener === null) return;
		await new Promise<void>((resolve) => listener.server.close(() => resolve()));
	}

	/** End every connection the remote listener carries, whatever it is doing. */
	destroyConnections(): void {
		for (const socket of this.listener?.sockets ?? []) socket.destroy();
	}

	private apply(): Promise<void> {
		const change = ++this.latest;
		this.cancelRetry();
		// Neither the former address nor the new one is accepted until this change has opened.
		this.current = { state: "off", reason: null };
		const { decision } = this.settings;
		this.enqueue(async () => {
			await this.closeListener();
			// A later change does its own closing and says its own state.
			if (this.isCurrent(change)) await this.follow(decision, change);
		});
		return this.settled();
	}

	private async follow(decision: AccessDecision, change: number): Promise<void> {
		if (decision.kind === "off") {
			this.current = { state: "off", reason: null };
			return;
		}
		if (decision.kind === "refused") {
			const { field, message } = decision;
			this.block({ code: "INVALID_SETTING", field, message });
			return;
		}
		await this.open(decision.port, change);
	}

	/** Try the port once; while it cannot be had, try it again later. */
	private async open(port: number, change: number): Promise<void> {
		const opened = this.createListener();
		try {
			await listen(opened.server, port);
		} catch (error) {
			if (!this.isCurrent(change)) return;
			const code = (error as NodeJS.ErrnoException).code ?? "unknown";
			this.block({
				code: "PORT_UNAVAILABLE",
				message: `Port ${port} cannot be used (${code}); another program may hold it`,
			});
			this.retry = setTimeout(() => {
				this.retry = null;
				this.enqueue(async () => {
					if (this.isCurrent(change)) await this.open(port, change);
				});
			}, REMOTE_RETRY_MS);
			this.retry.unref();
			return;
		}
		if (!this.isCurrent(change)) {
			await closeNow(opened);
			return;
		}
		this.listener = opened;
		this.current = { state: "open", reason: null };
		this.options.log.info({ port }, "remote access: open");
	}

	private block(reason: AccessBlock): void {
		const before = this.current.reason;
		this.current = { state: "blocked", reason };
		// A port still taken is not said again at each try.
		if (before?.code === reason.code && before.message === reason.message) return;
		this.options.log.warn({ reason: reason.message }, "remote access: blocked");
	}

	private async closeListener(): Promise<void> {
		const { listener } = this;
		if (listener === null) return;
		this.listener = null;
		await closeNow(listener);
		this.options.log.info("remote access: closed");
	}

	/** A server that hands its requests and upgrades to the private one's handlers. */
	private createListener(): OpenListener {
		const { application } = this.options;
		const sockets = new Set<Socket>();
		const server = http.createServer();
		server.maxConnections = REMOTE_MAX_CONNECTIONS;
		// What Fastify set on its own server: an upload's body may take as long as it takes.
		server.keepAliveTimeout = application.keepAliveTimeout;
		server.headersTimeout = application.headersTimeout;
		server.requestTimeout = application.requestTimeout;
		server.on("connection", (socket) => {
			remoteSockets.add(socket);
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
		});
		server.on("request", (request, response) => {
			application.emit("request", request, response);
		});
		server.on("upgrade", (request, socket, head) => {
			// Nobody listens for one once the hub is stopping.
			if (!application.emit("upgrade", request, socket, head)) socket.destroy();
		});
		// After it opened, too: unheard, an error of its own would stop the hub.
		server.on("error", (err) => this.options.log.debug({ err }, "remote access: listener error"));
		return { server, sockets };
	}

	private isCurrent(change: number): boolean {
		return change === this.latest && !this.stopped;
	}

	private enqueue(step: () => Promise<void>): void {
		this.work = this.work.then(step).catch((err: unknown) => {
			this.options.log.error({ err }, "remote access: a change failed");
		});
	}

	/** Resolves once nothing is queued, what was queued meanwhile included. */
	private async settled(): Promise<void> {
		let seen: Promise<void>;
		do {
			seen = this.work;
			await seen;
		} while (seen !== this.work);
	}

	private cancelRetry(): void {
		if (this.retry !== null) clearTimeout(this.retry);
		this.retry = null;
	}
}

function listen(server: http.Server, port: number): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host: REMOTE_HOST, port }, () => {
			server.off("error", reject);
			resolve();
		});
	});
}

/** Close a listener with every connection it carried; resolves once its port is free. */
function closeNow({ server, sockets }: OpenListener): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
		for (const socket of sockets) socket.destroy();
	});
}
