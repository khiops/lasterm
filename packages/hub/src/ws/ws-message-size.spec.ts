/**
 * What the hub reads on its WebSocket, by size, over a real TLS connection.
 *
 * Apart from ws-auth.spec.ts, whose sockets are injected: those have no network
 * connection whose bytes could be counted, and a client that respects the
 * protocol cannot leave a message unfinished.
 */

import type { AddressInfo } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { decodeMessage, encodeMessage, type ProtocolMessage } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SecurityFields, SecurityLog } from "../logging/security-log.js";
import { createServer } from "../server.fixture.js";
import type { DatabaseManager } from "../storage/db.js";
import { openTestDatabases } from "../storage/db.js";
import { getTestTls } from "../test-tls.fixture.js";

const TEST_TOKEN = "a".repeat(64);
const WINDOW_ID = "01HZZZZZZZZZZZZZZZZZZZZZW1";
const CHANNEL_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

const BINARY = 0x82;
const CLOSE = 0x88;
/** The first fragment of a binary message, and a later one that does not end it. */
const FRAGMENT = 0x02;
const CONTINUATION = 0x00;

/** The header of a masked client frame of `length` bytes; its mask is zero, so the payload goes as it is. */
function header(length: number, opcode = BINARY): Buffer {
	const head = Buffer.alloc(14);
	head[0] = opcode;
	head[1] = 0x80 | 127;
	head.writeBigUInt64BE(BigInt(length), 2);
	return head;
}

/** A WebSocket client that writes its frames itself, and may leave one unfinished. */
class Client {
	readonly messages: ProtocolMessage[] = [];
	/** The code of the hub's close frame; null for one without a code, undefined until one comes. */
	closeCode: number | null | undefined;
	/** The connection itself has ended. */
	dropped = false;
	private buffer = Buffer.alloc(0);

	private constructor(private readonly tls: ReturnType<typeof tlsConnect>) {
		tls.on("data", (chunk: Buffer) => this.read(chunk));
		tls.on("close", () => {
			this.dropped = true;
		});
		// The hub may drop the connection while this client still writes.
		tls.on("error", () => {});
	}

	static async open(server: FastifyInstance): Promise<Client> {
		const { port } = server.server.address() as AddressInfo;
		const tls = tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false });
		tls.write(
			`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}\r\n\r\n`,
		);
		await new Promise<void>((resolve, reject) => {
			tls.once("error", reject);
			tls.once("data", (answer: Buffer) => {
				tls.off("error", reject);
				if (answer.toString().startsWith("HTTP/1.1 101")) resolve();
				else reject(new Error(answer.toString()));
			});
		});
		return new Client(tls);
	}

	write(bytes: Uint8Array): void {
		this.tls.write(bytes);
	}

	send(message: object): void {
		const payload = encodeMessage(message as ProtocolMessage);
		this.write(header(payload.byteLength));
		this.write(payload);
	}

	types(): string[] {
		return this.messages.map((message) => message.type);
	}

	async authenticate(): Promise<void> {
		this.send({ type: "AUTH", token: TEST_TOKEN, windowId: WINDOW_ID });
		await vi.waitFor(() => expect(this.types()).toContain("AUTH_OK"));
	}

	async ping(): Promise<void> {
		const pongs = this.types().filter((type) => type === "PONG").length;
		this.send({ type: "PING" });
		await vi.waitFor(() =>
			expect(this.types().filter((type) => type === "PONG")).toHaveLength(pongs + 1),
		);
	}

	destroy(): void {
		this.tls.destroy();
	}

	private read(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= 2) {
			const short = (this.buffer[1] as number) & 0x7f;
			const start = short === 126 ? 4 : short === 127 ? 10 : 2;
			if (this.buffer.length < start) return;
			const length =
				short === 126
					? this.buffer.readUInt16BE(2)
					: short === 127
						? Number(this.buffer.readBigUInt64BE(2))
						: short;
			if (this.buffer.length < start + length) return;
			const opcode = this.buffer[0];
			const payload = this.buffer.subarray(start, start + length);
			this.buffer = this.buffer.subarray(start + length);
			if (opcode === BINARY) this.messages.push(decodeMessage(new Uint8Array(payload)));
			if (opcode === CLOSE) this.closeCode = length >= 2 ? payload.readUInt16BE(0) : null;
		}
	}
}

/** An AUTH the hub would accept but for its size: exactly `size` bytes once encoded. */
function authOfSize(size: number): object {
	const auth = (padding: number) => ({
		type: "AUTH",
		token: TEST_TOKEN,
		padding: new Uint8Array(padding),
	});
	const overhead = encodeMessage(auth(1000) as unknown as ProtocolMessage).byteLength - 1000;
	return auth(size - overhead);
}

