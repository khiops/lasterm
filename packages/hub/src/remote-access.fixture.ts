/**
 * Test-only: a hub with its two real listeners (#96), and how a spec talks to each: over TLS to the
 * private one, in clear to the remote one. Injected requests have no listener, so they cannot say
 * which one they came through.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { type AddressInfo, createServer as createNetServer, type Server } from "node:net";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { RawSocket } from "./raw-socket.fixture.js";
import { createServer } from "./server.fixture.js";
import type { ServerOptions } from "./server.js";
import { type DatabaseManager, openTestDatabases } from "./storage/db.js";
import { makeTempDir, removeTempDir } from "./temp-dir.fixture.js";
import { getTestTls } from "./test-tls.fixture.js";

export const PRIMARY = "a".repeat(64);
export const OWNER = "b".repeat(64);
export const ADDRESS = "https://desk.example.com";

export type Side = "private" | "remote";

/** Hold a port of 127.0.0.1, any free one by default. */
export async function holdPort(port = 0): Promise<{ port: number; free: () => Promise<void> }> {
	const holder: Server = createNetServer((socket) => socket.destroy());
	await new Promise<void>((resolve, reject) => {
		holder.once("error", reject);
		holder.listen({ host: "127.0.0.1", port }, resolve);
	});
	return {
		port: (holder.address() as AddressInfo).port,
		free: () => new Promise((resolve) => holder.close(() => resolve())),
	};
}

export async function freePort(): Promise<number> {
	const held = await holdPort();
	await held.free();
	return held.port;
}

export interface AskOptions {
	/** The bearer; the primary token by default, none with null. */
	readonly token?: string | null;
	/** Bytes are sent as they are, anything else as JSON. */
	readonly body?: unknown;
	readonly headers?: OutgoingHttpHeaders;
}

export interface Answer {
	readonly status: number;
	readonly headers: IncomingMessage["headers"];
	readonly text: string;
	readonly bytes: Buffer;
	/** The body, read as JSON. */
	// biome-ignore lint/suspicious/noExplicitAny: each test reads the shape it expects
	readonly body: any;
}

function send(
	side: Side,
	port: number,
	method: string,
	path: string,
	{ token = PRIMARY, body, headers }: AskOptions,
	answered: (response: IncomingMessage) => void,
	failed: (error: Error) => void,
): void {
	const options = {
		host: "127.0.0.1",
		port,
		method,
		path,
		agent: false as const,
		headers: {
			...(token !== null && { authorization: `Bearer ${token}` }),
			...(body !== undefined && { "content-type": "application/json" }),
			...headers,
		},
	};
	const request =
		side === "remote"
			? httpRequest(options, answered)
			: httpsRequest({ ...options, rejectUnauthorized: false }, answered);
	request.on("error", failed);
	request.end(body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body));
}

/** Ask a listener, and read its whole answer. */
export function askPort(
	side: Side,
	port: number,
	method: string,
	path: string,
	options: AskOptions = {},
): Promise<Answer> {
	return new Promise((resolve, reject) => {
		send(
			side,
			port,
			method,
			path,
			options,
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("error", reject);
				response.on("end", () => {
					const bytes = Buffer.concat(chunks);
					const text = bytes.toString();
					let body: unknown;
					try {
						body = JSON.parse(text);
					} catch {
						body = undefined;
					}
					resolve({
						status: response.statusCode ?? 0,
						headers: response.headers,
						text,
						bytes,
						body,
					});
				});
			},
			reject,
		);
	});
}

/** A download whose client stops reading once it began, so that it cannot end by itself. */
export interface StalledDownload {
	/** Read what is left: whether it arrived whole, rather than cut by the hub. */
	finish(): Promise<boolean>;
}

export function stalledDownload(
	side: Side,
	port: number,
	path: string,
	options: AskOptions = {},
): Promise<StalledDownload> {
	return new Promise((resolve, reject) => {
		send(
			side,
			port,
			"GET",
			path,
			options,
			(response) => {
				if (response.statusCode !== 200) return reject(new Error(`${response.statusCode}`));
				response.on("error", () => {});
				response.once("data", () => {
					response.pause();
					resolve({
						finish: () =>
							new Promise((over) => {
								if (response.destroyed) over(response.complete);
								response.once("close", () => over(response.complete));
								response.resume();
							}),
					});
				});
			},
			reject,
		);
	});
}

export interface TestHub {
	readonly server: FastifyInstance;
	readonly dbs: DatabaseManager;
	readonly configDir: string;
	readonly privatePort: number;
	/** The port `[access]` starts with. */
	readonly remotePort: number;
	ask(side: Side, method: string, path: string, options?: AskOptions): Promise<Answer>;
	/** Save the access, through the private listener. */
	save(access: object): Promise<Answer>;
	/** Pair a device: a code asked through one listener, given through another. */
	pair(options?: { asked?: Side; given?: Side; trust?: boolean }): Promise<string>;
	socket(side: Side): Promise<RawSocket>;
	configText(): string;
	close(): Promise<void>;
}

/** A hub on both its listeners; `config` is what its config.toml holds, the access on by default. */
export async function startTestHub(
	options: Partial<ServerOptions> & {
		config?: (port: number) => string;
		prepare?: (server: FastifyInstance) => void;
	} = {},
): Promise<TestHub> {
	const { config, prepare, ...given } = options;
	const root = makeTempDir("lasterm-remote-access-");
	const configDir = join(root, "config");
	mkdirSync(configDir);
	const remotePort = await freePort();
	const configFile = join(configDir, "config.toml");
	writeFileSync(
		configFile,
		config?.(remotePort) ??
			`[access]\nenabled = true\naddress = "${ADDRESS}"\nport = ${remotePort}\n`,
	);
	const dbs = given.dbManager ?? openTestDatabases();
	const server = await createServer({
		tls: getTestTls(),
		logger: false,
		skipShellDiscovery: true,
		authToken: PRIMARY,
		ownerToken: OWNER,
		authConfig: { tokenTtlDays: 90 },
		configDir,
		logsDir: join(configDir, "logs"),
		...given,
		dbManager: dbs,
	} as ServerOptions);
	prepare?.(server);
	await server.listen({ host: "127.0.0.1", port: 0 });
	const privatePort = (server.server.address() as AddressInfo).port;
	const portOf = (side: Side) => (side === "private" ? privatePort : remotePort);
	const sockets: RawSocket[] = [];

	const hub: TestHub = {
		server,
		dbs,
		configDir,
		privatePort,
		remotePort,
		ask: (side, method, path, asked) => askPort(side, portOf(side), method, path, asked),
		save: (access) => hub.ask("private", "PUT", "/api/access", { body: access }),
		async pair({ asked = "private", given: by = "remote", trust } = {}) {
			const code = await hub.ask(asked, "POST", "/api/pair");
			const paired = await hub.ask(by, "POST", "/api/pair/verify", {
				token: null,
				body: { code: code.body.code, ...(trust !== undefined && { trust }) },
			});
			if (paired.status !== 200) throw new Error(`not paired: ${paired.text}`);
			return paired.body.token;
		},
		async socket(side) {
			const socket = await RawSocket.open(portOf(side), side === "remote");
			sockets.push(socket);
			return socket;
		},
		configText: () => (existsSync(configFile) ? readFileSync(configFile, "utf8") : ""),
		async close() {
			for (const socket of sockets) socket.destroy();
			await server.close();
			dbs.close();
			await removeTempDir(root);
		},
	};
	return hub;
}
