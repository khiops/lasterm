import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	decodeMessage,
	encodeMessage,
	type ProtocolMessage,
	TRANSFER_CHUNK_MAX_BYTES,
} from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normaliseHostPath } from "../files/host-paths.js";
import { createServer } from "../server.fixture.js";
import { type DatabaseManager, openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { getTestTls } from "../test-tls.fixture.js";
import { TransferService } from "../transfers/transfer-service.js";

const PRIMARY_TOKEN = "5d".repeat(32);
const bearer = { authorization: `Bearer ${PRIMARY_TOKEN}` };
const CHANNEL = "01K833CHAN0000000000000001";

type InjectedSocket = Awaited<ReturnType<FastifyInstance["injectWS"]>>;

interface Hub {
	server: FastifyInstance;
	readonly dbs: DatabaseManager;
	root: string;
	dest: string;
	sockets: InjectedSocket[];
}

let hub: Hub | null = null;

afterEach(async () => {
	if (hub === null) return;
	for (const socket of hub.sockets.splice(0)) socket.terminate();
	await hub.server.close();
	hub.dbs.close();
	await removeTempDir(hub.root);
	hub = null;
});

/** A hub on `dbs`, its configuration in `root`. */
async function serverOn(
	root: string,
	dbs: DatabaseManager,
	authenticated = true,
): Promise<FastifyInstance> {
	const server = await createServer({
		tls: getTestTls(),
		logger: false,
		dbManager: dbs,
		skipShellDiscovery: true,
		...(authenticated ? { authToken: PRIMARY_TOKEN } : {}),
		authConfig: { tokenTtlDays: 90 },
		configDir: join(root, "config"),
	});
	await server.ready();
	return server;
}

/** Stop the hub, its windows with it, and start another on the same meta.db (#860). */
async function restartHub(h: Hub): Promise<void> {
	for (const socket of h.sockets.splice(0)) socket.terminate();
	await h.server.close();
	h.server = await serverOn(h.root, h.dbs);
}

/** A hub with a terminal on its local host, and `config` as its config.toml. */
async function startHub(config = "", authenticated = true): Promise<Hub> {
	const root = makeTempDir("lasterm-transfer-route-");
	const configDir = join(root, "config");
	const destination = join(root, "dest");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(configDir);
	mkdirSync(destination);
	writeFileSync(join(configDir, "config.toml"), config);
	const dbs = openTestDatabases();
	const server = await serverOn(root, dbs, authenticated);
	const dal = new MetaDAL(dbs.meta);
	const [local] = dal.listLocalHosts();
	if (!local) throw new Error("the hub made no local host");
	dal.createSession({ id: "01K833SESS0000000000000001", hostId: local.id, status: "active" });
	dal.createChannel({ id: CHANNEL, sessionId: "01K833SESS0000000000000001", status: "live" });
	const dest = normaliseHostPath(destination, process.platform === "win32" ? "windows" : "posix");
	if (!dest.ok) throw new Error(dest.reason);
	hub = { server, dbs, root, dest: dest.path, sockets: [] };
	return hub;
}

/** A window: an authenticated socket, its id, and what it heard. */
async function window(
	h: Hub,
): Promise<{ id: string; socket: InjectedSocket; seen: ProtocolMessage[] }> {
	const socket = await h.server.injectWS("/ws", {
		socket: { remoteAddress: "127.0.0.1" },
	} as never);
	h.sockets.push(socket);
	const seen: ProtocolMessage[] = [];
	socket.on("message", (data: unknown) => seen.push(decodeMessage(new Uint8Array(data as Buffer))));
	socket.send(encodeMessage({ type: "AUTH", token: PRIMARY_TOKEN }));
	await vi.waitFor(() => expect(seen.some((message) => message.type === "AUTH_OK")).toBe(true));
	const ok = seen.find((message) => message.type === "AUTH_OK") as { clientId: string };
	return { id: ok.clientId, socket, seen };
}

function send(socket: InjectedSocket, message: Record<string, unknown>): void {
	socket.send(encodeMessage(message as unknown as ProtocolMessage));
}

async function heard(
	seen: ProtocolMessage[],
	match: (message: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
	return vi.waitFor(
		() => {
			const found = (seen as unknown as Record<string, unknown>[]).find(match);
			expect(found).toBeDefined();
			return found as Record<string, unknown>;
		},
		{ timeout: 10_000 },
	);
}

function put(
	h: Hub,
	transferId: string,
	item: number,
	offset: number,
	body: Buffer,
	clientId?: string,
) {
	return h.server.inject({
		method: "PUT",
		url: `/api/transfers/${transferId}/items/${item}?offset=${offset}`,
		headers: {
			...bearer,
			"content-type": "application/octet-stream",
			...(clientId !== undefined ? { "x-lasterm-client-id": clientId } : {}),
		},
		payload: body,
	});
}

/** Ask which upload a drop would go on with. */
function wouldJoin(h: Hub, payload: Record<string, unknown>) {
	return h.server.inject({
		method: "POST",
		url: "/api/transfers/would-join",
		headers: bearer,
		payload,
	});
}

describe("uploads over the hub's WebSocket and REST routes (#833)", () => {
	it("need no setting, and pay no heed to the [experimental] file_transfer = false of an older config.toml", async () => {
		const h = await startHub("[experimental]\nfile_transfer = false\n");
		const writer = await window(h);
		send(writer.socket, {
			type: "TRANSFER_START",
			requestId: "r1",
			channelId: CHANNEL,
			dir: h.dest,
			items: [{ relPath: "x", kind: "file", size: 1 }],
			onConflict: "ask",
		});
		expect(await heard(writer.seen, (m) => m.type === "TRANSFER_ACCEPTED")).toMatchObject({
			requestId: "r1",
		});
		const listed = await h.server.inject({
			method: "GET",
			url: `/api/transfers?channel_id=${CHANNEL}`,
			headers: bearer,
		});
		expect(listed.statusCode).toBe(200);
		expect(listed.json().transfers).toHaveLength(1);
	});

	it("survive a hub restart: the next hub lists the upload interrupted, and a window resumes it where the host's bytes end (#860)", async () => {
		const h = await startHub();
		const writer = await window(h);
		const data = Buffer.alloc(2_500_000);
		for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
		send(writer.socket, {
			type: "TRANSFER_START",
			requestId: "r9",
			channelId: CHANNEL,
			dir: h.dest,
			items: [{ relPath: "big.bin", kind: "file", size: data.length }],
			onConflict: "ask",
		});
		const accepted = await heard(writer.seen, (m) => m.type === "TRANSFER_ACCEPTED");
		const transferId = accepted.transferId as string;
		await heard(
			writer.seen,
			(m) =>
				m.type === "TRANSFER_PROGRESS" &&
				(m.items as { state: string }[]).some((item) => item.state === "sending"),
		);
		const chunk = 1024 * 1024;
		expect((await put(h, transferId, 0, 0, data.subarray(0, chunk), writer.id)).statusCode).toBe(
			200,
		);

		await restartHub(h);
		const again = await window(h);
		const sync = await heard(again.seen, (m) => m.type === "STATE_SYNC");
		expect(sync.transfers).toEqual([
			expect.objectContaining({
				transferId,
				channelId: CHANNEL,
				dir: h.dest,
				state: "interrupted",
				totals: expect.objectContaining({ files: 1, acked: chunk }),
				// Listed for the window's own credential: it holds the files (#837).
				fromThisDevice: true,
			}),
		]);
		const listed = await h.server.inject({ method: "GET", url: "/api/transfers", headers: bearer });
		expect(listed.json()).toEqual({
			transfers: [
				expect.objectContaining({
					transfer_id: transferId,
					state: "interrupted",
					from_this_device: true,
				}),
			],
		});
		const described = await h.server.inject({
			method: "GET",
			url: `/api/transfers/${transferId}`,
			headers: bearer,
		});
		expect(described.json()).toMatchObject({ transfer_id: transferId, from_this_device: true });

		const drop = {
			channel_id: CHANNEL,
			dir: h.dest,
			items: [{ rel_path: "big.bin", kind: "file", size: data.length }],
		};
		expect((await wouldJoin(h, drop)).json()).toEqual({
			upload: { transfer_id: transferId, dir: h.dest, here: true },
		});
		// Dropped elsewhere: that upload, in its own folder.
		const elsewhere = { ...drop, dir: `${h.dest}/elsewhere` };
		expect((await wouldJoin(h, elsewhere)).json()).toEqual({
			upload: { transfer_id: transferId, dir: h.dest, here: false },
		});
		for (const other of [
			{ rel_path: "big.bin", kind: "file", size: 1 },
			{ rel_path: "big.bin", kind: "file", size: data.length, mtime: 1_700_000_000_000 },
			{ rel_path: "other.bin", kind: "file", size: data.length },
		]) {
			expect((await wouldJoin(h, { ...drop, items: [other] })).json()).toEqual({ upload: null });
		}
		for (const wrong of [
			{ ...drop, channel_id: "x" },
			{ ...drop, dir: "" },
			{ ...drop, items: "x" },
		]) {
			const refused = await wouldJoin(h, wrong);
			expect(refused.statusCode).toBe(400);
			expect(refused.json().error.code).toBe("VALIDATION_ERROR");
		}

		send(again.socket, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		await heard(
			again.seen,
			(m) => m.type === "TRANSFER_STATE" && m.transferId === transferId && m.state === "running",
		);
		const sending = await heard(
			again.seen,
			(m) =>
				m.type === "TRANSFER_PROGRESS" &&
				(m.items as { state: string }[]).some((item) => item.state === "sending"),
		);
		expect((sending.items as { acked: number }[])[0]?.acked).toBe(chunk);
		for (let at = chunk; at < data.length; at += chunk) {
			const answer = await put(h, transferId, 0, at, data.subarray(at, at + chunk), again.id);
			expect(answer.statusCode).toBe(200);
		}
		await heard(again.seen, (m) => m.type === "TRANSFER_DONE");
		expect(readFileSync(join(h.root, "dest", "big.bin"))).toEqual(data);
	});

	it("start over the socket, take each chunk over REST once the host holds it, and say it to every window", async () => {
		const h = await startHub();
		const writer = await window(h);
		const reader = await window(h);
		const data = Buffer.alloc(2_500_000, 7);
		send(writer.socket, {
			type: "TRANSFER_START",
			requestId: "r2",
			channelId: CHANNEL,
			dir: h.dest,
			items: [
				{ relPath: "sub", kind: "dir" },
				{ relPath: "sub/data.bin", kind: "file", size: data.length, mtime: 1_700_000_000_000 },
			],
			onConflict: "ask",
		});
		const accepted = await heard(writer.seen, (m) => m.type === "TRANSFER_ACCEPTED");
		expect(accepted).toMatchObject({
			requestId: "r2",
			channelId: CHANNEL,
			dir: h.dest,
			joined: false,
			items: [
				{ itemId: 0, state: "queued" },
				{ itemId: 1, state: "queued" },
			],
		});
		const transferId = accepted.transferId as string;
		await heard(
			writer.seen,
			(m) =>
				m.type === "TRANSFER_PROGRESS" &&
				(m.items as { itemId: number; state: string }[]).some(
					(i) => i.itemId === 1 && i.state === "sending",
				),
		);

		// Only the window that started it sends its bytes, from where the host's end.
		expect((await put(h, transferId, 1, 0, data.subarray(0, 10), reader.id)).statusCode).toBe(403);
		expect((await put(h, transferId, 1, 0, data.subarray(0, 10))).statusCode).toBe(403);
		const ahead = await put(h, transferId, 1, 5, data.subarray(0, 10), writer.id);
		expect(ahead.statusCode).toBe(409);
		expect(ahead.json().error).toMatchObject({ code: "OFFSET_MISMATCH", acked: 0 });
		const json = await h.server.inject({
			method: "PUT",
			url: `/api/transfers/${transferId}/items/1?offset=0`,
			headers: { ...bearer, "x-lasterm-client-id": writer.id },
			payload: { not: "bytes" },
		});
		expect(json.statusCode).toBe(415);
		const tooBig = await put(
			h,
			transferId,
			1,
			0,
			Buffer.alloc(TRANSFER_CHUNK_MAX_BYTES + 1),
			writer.id,
		);
		expect(tooBig.statusCode).toBe(413);

		const chunk = 1024 * 1024;
		for (let at = 0; at < data.length; at += chunk) {
			const answer = await put(h, transferId, 1, at, data.subarray(at, at + chunk), writer.id);
			expect(answer.statusCode).toBe(200);
			expect(answer.json()).toEqual({ acked: Math.min(at + chunk, data.length) });
		}
		const done = await heard(writer.seen, (m) => m.type === "TRANSFER_DONE");
		expect(done).toMatchObject({
			transferId,
			totals: { files: 1, acked: data.length, states: { placed: 1 } },
		});
		expect(readFileSync(join(h.root, "dest", "sub", "data.bin"))).toEqual(data);

		const listed = await h.server.inject({
			method: "GET",
			url: `/api/transfers?channel_id=${CHANNEL}`,
			headers: bearer,
		});
		expect(listed.json()).toMatchObject({
			transfers: [{ transfer_id: transferId, state: "done", direction: "upload" }],
		});
		const described = await h.server.inject({
			method: "GET",
			url: `/api/transfers/${transferId}`,
			headers: bearer,
		});
		expect(described.json().items).toEqual([
			expect.objectContaining({ item_id: 0, rel_path: "sub", state: "placed", outcome: "created" }),
			expect.objectContaining({
				item_id: 1,
				rel_path: "sub/data.bin",
				size: data.length,
				mtime: 1_700_000_000_000,
				state: "placed",
				acked: data.length,
				verification: "size",
			}),
		]);
	});

	it("sends as many files at once as Settings › max concurrent says (#937)", async () => {
		const h = await startHub();
		const writer = await window(h);
		// Set the way Settings sets it: a PUT of the UI section. The default is 2.
		const set = await h.server.inject({
			method: "PUT",
			url: "/api/config/ui",
			headers: bearer,
			payload: { transfer: { maxConcurrent: 1 } },
		});
		expect(set.statusCode).toBe(200);
		send(writer.socket, {
			type: "TRANSFER_START",
			requestId: "r-limit",
			channelId: CHANNEL,
			dir: h.dest,
			items: ["a", "b", "c"].map((name) => ({
				relPath: `${name}.bin`,
				kind: "file",
				size: 10,
				mtime: 1_700_000_000_000,
			})),
			onConflict: "ask",
		});
		const accepted = await heard(writer.seen, (m) => m.type === "TRANSFER_ACCEPTED");
		const states = async (): Promise<string[]> => {
			const described = await h.server.inject({
				method: "GET",
				url: `/api/transfers/${accepted.transferId as string}`,
				headers: bearer,
			});
			return (described.json().items as { state: string }[]).map((item) => item.state).sort();
		};
		await vi.waitFor(async () => expect(await states()).toContain("sending"), { timeout: 10_000 });
		// Time for a second item to start if the limit let it (the default is 2).
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(await states()).toEqual(["queued", "queued", "sending"]);
	});

	it.each([
		{ how: "its connection dropped", restart: false },
		{ how: "the hub restarted", restart: true },
	])(
		"leave a cancelled file cancelled when the window joins again by itself after $how, and send it when a person drops the tree again (#1462)",
		async ({ restart }) => {
			const h = await startHub();
			// No part of one is like another: bytes from the wrong file or place would show.
			const data = Buffer.concat([Buffer.alloc(1024 * 1024, 7), Buffer.from("the end of big")]);
			const unwanted = Buffer.from("later");
			const start = {
				type: "TRANSFER_START",
				channelId: CHANNEL,
				dir: h.dest,
				items: [
					{ relPath: "big.bin", kind: "file", size: data.length },
					{ relPath: "unwanted.txt", kind: "file", size: unwanted.length },
				],
				onConflict: "ask",
			};
			const states = async (transferId: string) => {
				const described = await h.server.inject({
					method: "GET",
					url: `/api/transfers/${transferId}`,
					headers: bearer,
				});
				return (described.json().items as { state: string }[]).map((item) => item.state);
			};
			const first = await window(h);
			send(first.socket, { ...start, requestId: "r1" });
			const { transferId } = (await heard(first.seen, (m) => m.type === "TRANSFER_ACCEPTED")) as {
				transferId: string;
			};
			await vi.waitFor(async () => expect((await states(transferId))[0]).toBe("sending"));
			const chunk = 1024 * 1024;
			const sent = await put(h, transferId, 0, 0, data.subarray(0, chunk), first.id);
			expect(sent.statusCode).toBe(200);
			send(first.socket, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
			await vi.waitFor(async () =>
				expect(await states(transferId)).toEqual(["sending", "cancelled"]),
			);
			if (restart) await restartHub(h);
			else first.socket.terminate();
			await vi.waitFor(async () =>
				expect(await states(transferId)).toEqual(["interrupted", "cancelled"]),
			);

			const back = await window(h);
			send(back.socket, { ...start, requestId: "r2", rejoin: transferId });
			expect(await heard(back.seen, (m) => m.type === "TRANSFER_ACCEPTED")).toMatchObject({
				transferId,
				joined: true,
				items: [
					{ itemId: 0, state: "queued" },
					{ itemId: 1, state: "cancelled" },
				],
			});
			await vi.waitFor(async () =>
				expect(await states(transferId)).toEqual(["sending", "cancelled"]),
			);
			// The hub takes this window's bytes, from where the first one's end.
			const more = await put(h, transferId, 0, chunk, data.subarray(chunk, chunk + 4), back.id);
			expect([more.statusCode, more.json()]).toEqual([200, { acked: chunk + 4 }]);
			back.socket.terminate();
			await vi.waitFor(async () =>
				expect(await states(transferId)).toEqual(["interrupted", "cancelled"]),
			);

			const dropped = await window(h);
			send(dropped.socket, { ...start, requestId: "r3" });
			expect(await heard(dropped.seen, (m) => m.type === "TRANSFER_ACCEPTED")).toMatchObject({
				transferId,
				joined: true,
				items: [
					{ itemId: 0, state: "queued" },
					{ itemId: 1, state: "queued" },
				],
			});
			await vi.waitFor(async () =>
				expect(await states(transferId)).toEqual(["sending", "sending"]),
			);
			const rest = await put(h, transferId, 0, chunk + 4, data.subarray(chunk + 4), dropped.id);
			expect(rest.statusCode).toBe(200);
			expect((await put(h, transferId, 1, 0, unwanted, dropped.id)).statusCode).toBe(200);
			await heard(dropped.seen, (m) => m.type === "TRANSFER_DONE");
			expect(await states(transferId)).toEqual(["placed", "placed"]);
			expect(readFileSync(join(h.root, "dest", "big.bin"))).toEqual(data);
			expect(readFileSync(join(h.root, "dest", "unwanted.txt"))).toEqual(unwanted);
		},
	);

	it("refuse a start from a window that does not hold the write lock", async () => {
		const h = await startHub();
		const writer = await window(h);
		const reader = await window(h);
		// Not attached, it hears no WRITE_LOCK: the PONG says its claim was handled.
		send(writer.socket, { type: "WRITE_CLAIM", channelId: CHANNEL });
		send(writer.socket, { type: "PING" });
		await heard(writer.seen, (m) => m.type === "PONG");
		send(reader.socket, {
			type: "TRANSFER_START",
			requestId: "r3",
			channelId: CHANNEL,
			dir: h.dest,
			items: [{ relPath: "x", kind: "file", size: 1 }],
			onConflict: "ask",
		});
		expect(await heard(reader.seen, (m) => m.type === "TRANSFER_ERROR")).toMatchObject({
			requestId: "r3",
			code: "WRITE_LOCK_DENIED",
		});
	});

	it("keep to the terminal they belong to: a drop on another terminal joins one only from a window that may type there", async () => {
		const h = await startHub();
		const other = "01K833CHAN0000000000000002";
		new MetaDAL(h.dbs.meta).createChannel({
			id: other,
			sessionId: "01K833SESS0000000000000001",
			status: "live",
		});
		/** The hub acted on `type`: it answers in order. */
		const lock = async (
			from: Awaited<ReturnType<typeof window>>,
			type: "WRITE_CLAIM" | "WRITE_RELEASE",
			channelId: string,
		) => {
			const pongs = () => from.seen.filter((m) => m.type === "PONG").length;
			const before = pongs();
			send(from.socket, { type, channelId });
			send(from.socket, { type: "PING" });
			await vi.waitFor(() => expect(pongs()).toBeGreaterThan(before));
		};
		const drop = (requestId: string, channelId: string) => ({
			type: "TRANSFER_START",
			requestId,
			channelId,
			dir: h.dest,
			items: [
				{ relPath: "sub", kind: "dir" },
				{ relPath: "sub/x", kind: "file", size: 1 },
			],
			onConflict: "ask",
		});
		// Left with its folder not made: a file had its name.
		writeFileSync(join(h.root, "dest", "sub"), "in the way");
		const first = await window(h);
		send(first.socket, drop("a", CHANNEL));
		const accepted = await heard(first.seen, (m) => m.type === "TRANSFER_ACCEPTED");
		const transferId = accepted.transferId as string;
		send(first.socket, { type: "TRANSFER_CANCEL", transferId, scope: "upload" });
		await heard(first.seen, (m) => m.type === "TRANSFER_DONE");
		first.socket.terminate();
		await vi.waitFor(async () => {
			const listed = await h.server.inject({
				method: "GET",
				url: `/api/transfers?channel_id=${CHANNEL}`,
				headers: bearer,
			});
			expect(listed.json().transfers).toHaveLength(1);
		});
		rmSync(join(h.root, "dest", "sub"));

		const holder = await window(h);
		await lock(holder, "WRITE_CLAIM", CHANNEL);
		const elsewhere = await window(h);
		await lock(elsewhere, "WRITE_CLAIM", other);
		send(elsewhere.socket, drop("b", other));
		expect(await heard(elsewhere.seen, (m) => m.requestId === "b")).toMatchObject({
			type: "TRANSFER_ERROR",
			code: "WRITE_LOCK_DENIED",
		});
		// A folder is made after the answer: one made for this drop would be there by then.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(existsSync(join(h.root, "dest", "sub"))).toBe(false);

		// The window that may type there joins it, from the other terminal too.
		await lock(holder, "WRITE_RELEASE", CHANNEL);
		await lock(elsewhere, "WRITE_CLAIM", CHANNEL);
		send(elsewhere.socket, drop("c", other));
		expect(await heard(elsewhere.seen, (m) => m.requestId === "c")).toMatchObject({
			type: "TRANSFER_ACCEPTED",
			joined: true,
			transferId,
			channelId: CHANNEL,
		});
		await vi.waitFor(() => expect(existsSync(join(h.root, "dest", "sub"))).toBe(true));
	});

	it("are not named to a drop while a window's resume prepares them", async () => {
		const h = await startHub();
		const items = [{ relPath: "x", kind: "file", size: 1 }];
		const first = await window(h);
		send(first.socket, {
			type: "TRANSFER_START",
			requestId: "a",
			channelId: CHANNEL,
			dir: h.dest,
			items,
			onConflict: "ask",
		});
		const { transferId } = await heard(first.seen, (m) => m.requestId === "a");
		first.socket.terminate();
		const drop = {
			channel_id: CHANNEL,
			dir: h.dest,
			items: [{ rel_path: "x", kind: "file", size: 1 }],
		};
		const named = { upload: { transfer_id: transferId, dir: h.dest, here: true } };
		await vi.waitFor(async () => expect((await wouldJoin(h, drop)).json()).toEqual(named));

		// The resume waits at its first step, the upload being its window's meanwhile.
		const steps = TransferService.prototype as unknown as { prepare(): Promise<void> };
		let go = () => {};
		const waiting = new Promise<void>((resolve) => {
			go = resolve;
		});
		const held = vi.spyOn(steps, "prepare").mockImplementation(() => waiting);
		try {
			const second = await window(h);
			send(second.socket, { type: "TRANSFER_RESUME", transferIds: [transferId] });
			await vi.waitFor(() => expect(held).toHaveBeenCalled());
			expect((await wouldJoin(h, drop)).json()).toEqual({ upload: null });
		} finally {
			go();
			held.mockRestore();
		}
	});

	it("start from a window of a hub without authentication", async () => {
		const h = await startHub("", false);
		const socket = await h.server.injectWS("/ws", {
			socket: { remoteAddress: "127.0.0.1" },
		} as never);
		h.sockets.push(socket);
		const seen: ProtocolMessage[] = [];
		socket.on("message", (data: unknown) =>
			seen.push(decodeMessage(new Uint8Array(data as Buffer))),
		);
		send(socket, {
			type: "TRANSFER_START",
			requestId: "open",
			channelId: CHANNEL,
			dir: h.dest,
			items: [{ relPath: "x", kind: "file", size: 1 }],
			onConflict: "ask",
		});
		const accepted = await heard(seen, (m) => m.requestId === "open");
		expect(accepted.type).toBe("TRANSFER_ACCEPTED");
		const listed = await h.server.inject({ method: "GET", url: "/api/transfers" });
		expect(listed.json().transfers).toEqual([
			expect.objectContaining({ transfer_id: accepted.transferId }),
		]);
	});

	it("go to no window whose connection closed while its start was under way (#1493)", async () => {
		const h = await startHub();
		const leaving = await window(h);
		const chunkOf = (clientId: string) =>
			put(h, "01K833N0NE0000000000000001", 0, 0, Buffer.from("x"), clientId);
		// The hub knows this window: what it refuses is the upload.
		expect((await chunkOf(leaving.id)).statusCode).toBe(404);
		const start = TransferService.prototype.start;
		let ended: Promise<void> | null = null;
		const held = vi.spyOn(TransferService.prototype, "start").mockImplementation(function (
			this: TransferService,
			...args
		) {
			ended = vi
				.waitFor(async () => expect((await chunkOf(leaving.id)).statusCode).toBe(403))
				.then(() => start.apply(this, args));
			return ended;
		});
		try {
			send(leaving.socket, {
				type: "TRANSFER_START",
				requestId: "gone",
				channelId: CHANNEL,
				dir: h.dest,
				items: [{ relPath: "x", kind: "file", size: 1 }],
				onConflict: "ask",
			});
			await vi.waitFor(() => expect(ended).not.toBeNull());
			leaving.socket.terminate();
			await ended;
		} finally {
			held.mockRestore();
		}
		const listed = await h.server.inject({ method: "GET", url: "/api/transfers", headers: bearer });
		expect(listed.json()).toEqual({ transfers: [] });
	});
});