describe("the size of the messages the hub reads", () => {
	let dbs: DatabaseManager;
	let server: FastifyInstance;
	let security: SecurityFields[];
	let clients: Client[];

	beforeEach(async () => {
		dbs = openTestDatabases();
		security = [];
		clients = [];
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
			securityLog: new SecurityLog((_msg, fields) => security.push(fields)),
		});
		await server.listen({ host: "127.0.0.1", port: 0 });
	});

	afterEach(async () => {
		for (const client of clients) client.destroy();
		await server.close();
		dbs.close();
	});

	async function open(): Promise<Client> {
		const client = await Client.open(server);
		clients.push(client);
		return client;
	}

	const failures = () => security.filter((fields) => fields.event === "auth.failure");
	const tooLarge = expect.objectContaining({ via: "ws", reason: "message_too_large" });

	// Mutation caught: a limit at or below what an AUTH may weigh, or `>=`.
	it("accepts an AUTH as a window sends it, and one of exactly 4 KiB", async () => {
		const ordinary = await open();
		await ordinary.authenticate();
		await ordinary.ping();

		const largest = await open();
		const auth = authOfSize(4096);
		expect(encodeMessage(auth as ProtocolMessage).byteLength).toBe(4096);
		largest.send(auth);
		await vi.waitFor(() => expect(largest.types()).toContain("AUTH_OK"));
		expect(failures()).toEqual([]);
	});

	// The token is the right one: a hub that decoded the message would accept it.
	// Mutation caught: decoding before the length is judged.
	it("refuses a first message over 4 KiB without reading it, and answers its other clients", async () => {
		const other = await open();
		await other.authenticate();
		const refused = await open();

		refused.send(authOfSize(4097));

		await vi.waitFor(() => expect(refused.closeCode).toBe(null));
		expect(refused.messages).toEqual([{ type: "AUTH_FAIL", message: "Message too large" }]);
		expect(failures()).toEqual([tooLarge]);
		await other.ping();
	});

	// Mutation caught: judging only messages that have arrived whole, which
	// leaves the connection open and the hub gathering.
	it.each([
		["one frame", [header(1024 * 1024), Buffer.alloc(65_536)]],
		[
			"many small fragments",
			Array.from({ length: 70 }, (_, i) =>
				Buffer.concat([header(1000, i === 0 ? FRAGMENT : CONTINUATION), Buffer.alloc(1000)]),
			),
		],
	])(
		"drops a connection that sends over 64 KiB before AUTH in %s, without waiting for the message to end",
		async (_how, writes) => {
			const other = await open();
			await other.authenticate();
			const endless = await open();

			for (const bytes of writes) endless.write(bytes);

			await vi.waitFor(() => expect(endless.dropped).toBe(true));
			expect(failures()).toEqual([tooLarge]);
			await other.ping();
		},
	);

	// Mutation caught: no longer counting once the hub has refused the socket,
	// whose close handshake this client never answers.
	it("drops a refused connection that goes on sending, and records one failure", async () => {
		const refused = await open();
		refused.send({ type: "PING" });
		await vi.waitFor(() => expect(refused.closeCode).toBe(null));
		expect(refused.dropped).toBe(false);

		refused.write(header(1024 * 1024));
		refused.write(Buffer.alloc(65_536));

		await vi.waitFor(() => expect(refused.dropped).toBe(true));
		expect(failures()).toEqual([expect.objectContaining({ reason: "not_auth_first" })]);
	});

	// As many bytes as the largest upload a Windows host takes: 200,000 files
	// with paths of 259 characters. Mutation caught: a limit after AUTH below
	// it (the agent's 10 MB, say), or the limits before AUTH still holding.
	it("reads the list of the largest upload", { timeout: 30_000 }, async () => {
		const client = await open();
		await client.authenticate();
		const start = {
			type: "TRANSFER_START",
			requestId: WINDOW_ID,
			channelId: CHANNEL_ID,
			dir: "/srv",
			items: Array.from({ length: 15_200 }, (_, i) => ({
				relPath: String(i).padStart(4096, "a"),
				kind: "file",
				size: 1,
			})),
			onConflict: "ask",
		};
		expect(encodeMessage(start as ProtocolMessage).byteLength).toBeGreaterThan(59 * 1024 * 1024);

		client.send(start);

		await vi.waitFor(() => expect(client.types()).toContain("TRANSFER_ERROR"), 20_000);
		await client.ping();
	});

	// Only the header is sent: the length it declares is enough to refuse it.
	// Mutation caught: no limit (`maxPayload: 0`), or a higher one.
	it("closes only the socket whose message is over 100 MiB", async () => {
		const other = await open();
		await other.authenticate();
		const client = await open();
		await client.authenticate();

		client.write(header(104_857_601));

		await vi.waitFor(() => expect(client.closeCode).toBe(1009));
		await other.ping();
	});
});
