/**
 * What the hub reads on its WebSocket, by size, over a real TLS connection.
 *
 * Apart from ws-auth.spec.ts, whose sockets are injected: those have no network
 * connection whose bytes could be counted, and a client that respects the
 * protocol cannot leave a message unfinished.
 */

import type { AddressInfo } from "node:net";
import { encodeMessage, type ProtocolMessage } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SecurityFields, SecurityLog } from "../logging/security-log.js";
import { BINARY, header, PING, RawSocket } from "../raw-socket.fixture.js";
import { createServer } from "../server.fixture.js";
import type { DatabaseManager } from "../storage/db.js";
import { openTestDatabases } from "../storage/db.js";
import { getTestTls } from "../test-tls.fixture.js";

const TEST_TOKEN = "a".repeat(64);
const WINDOW_ID = "01HZZZZZZZZZZZZZZZZZZZZZW1";
const CHANNEL_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** The first fragment of a binary message, and a later one that does not end it. */
const FRAGMENT = 0x02;
const CONTINUATION = 0x00;
const LAST_FRAGMENT = 0x80;

/** A whole frame of `length` bytes that hold no message. */
function frame(length: number, opcode: number): Buffer {
	return Buffer.concat([header(length, opcode), Buffer.alloc(length, 0xc1)]);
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
	let clients: RawSocket[];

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
		try {
			await server.close();
		} finally {
			dbs.close();
		}
	});

	async function open(): Promise<RawSocket> {
		const client = await RawSocket.open((server.server.address() as AddressInfo).port);
		clients.push(client);
		return client;
	}

	const failures = () => security.filter((fields) => fields.event === "auth.failure");
	const tooLarge = expect.objectContaining({
		via: "ws",
		reason: "message_too_large",
		sourceIp: "127.0.0.1",
	});

	// Mutation caught: a limit at or below what an AUTH may weigh, or `>=`.
	it("accepts an AUTH as a window sends it, and one of exactly 4 KiB", async () => {
		const ordinary = await open();
		await ordinary.authenticate(TEST_TOKEN, WINDOW_ID);
		await ordinary.ping();

		const largest = await open();
		const auth = authOfSize(4096);
		expect(encodeMessage(auth as ProtocolMessage).byteLength).toBe(4096);
		largest.send(auth);
		await vi.waitFor(() => expect(largest.types()).toContain("AUTH_OK"));
		expect(failures()).toEqual([]);
	});

	// The first holds the right token: a hub that read it would accept it. The
	// second does not decode: a hub that tried would answer MALFORMED_MESSAGE.
	// Mutations caught: no limit; the length judged after the message is decoded;
	// each fragment judged on its own.
	it.each([
		["an AUTH", (client: RawSocket) => client.send(authOfSize(4097))],
		["no message", (client: RawSocket) => client.write(frame(4097, BINARY))],
		[
			"no message, in two fragments",
			(client: RawSocket) => {
				client.write(frame(4000, FRAGMENT));
				client.write(frame(97, LAST_FRAGMENT));
			},
		],
	])(
		"closes a socket whose first message is over 4 KiB without reading it, and answers its other clients (%s)",
		async (_what, send) => {
			const other = await open();
			await other.authenticate(TEST_TOKEN, WINDOW_ID);
			const refused = await open();

			send(refused);

			await vi.waitFor(() => expect(refused.closeCode).toBe(1009));
			expect(refused.closeReason).toBe("MESSAGE_TOO_LARGE");
			expect(refused.messages).toEqual([]);
			expect(failures()).toEqual([tooLarge]);
			await other.ping();
		},
	);

	// An unfinished message, and the ping that is answered between its fragments:
	// 65,530 bytes and 6. Mutations caught: `>=`, a limit a few bytes away, and
	// judging only messages that arrived whole, which leaves the hub gathering.
	it("lets a connection send 64 KiB before AUTH, and drops it at the next byte without an answer", async () => {
		const other = await open();
		await other.authenticate(TEST_TOKEN, WINDOW_ID);
		const endless = await open();

		endless.write(frame(30_000, FRAGMENT));
		endless.write(frame(35_514, CONTINUATION));
		endless.write(header(0, PING));
		await vi.waitFor(() => expect(endless.pongs).toBe(1));
		// The pong leaves before the bytes are counted, so a connection dropped here
		// could still look open; the hub records the refusal as it drops it.
		expect(failures()).toEqual([]);
		expect(endless.dropped).toBe(false);

		endless.write(Buffer.from([CONTINUATION]));

		await vi.waitFor(() => expect(endless.dropped).toBe(true));
		expect(endless.messages).toEqual([]);
		expect(endless.closeCode).toBeUndefined();
		expect(failures()).toEqual([tooLarge]);
		await other.ping();
	});

	// Mutation caught: counting anew at each message that ends.
	it("counts every message sent before AUTH, not only the last", async () => {
		const client = await open();
		for (let i = 0; i < 17; i++) client.write(frame(4000, BINARY));
		await vi.waitFor(() => expect(client.dropped).toBe(true));
		expect(failures()).toEqual([tooLarge]);
	});

	// Mutation caught: no longer counting once the hub has refused the socket,
	// whose close handshake this client never answers.
	it("drops a refused connection that goes on sending, and records one failure", async () => {
		const refused = await open();
		refused.send({ type: "PING" });
		await vi.waitFor(() => expect(refused.closeCode).toBeNull());
		expect(refused.dropped).toBe(false);

		refused.write(header(1024 * 1024));
		refused.write(Buffer.alloc(65_536));

		await vi.waitFor(() => expect(refused.dropped).toBe(true));
		expect(failures()).toEqual([expect.objectContaining({ reason: "not_auth_first" })]);
	});

	// As many bytes as 200,000 items with paths of 259 characters, in fewer and
	// longer ones. Mutation caught: a limit after AUTH below
	// it (the agent's 10 MB, say), or the limits before AUTH still holding.
	it("reads the list of a very large upload", { timeout: 30_000 }, async () => {
		const client = await open();
		await client.authenticate(TEST_TOKEN, WINDOW_ID);
		const start = {
			type: "TRANSFER_START",
			requestId: WINDOW_ID,
			channelId: CHANNEL_ID,
			dir: "/srv",
			items: Array.from({ length: 15_200 }, (_, i) => ({
				relPath: `${"d".repeat(249)}/`.repeat(16) + String(i).padStart(96, "f"),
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
		await other.authenticate(TEST_TOKEN, WINDOW_ID);
		const client = await open();
		// Another window: the same one would end the first by signing in (#96).
		await client.authenticate(TEST_TOKEN);

		client.write(header(104_857_601));

		await vi.waitFor(() => expect(client.closeCode).toBe(1009));
		await other.ping();
	});
});
