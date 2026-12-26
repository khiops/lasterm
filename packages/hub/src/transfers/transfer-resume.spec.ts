/**
 * Uploads that survive a hub restart (#860): kept in meta.db, brought back
 * interrupted, resumed from what each host acknowledged, discarded, expired,
 * and the sweep of temporaries nobody knows.
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TransferStartItem } from "@lasterm/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileAccessError } from "../files/host-files.js";
import {
	LOCAL_BACKEND,
	sftpBackend,
	UPLOAD_BACKENDS,
	type UploadBackendKind,
	type UploadHarness,
} from "../files/upload-backends.fixture.js";
import { type DatabaseManager, openDatabases, openTestDatabases } from "../storage/db.js";
import { TransfersDAL } from "../storage/transfers-dal.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import {
	CHANNEL,
	HOST,
	itemOf,
	itemsOf,
	READER,
	received,
	refusedStart,
	type Service,
	sendFile,
	serviceOn,
	startUpload,
	WRITER,
	waitFor,
	waitState,
} from "./transfer-service.fixture.js";
import {
	ACKED_PERSIST_BYTES,
	ACKED_PERSIST_MS,
	type TransferRequester,
} from "./transfer-service.js";

const MTIME = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60_000;

function content(name: string, length = 5_000): Buffer {
	const seed = createHash("sha256").update(name).digest();
	const data = Buffer.alloc(length);
	for (let i = 0; i < length; i++) data[i] = (seed[i % seed.length] ?? 0) ^ (i & 0xff);
	return data;
}

const file = (relPath: string, data: Buffer): TransferStartItem => ({
	relPath,
	kind: "file",
	size: data.length,
	mtime: MTIME,
});
const dir = (relPath: string): TransferStartItem => ({ relPath, kind: "dir" });

/** Another window of the device that started the uploads, as after a reload or a restart. */
const AGAIN = { clientId: "01HZ0000000000000000000WR9", tokenId: WRITER.tokenId };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A host of `kind`, cleaned up after the test. */
async function hostOf(kind: UploadBackendKind): Promise<UploadHarness> {
	const h = await kind.start();
	cleanups.push(() => h.close());
	return h;
}

/** The host row the uploads' rows refer to. */
function addHost(dbs: DatabaseManager, kind: UploadBackendKind, id = HOST): void {
	const at = new Date().toISOString();
	dbs.meta
		.prepare("INSERT INTO hosts (id, type, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
		.run(id, kind.transport === "local" ? "local" : "ssh", `host-${id}`, at, at);
}

/** A transfer service keeping its uploads in `dbs`, stopped after the test. */
function keptOn(
	h: UploadHarness,
	kind: UploadBackendKind,
	dbs: DatabaseManager,
	world?: Service["world"],
): Service {
	const s = serviceOn(h, kind, { store: new TransfersDAL(dbs.meta), ...(world ? { world } : {}) });
	cleanups.push(() => s.service.shutdown());
	return s;
}

function rowOf(dbs: DatabaseManager, transferId: string, relPath: string) {
	return dbs.meta
		.prepare("SELECT * FROM transfer_items WHERE transfer_id = ? AND rel_path = ?")
		.get(transferId, relPath) as { acked_offset: number; state: string; temp_path: string | null };
}

function transferRow(dbs: DatabaseManager, transferId: string) {
	return dbs.meta.prepare("SELECT * FROM transfers WHERE id = ?").get(transferId) as
		| { state: string; reason: string | null; updated_at: string }
		| undefined;
}

/** The temporaries left in a folder of the host. */
function temporaries(h: UploadHarness, path = h.dir): string[] {
	return readdirSync(h.local(path)).filter((name) => name.endsWith(".partial"));
}

/** Do something to a file until whatever held it lets go, for 15 s at most. */
async function retrying(action: () => void): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			action();
			return;
		} catch (error) {
			if (attempt >= 150) throw error;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
}

/** Send `bytes` of a file the hub says is sending, from where its host's bytes end. */
async function sendPart(
	s: Service,
	transferId: string,
	relPath: string,
	data: Buffer,
	bytes: number,
	requester: TransferRequester = WRITER,
): Promise<void> {
	const item = await waitState(s, transferId, relPath, "sending");
	const from = item.acked ?? 0;
	for (let at = from; at < from + bytes; at += 50_000) {
		const end = Math.min(at + 50_000, from + bytes);
		await s.service.receive(requester, transferId, item.item_id, at, data.subarray(at, end));
	}
}

const RUNNING = UPLOAD_BACKENDS.filter((kind) => kind.runs);

describe.each(RUNNING)("a hub restart, over $name", (kind) => {
	it("finds its uploads interrupted; a resume cuts each temporary to what the host acknowledged, starts again a file whose temporary is missing or short, and never touches a placed file", {
		timeout: 180_000,
	}, async () => {
		const h = await hostOf(kind);
		const stateDir = makeTempDir("lasterm-transfer-restart-");
		cleanups.push(() => removeTempDir(stateDir));
		const first = openDatabases(stateDir);
		cleanups.push(async () => {
			if (first.meta.open) await first.close();
		});
		addHost(first, kind);
		const s1 = serviceOn(h, kind, { store: new TransfersDAL(first.meta) });
		cleanups.push(() => s1.service.shutdown());
		s1.world.maxConcurrent = 4;
		const data = {
			placed: content("placed"),
			partial: content("partial", 300_000),
			missing: content("missing", 200_000),
			short: content("short", 200_000),
			later: content("later"),
		};
		const { transferId } = await startUpload(s1, h.dir, [
			dir("tree"),
			dir("tree/empty"),
			file("tree/placed.txt", data.placed),
			file("tree/partial.bin", data.partial),
			file("tree/missing.bin", data.missing),
			file("tree/short.bin", data.short),
			file("later.txt", data.later),
		]);
		await sendFile(s1, transferId, "tree/placed.txt", data.placed);
		await waitState(s1, transferId, "tree/placed.txt", "placed");
		const placedPath = h.local(h.at("tree", "placed.txt"));
		const placedBefore = { mtime: statSync(placedPath).mtimeMs, bytes: readFileSync(placedPath) };
		for (const name of ["partial", "missing", "short"] as const) {
			await sendPart(s1, transferId, `tree/${name}.bin`, data[name], 100_000);
		}
		// The timed write: what each host acknowledged reaches meta.db.
		await waitFor(() => {
			for (const name of ["partial", "missing", "short"]) {
				expect(rowOf(first, transferId, `tree/${name}.bin`).acked_offset).toBe(100_000);
			}
		}, ACKED_PERSIST_MS * 3);
		// More of one, which meta.db does not hold yet when the hub dies.
		await sendPart(s1, transferId, "tree/partial.bin", data.partial, 100_000);
		expect(rowOf(first, transferId, "tree/partial.bin").acked_offset).toBe(100_000);
		const partialTemp = rowOf(first, transferId, "tree/partial.bin").temp_path as string;
		// Over SSH commands a chunk is answered once the connection took it: the host catches up.
		await waitFor(() => expect(statSync(h.local(partialTemp)).size).toBe(200_000));
		const temps = {
			missing: rowOf(first, transferId, "tree/missing.bin").temp_path as string,
			short: rowOf(first, transferId, "tree/short.bin").temp_path as string,
		};
		// Killed: nothing more reaches meta.db, and its writes on the host stop. meta.db
		// closes in this turn, before shutdown(), as a kill would leave it: close() waits
		// for the spool's checkpoint worker before closing either database, and a timer
		// could persist the acknowledgements meanwhile.
		first.meta.close();
		const closed = first.close();
		s1.service.shutdown();
		await closed;

		// Meanwhile, on the host: one temporary went, another was cut short. A
		// command of the hub that died may hold them a moment longer.
		await retrying(() => rmSync(h.local(temps.missing)));
		await retrying(() => truncateSync(h.local(temps.short), 50_000));
		const second = openDatabases(stateDir);
		cleanups.push(() => second.close());

		const s2 = keptOn(h, kind, second);
		s2.world.maxConcurrent = 4;
		s2.service.restore();
		expect(s2.service.listFor()).toEqual([
			expect.objectContaining({
				transfer_id: transferId,
				channel_id: CHANNEL,
				state: "interrupted",
			}),
		]);
		expect(s2.service.interruptedUploads()).toEqual([
			expect.objectContaining({ transferId, state: "interrupted", dir: h.dir }),
		]);
		expect(transferRow(second, transferId)?.state).toBe("interrupted");
		expect(itemOf(s2, transferId, "tree/partial.bin")).toMatchObject({
			state: "interrupted",
			acked: 100_000,
		});
		expect(itemOf(s2, transferId, "tree/placed.txt").state).toBe("placed");
		// Nothing reaches the host by itself after a restart.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(statSync(h.local(partialTemp)).size).toBe(200_000);
		expect(s2.world.opened.size).toBe(0);

		await s2.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		// Cut to the prefix the host acknowledged, before any byte moves.
		expect(statSync(h.local(partialTemp)).size).toBe(100_000);
		const partial = await waitState(s2, transferId, "tree/partial.bin", "sending");
		expect(partial.acked).toBe(100_000);
		expect(itemOf(s2, transferId, "tree/missing.bin").acked).toBe(0);
		expect(itemOf(s2, transferId, "tree/short.bin").acked).toBe(0);
		await waitFor(() =>
			expect(received(s2.world, AGAIN.clientId, "TRANSFER_STATE")).toContainEqual(
				expect.objectContaining({ transferId, state: "running" }),
			),
		);

		for (const name of ["partial", "missing", "short"] as const) {
			await sendFile(s2, transferId, `tree/${name}.bin`, data[name], 64 * 1024, AGAIN);
		}
		await sendFile(s2, transferId, "later.txt", data.later, 64 * 1024, AGAIN);
		await waitFor(() =>
			expect(received(s2.world, AGAIN.clientId, "TRANSFER_DONE")).toHaveLength(1),
		);
		for (const name of ["partial", "missing", "short"] as const) {
			expect(readFileSync(h.local(h.at("tree", `${name}.bin`)))).toEqual(data[name]);
			expect(itemOf(s2, transferId, `tree/${name}.bin`).state).toBe("placed");
		}
		expect(readFileSync(h.local(h.at("later.txt")))).toEqual(data.later);
		expect(statSync(h.local(h.at("tree", "empty"))).isDirectory()).toBe(true);
		// The placed file was never opened again, nor changed.
		expect(s2.world.opened.get(h.at("tree", "placed.txt"))).toBeUndefined();
		expect(statSync(placedPath).mtimeMs).toBe(placedBefore.mtime);
		expect(readFileSync(placedPath)).toEqual(placedBefore.bytes);
		expect(temporaries(h)).toEqual([]);
		expect(temporaries(h, h.at("tree"))).toEqual([]);
		if (kind.transport === "exec") {
			// Its first bytes went through the hub that died, which took their hash with it.
			expect(itemOf(s2, transferId, "tree/partial.bin").verification).toBe("size_resumed");
			expect(itemOf(s2, transferId, "tree/missing.bin").verification).toBe("sha256");
		}
		await waitFor(() => expect(transferRow(second, transferId)?.state).toBe("done"));
	});
});

describe("what reaches meta.db, and when", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Let what the hub queued run, the host's own I/O included. */
	async function idle(rounds = 20): Promise<void> {
		for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
	}

	it("writes a state change at once, a file's acknowledged bytes every 8 MiB or 2 s, and everything when the hub stops", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const h = await hostOf(LOCAL_BACKEND);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, LOCAL_BACKEND);
		const s = serviceOn(h, LOCAL_BACKEND, { store: new TransfersDAL(dbs.meta) });
		cleanups.push(() => s.service.shutdown());
		const MiB = 1024 * 1024;
		const data = content("big", 10 * MiB);
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", data)]);
		const acked = () => rowOf(dbs, transferId, "big.bin").acked_offset;
		const state = () => rowOf(dbs, transferId, "big.bin").state;
		const send = async (from: number, to: number) => {
			await s.service.receive(WRITER, transferId, 0, from, data.subarray(from, to));
			await idle();
		};
		const opened = () =>
			state() === "sending" && rowOf(dbs, transferId, "big.bin").temp_path !== null;
		for (let i = 0; i < 500 && !opened(); i++) await idle(1);
		// Known before a byte is written: what it is, and its temporary.
		expect(opened()).toBe(true);

		for (let at = 0; at < 7 * MiB; at += MiB) await send(at, at + MiB);
		expect(acked()).toBe(0);
		// 8 MiB more than meta.db holds: written at once.
		await send(7 * MiB, 8 * MiB);
		expect(acked()).toBe(ACKED_PERSIST_BYTES);
		await send(8 * MiB, 9 * MiB);
		expect(acked()).toBe(8 * MiB);
		// The rest within 2 s.
		vi.advanceTimersByTime(ACKED_PERSIST_MS - 1);
		await idle();
		expect(acked()).toBe(8 * MiB);
		vi.advanceTimersByTime(1);
		await idle();
		expect(acked()).toBe(9 * MiB);
		// And what is left when the hub stops.
		await send(9 * MiB, 9 * MiB + 512 * 1024);
		expect(acked()).toBe(9 * MiB);
		s.service.shutdown();
		expect(acked()).toBe(9 * MiB + 512 * 1024);
	});
});

describe("resuming through the interactive Connect", () => {
	/** An upload left interrupted to an SSH host, partly sent. */
	async function interruptedUpload(h: UploadHarness, s: Service): Promise<string> {
		const data = content("x", 200_000);
		const { transferId } = await startUpload(s, h.dir, [file("x.bin", data)]);
		await sendPart(s, transferId, "x.bin", data, 100_000);
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "x.bin", "interrupted");
		return transferId;
	}

	it("keeps an upload resumable, saying why, when the passphrase prompt is cancelled; the next resume asks again", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s = keptOn(h, kind, dbs);
		const transferId = await interruptedUpload(h, s);
		s.world.away.add(HOST);
		s.world.connect = async () => ({ connected: false, reason: "needs_passphrase" });

		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		expect(s.world.connects).toEqual([HOST]);
		expect(received(s.world, AGAIN.clientId, "TRANSFER_STATE").at(-1)).toEqual({
			type: "TRANSFER_STATE",
			transferId,
			channelId: CHANNEL,
			hostId: HOST,
			state: "interrupted",
			reason: "needs_passphrase",
		});
		expect(itemOf(s, transferId, "x.bin")).toMatchObject({ state: "interrupted", acked: 100_000 });
		expect(s.service.listFor(CHANNEL)).toEqual([
			expect.objectContaining({ state: "interrupted", reason: "needs_passphrase" }),
		]);
		expect(s.service.interruptedUploads()).toEqual([
			expect.objectContaining({ transferId, reason: "needs_passphrase" }),
		]);
		await waitFor(() => expect(transferRow(dbs, transferId)?.reason).toBe("needs_passphrase"));
		expect(temporaries(h)).toHaveLength(1);

		// Asked again, and answered this time.
		s.world.connect = null;
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		expect(s.world.connects).toEqual([HOST, HOST]);
		const resumed = await waitState(s, transferId, "x.bin", "sending");
		expect(resumed.acked).toBe(100_000);
		await waitFor(() => expect(transferRow(dbs, transferId)?.reason).toBeNull());
		expect(s.service.listFor(CHANNEL)[0]).not.toHaveProperty("reason");
	});

	it("goes host by host for Resume all, one question at a time: the second host cancelled, the first and third resume", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const hosts = [
			"01HZ0000000000000000000HA1",
			"01HZ0000000000000000000HA2",
			"01HZ0000000000000000000HA3",
		];
		const channels = [
			"01HZ0000000000000000000CA1",
			"01HZ0000000000000000000CA2",
			"01HZ0000000000000000000CA3",
		];
		const ids: string[] = [];
		const data = content("y", 120_000);
		s.world.maxConcurrent = 3;
		for (const [i, host] of hosts.entries()) {
			const channel = channels[i] as string;
			s.world.hostOf.set(channel, host);
			mkdirSync(h.local(h.at(`d${i}`)));
			const { transferId } = await startUpload(
				s,
				h.at(`d${i}`),
				[file("y.bin", data)],
				"ask",
				WRITER,
				channel,
			);
			await sendPart(s, transferId, "y.bin", data, 50_000);
			ids.push(transferId);
		}
		s.service.clientGone(WRITER.clientId);
		for (const id of ids) await waitState(s, id, "y.bin", "interrupted");
		for (const host of hosts) s.world.away.add(host);
		let asking = 0;
		let most = 0;
		s.world.connect = async (hostId) => {
			asking++;
			most = Math.max(most, asking);
			await new Promise((resolve) => setTimeout(resolve, 30));
			asking--;
			if (hostId === hosts[1]) return { connected: false, reason: "needs_passphrase" };
			s.world.away.delete(hostId);
			return { connected: true };
		};

		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: ids });
		expect(s.world.connects).toEqual(hosts);
		expect(most).toBe(1);
		const [one, two, three] = ids as [string, string, string];
		expect((await waitState(s, one, "y.bin", "sending")).acked).toBe(50_000);
		expect((await waitState(s, three, "y.bin", "sending")).acked).toBe(50_000);
		expect(itemOf(s, two, "y.bin")).toMatchObject({ state: "interrupted", acked: 50_000 });
		expect(s.service.interruptedUploads()).toEqual([
			expect.objectContaining({ transferId: two, reason: "needs_passphrase" }),
		]);
	});

	it("refuses a resume from another device: only the one that started it holds its files", async () => {
		const kind = LOCAL_BACKEND;
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const transferId = await interruptedUpload(h, s);
		const other = { clientId: "01HZ0000000000000000000OT1", tokenId: "tok-other" };
		await s.service.resume(other, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		expect(received(s.world, other.clientId, "TRANSFER_ERROR").at(-1)).toMatchObject({
			transferId,
			code: "NOT_THE_SENDER",
		});
		expect(itemOf(s, transferId, "x.bin").state).toBe("interrupted");
	});
});

describe("what the resuming window found of its files (#837)", () => {
	/** An upload the window left, one file of it partly sent. */
	async function leftUpload(s: Service, h: UploadHarness): Promise<string> {
		const data = content("x", 200_000);
		const { transferId } = await startUpload(s, h.dir, [file("x.bin", data)]);
		await sendPart(s, transferId, "x.bin", data, 100_000);
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "x.bin", "interrupted");
		return transferId;
	}

	it("leaves out a file gone from the device, sends one that changed again from its first byte as it is now, and the rest from where the host's bytes end", async () => {
		const kind = LOCAL_BACKEND;
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s = keptOn(h, kind, dbs);
		s.world.maxConcurrent = 3;
		const data = {
			kept: content("kept", 200_000),
			gone: content("gone", 100_000),
			changed: content("changed", 150_000),
		};
		const { transferId } = await startUpload(s, h.dir, [
			dir("d"),
			file("d/kept.bin", data.kept),
			file("d/gone.bin", data.gone),
			file("d/changed.bin", data.changed),
		]);
		for (const name of ["kept", "gone", "changed"] as const) {
			await sendPart(s, transferId, `d/${name}.bin`, data[name], 50_000);
		}
		s.service.clientGone(WRITER.clientId);
		for (const name of ["kept", "gone", "changed"]) {
			await waitState(s, transferId, `d/${name}.bin`, "interrupted");
		}
		expect(temporaries(h, h.at("d"))).toHaveLength(3);
		const now = content("changed, as it is now", 80_000);
		const gone = itemOf(s, transferId, "d/gone.bin").item_id;
		const changed = itemOf(s, transferId, "d/changed.bin").item_id;

		await s.service.resume(AGAIN, {
			type: "TRANSFER_RESUME",
			transferIds: [transferId],
			files: [
				{ transferId, itemId: gone, action: "skip", why: "gone" },
				{ transferId, itemId: changed, action: "restart", size: now.length, mtime: MTIME + 60_000 },
			],
		});
		expect(itemOf(s, transferId, "d/gone.bin")).toMatchObject({
			state: "skipped",
			outcome: "skipped",
			reason: "no longer on the device that sent it",
		});
		// The one that changed starts again with its size now; the other goes on from its bytes.
		expect((await waitState(s, transferId, "d/changed.bin", "sending")).acked).toBe(0);
		expect((await waitState(s, transferId, "d/kept.bin", "sending")).acked).toBe(50_000);
		// A window that resumes it later compares its file with these.
		expect(itemOf(s, transferId, "d/changed.bin")).toMatchObject({
			size: now.length,
			mtime: MTIME + 60_000,
		});
		expect(itemOf(s, transferId, "d/kept.bin")).toMatchObject({ mtime: MTIME });
		expect(s.service.describe(transferId)?.totals).toMatchObject({
			files: 3,
			bytes: data.kept.length + data.gone.length + now.length,
		});
		await expect(
			s.service.receive(AGAIN, transferId, changed, 0, data.changed.subarray(0, now.length + 1)),
		).rejects.toMatchObject({ code: "PAST_END" });
		await sendFile(s, transferId, "d/kept.bin", data.kept, 64 * 1024, AGAIN);
		await sendFile(s, transferId, "d/changed.bin", now, 64 * 1024, AGAIN);
		await waitState(s, transferId, "d/kept.bin", "placed");
		await waitState(s, transferId, "d/changed.bin", "placed");
		expect(readFileSync(h.local(h.at("d", "kept.bin")))).toEqual(data.kept);
		expect(readFileSync(h.local(h.at("d", "changed.bin")))).toEqual(now);
		expect(statSync(h.local(h.at("d", "changed.bin"))).mtimeMs).toBe(MTIME + 60_000);
		expect(existsSync(h.local(h.at("d", "gone.bin")))).toBe(false);
		await waitFor(() => expect(temporaries(h, h.at("d"))).toEqual([]));
		// meta.db holds the file as it was sent: a restart meanwhile resumes that one.
		const row = dbs.meta
			.prepare("SELECT size, mtime, reason FROM transfer_items WHERE transfer_id = ? AND id = ?")
			.get(transferId, changed) as { size: number; mtime: number };
		expect(row).toMatchObject({ size: now.length, mtime: MTIME + 60_000 });
		const skipped = dbs.meta
			.prepare("SELECT state, reason FROM transfer_items WHERE transfer_id = ? AND id = ?")
			.get(transferId, gone);
		expect(skipped).toEqual({ state: "skipped", reason: "no longer on the device that sent it" });
	});

	it("is joined by a drop of its files as they are now, after a hub restart too, and not as they were", async () => {
		const kind = LOCAL_BACKEND;
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const before = keptOn(h, kind, dbs);
		const was = content("x", 200_000);
		const other = content("other");
		const { transferId } = await startUpload(before, h.dir, [
			dir("d"),
			file("d/other.txt", other),
			file("d/x.bin", was),
		]);
		await sendFile(before, transferId, "d/other.txt", other);
		await sendPart(before, transferId, "d/x.bin", was, 100_000);
		before.service.clientGone(WRITER.clientId);

		const now = content("changed", 200_000);
		const { item_id: itemId } = itemOf(before, transferId, "d/x.bin");
		await before.service.resume(AGAIN, {
			type: "TRANSFER_RESUME",
			transferIds: [transferId],
			files: [{ transferId, itemId, action: "restart", size: now.length, mtime: MTIME + 60_000 }],
		});
		await waitState(before, transferId, "d/x.bin", "sending");
		await before.service.receive(AGAIN, transferId, itemId, 0, now.subarray(0, 50_000));
		const oldTree = [dir("d"), file("d/other.txt", other), file("d/x.bin", was)];
		const tree = [
			{ ...file("d/x.bin", now), mtime: MTIME + 60_000 },
			dir("d"),
			file("d/other.txt", other),
		];
		const found = (s: Service, items: TransferStartItem[], to = h.dir, tokenId = WRITER.tokenId) =>
			s.service.wouldJoin(tokenId, CHANNEL, to, items);
		// A window sends it.
		expect(found(before, tree)).toBeNull();
		before.service.clientGone(AGAIN.clientId);

		const after = () => {
			const s = keptOn(h, kind, dbs);
			s.service.restore();
			return s;
		};
		for (const service of [() => before, after]) {
			const s = service();
			expect(found(s, tree)).toEqual({ transferId, dir: h.dir, here: true });
			// The same folder, spelled another way.
			expect(found(s, tree, `${h.dir}/`)).toEqual({ transferId, dir: h.dir, here: true });
			expect(found(s, tree, h.at("d"))).toEqual({ transferId, dir: h.dir, here: false });
			expect(found(s, oldTree)).toBeNull();
			// Another device could not send its bytes.
			expect(found(s, tree, h.dir, READER.tokenId)).toBeNull();
			if (s === before) {
				s.service.shutdown();
				continue;
			}
			// Its drop of the same files to the same folder is an upload of its own.
			const theirs = await startUpload(s, h.dir, tree, "ask", READER);
			expect(theirs.accepted).toMatchObject({ joined: false });
			await waitState(s, theirs.transferId, "d/x.bin", "sending");
			await s.service.receive(READER, theirs.transferId, 0, 0, now.subarray(0, 50_000));
			const same = await startUpload(s, h.dir, tree, "ask", AGAIN);
			expect(same).toMatchObject({ transferId, accepted: { joined: true } });
			await sendFile(s, transferId, "d/x.bin", now, 64 * 1024, AGAIN);
			await waitState(s, transferId, "d/x.bin", "placed");
			expect(readFileSync(h.local(h.at("d", "x.bin")))).toEqual(now);
		}
	});

	it("refuses files that are not as the protocol says, and resumes nothing", async () => {
		const kind = LOCAL_BACKEND;
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const transferId = await leftUpload(s, h);
		for (const files of [
			"x",
			[{ transferId, itemId: 0, action: "restart", size: -1 }],
			[{ transferId, itemId: 0, action: "restart" }],
			[{ transferId, itemId: 0, action: "restart", size: 10, mtime: "today" }],
			[{ transferId, itemId: 0, action: "skip", why: "bored" }],
			[{ transferId, itemId: -1, action: "skip", why: "gone" }],
			[{ transferId, itemId: 0, action: "replace" }],
		]) {
			await s.service.resume(AGAIN, {
				type: "TRANSFER_RESUME",
				transferIds: [transferId],
				files,
			} as never);
			expect(received(s.world, AGAIN.clientId, "TRANSFER_ERROR").at(-1)).toMatchObject({
				code: "INVALID_INPUT",
			});
		}
		expect(received(s.world, AGAIN.clientId, "TRANSFER_ERROR")).toHaveLength(7);
		expect(received(s.world, AGAIN.clientId, "TRANSFER_STATE")).toEqual([]);
		expect(itemOf(s, transferId, "x.bin")).toMatchObject({ state: "interrupted", acked: 100_000 });
	});

	it("says to each window whether an upload is from its device, and names the device otherwise", async () => {
		const kind = LOCAL_BACKEND;
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const device = WRITER.tokenId as string;
		s.world.deviceLabels.set(device, "Paired from 192.168.1.20");
		const transferId = await leftUpload(s, h);

		const own = s.service.interruptedUploads(device);
		expect(own).toEqual([expect.objectContaining({ transferId, fromThisDevice: true })]);
		expect(own[0]).not.toHaveProperty("deviceLabel");
		expect(s.service.interruptedUploads("tok-other")).toEqual([
			expect.objectContaining({
				transferId,
				fromThisDevice: false,
				deviceLabel: "Paired from 192.168.1.20",
			}),
		]);
		expect(s.service.listFor(CHANNEL, "tok-other")[0]).toMatchObject({
			from_this_device: false,
			device_label: "Paired from 192.168.1.20",
		});
		expect(s.service.listFor(undefined, device)[0]).toMatchObject({ from_this_device: true });
		expect(s.service.describe(transferId, device)).toMatchObject({ from_this_device: true });
		expect(s.service.describe(transferId, "tok-other")).toMatchObject({
			from_this_device: false,
			device_label: "Paired from 192.168.1.20",
		});
		// A device without a name is named by none.
		s.world.deviceLabels.set(device, "");
		expect(s.service.interruptedUploads("tok-other")[0]).not.toHaveProperty("deviceLabel");
	});
});

/** Something held until it is let go. */
function gate(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("a hub that stops", () => {
	it("closes a file whose opening ends after it", async () => {
		const h = await hostOf(LOCAL_BACKEND);
		const s = serviceOn(h, LOCAL_BACKEND);
		const opened = gate();
		const stopped = gate();
		let closed = false;
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const sink = await backend.open(path, options);
				// Whatever the service does, the test leaves no file open.
				cleanups.push(() => sink.abort());
				opened.resolve();
				await stopped.promise;
				return {
					write: (data, offset) => sink.write(data, offset),
					finish: (sha256) => sink.finish(sha256),
					abort: async () => {
						await sink.abort();
						closed = true;
					},
				};
			},
		});
		cleanups.push(() => s.service.shutdown());
		await startUpload(s, h.dir, [file("a.txt", content("a"))]);
		await opened.promise;
		s.service.shutdown();
		stopped.resolve();
		await waitFor(() => expect(closed).toBe(true));
	});
});

describe("a window that joins again by itself what it was sending (#1462)", () => {
	/** Another window of the same device, beside the one that comes back. */
	const BESIDE = { clientId: "01HZ0000000000000000000WR2", tokenId: WRITER.tokenId };
	/** One that leaves an upload of the same tree. */
	const LEFT = { clientId: "01HZ0000000000000000000WR3", tokenId: WRITER.tokenId };
	const big = content("big", 200_000);
	const small = content("small");
	const TREE = [file("big.bin", big), file("small.txt", small)];

	async function localService(): Promise<{ h: UploadHarness; s: Service }> {
		const h = await hostOf(LOCAL_BACKEND);
		const s = serviceOn(h, LOCAL_BACKEND);
		cleanups.push(() => s.service.shutdown());
		return { h, s };
	}

	/** What a window sends by itself once its connection is back. */
	const rejoin = (
		s: Service,
		h: UploadHarness,
		transferId: unknown,
		items: TransferStartItem[] = TREE,
	) => startUpload(s, h.dir, items, "ask", AGAIN, CHANNEL, transferId);

	/** An upload of `TREE` of its own, that `requester` sends. */
	async function sending(
		s: Service,
		h: UploadHarness,
		requester: TransferRequester,
		onConflict: "ask" | "skip" = "ask",
	): Promise<string> {
		const { transferId, accepted } = await startUpload(s, h.dir, TREE, onConflict, requester);
		expect(accepted).toMatchObject({ joined: false });
		return transferId;
	}

	it("queues again what failed or was interrupted, with the cancelled folder it is in, and nothing else that was cancelled", async () => {
		const { h, s } = await localService();
		const tree = [
			file("big.bin", big),
			dir("d"),
			file("d/failed.txt", small),
			file("d/stopped.txt", small),
			dir("other"),
		];
		let refuse = true;
		s.world.wrap = (backend) => ({
			mkdirs: async (paths) =>
				refuse
					? paths.map(() => ({
							kind: "failed" as const,
							error: new FileAccessError("PERMISSION_DENIED", "Permission denied"),
						}))
					: backend.mkdirs(paths),
		});
		const { transferId } = await startUpload(s, h.dir, tree);
		await waitState(s, transferId, "d/stopped.txt", "failed");
		refuse = false;
		await sendPart(s, transferId, "big.bin", big, 100_000);
		// One of the two goes again, and its folder is cancelled before anything is made.
		await s.service.retry(WRITER, { type: "TRANSFER_RETRY", transferId, scope: 3 });
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
		await s.service.retry(WRITER, { type: "TRANSFER_RETRY", transferId, scope: 4 });
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 4 });
		s.service.clientGone(WRITER.clientId);
		const states = () => itemsOf(s, transferId).map((item) => item.state);
		expect(states()).toEqual(["interrupted", "cancelled", "failed", "cancelled", "cancelled"]);

		const again = await rejoin(s, h, transferId, tree);
		expect(again).toMatchObject({
			transferId,
			accepted: {
				joined: true,
				items: [
					{ itemId: 0, state: "queued" },
					{ itemId: 1, state: "queued" },
					{ itemId: 2, state: "queued" },
					{ itemId: 3, state: "cancelled" },
					{ itemId: 4, state: "cancelled" },
				],
			},
		});
		// The hub says what the upload is in the same breath, to a window that may have missed it.
		expect(s.world.sent.get(AGAIN.clientId)?.slice(0, 2)).toEqual([
			again.accepted,
			{ type: "TRANSFER_STATE", transferId, channelId: CHANNEL, hostId: HOST, state: "running" },
		]);
		await sendFile(s, transferId, "d/failed.txt", small, 64 * 1024, AGAIN);
		await sendFile(s, transferId, "big.bin", big, 64 * 1024, AGAIN);
		await waitFor(() =>
			expect(states()).toEqual(["placed", "placed", "placed", "cancelled", "cancelled"]),
		);
		expect(readFileSync(h.local(h.at("big.bin")))).toEqual(big);
		expect(readdirSync(h.local(h.at("d")))).toEqual(["failed.txt"]);
		expect(existsSync(h.local(h.at("other")))).toBe(false);
	});

	it("leaves a file cancelled by another window while it was away", async () => {
		const { h, s } = await localService();
		const transferId = await sending(s, h, WRITER);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		await waitState(s, transferId, "small.txt", "sending");
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "small.txt", "interrupted");
		s.service.cancel(READER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });

		const { accepted } = await rejoin(s, h, transferId);
		expect(accepted.items).toEqual([
			expect.objectContaining({ itemId: 0, state: "queued" }),
			expect.objectContaining({ itemId: 1, state: "cancelled" }),
		]);
		await sendFile(s, transferId, "big.bin", big, 64 * 1024, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(itemOf(s, transferId, "small.txt").state).toBe("cancelled");
	});

	it("leaves a file cancelled between its start's arrival and the join", async () => {
		const { h, s } = await localService();
		const transferId = await sending(s, h, WRITER);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		await waitState(s, transferId, "small.txt", "sending");
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "small.txt", "interrupted");

		const looked = gate();
		const goOn = gate();
		cleanups.push(() => goOn.resolve());
		s.world.wrap = (backend) => ({
			stat: async (path) => {
				looked.resolve();
				await goOn.promise;
				return backend.stat(path);
			},
		});
		const joining = rejoin(s, h, transferId);
		await looked.promise;
		s.service.cancel(READER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
		expect(itemOf(s, transferId, "small.txt").state).toBe("cancelled");
		s.world.wrap = null;
		goOn.resolve();
		const { accepted } = await joining;
		expect(accepted).toMatchObject({
			joined: true,
			items: [
				{ itemId: 0, state: "queued" },
				{ itemId: 1, state: "cancelled" },
			],
		});
		await sendFile(s, transferId, "big.bin", big, 64 * 1024, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(itemOf(s, transferId, "small.txt").state).toBe("cancelled");
	});

	it("joins the upload it names, not another of the same tree to the same folder", async () => {
		const { h, s } = await localService();
		const first = await sending(s, h, WRITER);
		const second = await sending(s, h, BESIDE);
		await sendPart(s, first, "big.bin", big, 50_000);
		await sendPart(s, second, "big.bin", big, 100_000, BESIDE);
		s.service.clientGone(WRITER.clientId);
		s.service.clientGone(BESIDE.clientId);

		expect(await rejoin(s, h, second)).toMatchObject({
			transferId: second,
			accepted: { joined: true },
		});
		expect((await waitState(s, second, "big.bin", "sending")).acked).toBe(100_000);
		expect(itemOf(s, first, "big.bin")).toMatchObject({ state: "interrupted", acked: 50_000 });
	});

	/** What the start names, that it cannot join, beside another upload left of the same tree. */
	const REFUSED: {
		what: string;
		named: (s: Service, h: UploadHarness) => Promise<unknown>;
	}[] = [
		{
			what: "was discarded",
			named: async (s, h) => {
				const id = await sending(s, h, BESIDE);
				s.service.clientGone(BESIDE.clientId);
				await s.service.discard(BESIDE, { type: "TRANSFER_DISCARD", transferIds: [id] });
				return id;
			},
		},
		{
			what: "another window sends again",
			named: async (s, h) => {
				const id = await sending(s, h, WRITER);
				s.service.clientGone(WRITER.clientId);
				await s.service.resume(BESIDE, { type: "TRANSFER_RESUME", transferIds: [id] });
				await waitState(s, id, "big.bin", "sending");
				return id;
			},
		},
		{
			what: "is all placed",
			named: async (s, h) => {
				const id = await sending(s, h, BESIDE);
				await sendFile(s, id, "big.bin", big, 64 * 1024, BESIDE);
				await sendFile(s, id, "small.txt", small, 64 * 1024, BESIDE);
				await waitState(s, id, "big.bin", "placed");
				await waitState(s, id, "small.txt", "placed");
				s.service.clientGone(BESIDE.clientId);
				return id;
			},
		},
		{
			what: "is all placed or skipped",
			named: async (s, h) => {
				writeFileSync(h.local(h.at("small.txt")), "there before");
				const id = await sending(s, h, BESIDE, "skip");
				await sendFile(s, id, "big.bin", big, 64 * 1024, BESIDE);
				await waitState(s, id, "big.bin", "placed");
				expect(itemOf(s, id, "small.txt").state).toBe("skipped");
				s.service.clientGone(BESIDE.clientId);
				return id;
			},
		},
		{
			what: "another device left",
			named: async (s, h) => {
				const id = await sending(s, h, READER);
				s.service.clientGone(READER.clientId);
				return id;
			},
		},
		{
			what: "has another tree since",
			named: async (s, h) => {
				const id = await sending(s, h, BESIDE);
				await waitState(s, id, "small.txt", "sending");
				s.service.clientGone(BESIDE.clientId);
				await s.service.resume(BESIDE, {
					type: "TRANSFER_RESUME",
					transferIds: [id],
					files: [
						{ transferId: id, itemId: 1, action: "restart", size: 12, mtime: MTIME + 60_000 },
					],
				});
				await waitState(s, id, "small.txt", "sending");
				s.service.clientGone(BESIDE.clientId);
				return id;
			},
		},
		{
			what: "goes to another folder",
			named: async (s, h) => {
				mkdirSync(h.local(h.at("elsewhere")));
				const { transferId: id } = await startUpload(s, h.at("elsewhere"), TREE, "ask", BESIDE);
				s.service.clientGone(BESIDE.clientId);
				return id;
			},
		},
		{ what: "is a number", named: async () => 7 },
		{ what: "is an empty string", named: async () => "" },
		{ what: "is zero", named: async () => 0 },
		{ what: "is false", named: async () => false },
	];

	it.each(REFUSED)(
		"is refused, joining and starting nothing, when what it names $what",
		async ({ named }) => {
			const { h, s } = await localService();
			s.world.maxConcurrent = 4;
			const other = await sending(s, h, LEFT);
			await sendPart(s, other, "big.bin", big, 50_000, LEFT);
			const name = await named(s, h);
			s.service.clientGone(LEFT.clientId);
			const listed = () => s.service.listFor(CHANNEL).map((upload) => upload.transfer_id);
			const before = listed();

			// Found by its request_id, or this fails.
			expect(await refusedStart(s, h.dir, TREE, AGAIN, name)).toMatchObject({
				code: "TRANSFER_NOT_FOUND",
				message:
					"This upload cannot go on from this window: it ended, its files changed, or another window sends it",
			});
			expect(received(s.world, AGAIN.clientId, "TRANSFER_ACCEPTED")).toEqual([]);
			expect(listed()).toEqual(before);
			expect(itemOf(s, other, "big.bin")).toMatchObject({ state: "interrupted", acked: 50_000 });
		},
	);

	it.each([
		{ what: "a null `rejoin`", value: null },
		{ what: "no `rejoin`", value: undefined },
	])(
		"takes $what for the start of a drop, which sends the cancelled files too",
		async ({ value }) => {
			const { h, s } = await localService();
			const transferId = await sending(s, h, WRITER);
			await sendPart(s, transferId, "big.bin", big, 100_000);
			s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
			s.service.clientGone(WRITER.clientId);
			const again = await rejoin(s, h, value);
			expect(again).toMatchObject({
				transferId,
				accepted: {
					joined: true,
					items: [
						{ itemId: 0, state: "queued" },
						{ itemId: 1, state: "queued" },
					],
				},
			});
			// Any start that joins is told the upload's state.
			expect(s.world.sent.get(AGAIN.clientId)?.slice(0, 2)).toEqual([
				again.accepted,
				{ type: "TRANSFER_STATE", transferId, channelId: CHANNEL, hostId: HOST, state: "running" },
			]);
			await waitState(s, transferId, "small.txt", "sending");
		},
	);

	/** Holds every file at its last step, until it is let go. */
	function holdPlacing(s: Service): { resolve: () => void } {
		const placing = gate();
		cleanups.push(() => placing.resolve());
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const sink = await backend.open(path, options);
				return {
					write: (data, offset) => sink.write(data, offset),
					abort: () => sink.abort(),
					finish: async (sha256) => {
						await placing.promise;
						return sink.finish(sha256);
					},
				};
			},
		});
		return placing;
	}

	it("is told that the upload is running while its last file is being placed, then that it is done", async () => {
		const { h, s } = await localService();
		const placing = holdPlacing(s);
		const transferId = await sending(s, h, WRITER);
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
		await sendFile(s, transferId, "big.bin", big);
		await waitState(s, transferId, "big.bin", "verifying");
		s.service.clientGone(WRITER.clientId);
		const heard = () =>
			received(s.world, READER.clientId, "TRANSFER_STATE").map((message) => message.state);
		await waitFor(() => expect(heard()).toEqual(["interrupted"]));

		await rejoin(s, h, transferId);
		expect(s.world.sent.get(AGAIN.clientId)).toEqual([
			expect.objectContaining({ type: "TRANSFER_ACCEPTED", joined: true }),
			{ type: "TRANSFER_STATE", transferId, channelId: CHANNEL, hostId: HOST, state: "running" },
		]);
		// Another window hears of each change of state, once.
		await waitFor(() => expect(heard()).toEqual(["interrupted", "running"]));
		placing.resolve();
		await waitFor(() => expect(heard()).toEqual(["interrupted", "running", "done"]));
		expect(received(s.world, AGAIN.clientId, "TRANSFER_STATE").at(-1)?.state).toBe("done");
		expect(received(s.world, AGAIN.clientId, "TRANSFER_DONE")).toHaveLength(1);
		expect(itemsOf(s, transferId).map((item) => item.state)).toEqual(["placed", "cancelled"]);
		expect(readFileSync(h.local(h.at("big.bin")))).toEqual(big);
	});

	it("is told that the upload is running while a conflict waits for an answer", async () => {
		const { h, s } = await localService();
		writeFileSync(h.local(h.at("small.txt")), "there before");
		const transferId = await sending(s, h, WRITER);
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 0 });
		s.service.clientGone(WRITER.clientId);

		await rejoin(s, h, transferId);
		expect(s.world.sent.get(AGAIN.clientId)?.slice(0, 2)).toEqual([
			expect.objectContaining({
				type: "TRANSFER_ACCEPTED",
				joined: true,
				items: [
					expect.objectContaining({ itemId: 0, state: "cancelled" }),
					expect.objectContaining({ itemId: 1, state: "conflict" }),
				],
			}),
			{ type: "TRANSFER_STATE", transferId, channelId: CHANNEL, hostId: HOST, state: "running" },
		]);
	});

	it("is told that the upload is done when nothing goes again, and no other window hears of it", async () => {
		const { h, s } = await localService();
		const placing = holdPlacing(s);
		const transferId = await sending(s, h, WRITER);
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
		await sendFile(s, transferId, "big.bin", big);
		await waitState(s, transferId, "big.bin", "verifying");
		// It leaves while its last file is being placed.
		s.service.clientGone(WRITER.clientId);
		placing.resolve();
		await waitFor(() => {
			expect(received(s.world, READER.clientId, "TRANSFER_DONE")).toHaveLength(1);
			expect(received(s.world, READER.clientId, "TRANSFER_STATE").at(-1)?.state).toBe("done");
		});
		const others = [READER.clientId, WRITER.clientId];
		const heard = () => others.map((clientId) => s.world.sent.get(clientId)?.length);
		const before = heard();

		await rejoin(s, h, transferId);
		// Past the time the hub gathers what it says in.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(s.world.sent.get(AGAIN.clientId)).toEqual([
			expect.objectContaining({
				type: "TRANSFER_ACCEPTED",
				joined: true,
				items: [
					expect.objectContaining({ itemId: 0, state: "placed" }),
					expect.objectContaining({ itemId: 1, state: "cancelled" }),
				],
			}),
			{ type: "TRANSFER_STATE", transferId, channelId: CHANNEL, hostId: HOST, state: "done" },
		]);
		expect(heard()).toEqual(before);

		// The cancelled file keeps its own Retry, from the window that joined.
		s.world.wrap = null;
		await s.service.retry(AGAIN, { type: "TRANSFER_RETRY", transferId, scope: 1 });
		await sendFile(s, transferId, "small.txt", small, 64 * 1024, AGAIN);
		await waitState(s, transferId, "small.txt", "placed");
		expect(readFileSync(h.local(h.at("small.txt")))).toEqual(small);
	});
});

describe("which window an upload goes on from", () => {
	const OTHER_CHANNEL = "01HZ0000000000000000000CH2";
	const OTHER_HOST = "01HZ0000000000000000000HO2";
	/** A second window of the same device. */
	const BESIDE = { clientId: "01HZ0000000000000000000WR2", tokenId: WRITER.tokenId };
	const big = content("big", 200_000);
	const small = content("small");
	const TREE = [dir("d"), file("d/big.bin", big), file("small.txt", small)];
	const LOCK_REFUSED = { type: "TRANSFER_ERROR", code: "WRITE_LOCK_DENIED" };

	async function remote(): Promise<{ h: UploadHarness; s: Service }> {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		return { h, s };
	}

	/** An upload of `TREE` its window left with big.bin partly sent. */
	async function left(s: Service, h: UploadHarness): Promise<string> {
		const { transferId } = await startUpload(s, h.dir, TREE);
		await sendPart(s, transferId, "d/big.bin", big, 100_000);
		leave(s, WRITER);
		await waitState(s, transferId, "d/big.bin", "interrupted");
		return transferId;
	}

	/** A window's connection closes, as the hub sees it. */
	function leave(s: Service, window: TransferRequester): void {
		s.world.gone.add(window.clientId);
		s.service.clientGone(window.clientId);
	}

	/** While the host is being connected, once: `meanwhile`. */
	function whileConnecting(s: Service, meanwhile: () => void): void {
		s.world.connected = false;
		s.world.connect = async () => {
			meanwhile();
			s.world.connected = true;
			return { connected: true };
		};
	}

	/** Every look at a temporary waits: `waiting` says one does, `go` lets them all end, `looks` counts them. */
	function holdLooks(s: Service) {
		const waiting = gate();
		const go = gate();
		cleanups.push(() => go.resolve());
		const looks = { count: 0 };
		s.world.wrap = (backend) => ({
			stat: async (path) => {
				if (path.endsWith(".partial")) {
					looks.count++;
					waiting.resolve();
					await go.promise;
				}
				return backend.stat(path);
			},
		});
		return { waiting: waiting.promise, go: () => go.resolve(), looks };
	}

	const resume = (s: Service, window: TransferRequester, transferId: string) =>
		s.service.resume(window, { type: "TRANSFER_RESUME", transferIds: [transferId] });
	const refusals = (s: Service, window: TransferRequester) =>
		received(s.world, window.clientId, "TRANSFER_ERROR");
	const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));

	it("a drop joins the one of a terminal its window may type into, before one it may not", async () => {
		const { h, s } = await remote();
		const kept = await left(s, h);
		s.world.gone.delete(WRITER.clientId);
		s.world.holders.set(CHANNEL, BESIDE.clientId);
		const second = await startUpload(
			s,
			h.dir,
			[...TREE, file("more.txt", small)],
			"ask",
			WRITER,
			OTHER_CHANNEL,
		);
		expect(second.accepted).toMatchObject({ joined: false });
		leave(s, WRITER);
		// Only the first has this tree, and its terminal is another window's.
		await expect(startUpload(s, h.dir, TREE, "ask", AGAIN, OTHER_CHANNEL)).rejects.toMatchObject({
			answer: LOCK_REFUSED,
		});
		await expect(
			startUpload(s, h.dir, TREE, "ask", AGAIN, OTHER_CHANNEL, kept),
		).rejects.toMatchObject({ answer: LOCK_REFUSED });
		expect(s.service.listFor()).toHaveLength(2);
		expect(s.service.describe(kept)?.state).toBe("interrupted");
		// A second of that tree, from the window's own terminal: that one is joined.
		s.world.holders.set(CHANNEL, null);
		const all = await startUpload(s, h.dir, TREE, "ask", AGAIN, OTHER_CHANNEL);
		expect(all).toMatchObject({ transferId: kept, accepted: { joined: true } });
		const own = await startUpload(s, h.dir, TREE, "ask", BESIDE, OTHER_CHANNEL);
		expect(own.accepted).toMatchObject({ joined: false });
		leave(s, AGAIN);
		leave(s, BESIDE);
		s.world.holders.set(CHANNEL, READER.clientId);
		const again = { clientId: "01HZ0000000000000000000WR4", tokenId: WRITER.tokenId };
		const joined = await startUpload(s, h.dir, TREE, "ask", again, OTHER_CHANNEL);
		expect(joined).toMatchObject({ transferId: own.transferId, accepted: { joined: true } });
	});

	it("a start whose terminal's lock moved while the host was connected joins nothing", async () => {
		const { h, s } = await remote();
		const transferId = await left(s, h);
		whileConnecting(s, () => {
			s.world.holder = READER.clientId;
		});
		expect(await refusedStart(s, h.dir, TREE, AGAIN)).toMatchObject(LOCK_REFUSED);
		expect(s.service.describe(transferId)?.state).toBe("interrupted");
		expect(itemOf(s, transferId, "d/big.bin").state).toBe("interrupted");
	});

	it("a start whose terminal's lock moved at its last wait, a leftover's removal, starts nothing", async () => {
		const { h, s } = await remote();
		const leftover = h.local(h.at(".stray.txt.0123456789abcdef.partial"));
		writeFileSync(leftover, "x");
		const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
		utimesSync(leftover, old, old);
		s.world.wrap = (backend) => ({
			remove: async (path) => {
				await backend.remove(path);
				s.world.holder = READER.clientId;
			},
		});
		expect(await refusedStart(s, h.dir, TREE, WRITER)).toMatchObject(LOCK_REFUSED);
		await quiet();
		expect(existsSync(leftover)).toBe(false);
		expect(s.service.listFor()).toEqual([]);
		expect(readdirSync(h.local(h.dir))).toEqual([]);
	});

	it("a retry or a resume whose terminal's lock moved while the host was connected changes nothing", async () => {
		const { h, s } = await remote();
		const { looks, go } = holdLooks(s);
		go();
		const transferId = await left(s, h);
		const states = itemsOf(s, transferId).map((item) => item.state);
		for (const ask of [
			() =>
				s.service.retry(AGAIN, { type: "TRANSFER_RETRY", transferId, scope: "upload" as const }),
			() => resume(s, AGAIN, transferId),
		]) {
			s.world.holder = AGAIN.clientId;
			whileConnecting(s, () => {
				s.world.holder = READER.clientId;
			});
			const before = refusals(s, AGAIN).length;
			await ask();
			expect(refusals(s, AGAIN).slice(before)).toEqual([
				expect.objectContaining({ transferId, code: "WRITE_LOCK_DENIED" }),
			]);
			expect(itemOf(s, transferId, "d/big.bin")).toMatchObject({
				state: "interrupted",
				acked: 100_000,
			});
			const [temp] = temporaries(h, h.at("d"));
			expect(readFileSync(h.local(h.at("d", temp as string)))).toEqual(big.subarray(0, 100_000));
			expect(s.service.describe(transferId)?.state).toBe("interrupted");
			expect(looks.count).toBe(0);
			expect(itemsOf(s, transferId).map((item) => item.state)).toEqual(states);
		}
	});

	it("a resume refused after it left the last file out tells its window that the upload is done", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [
			file("a.txt", small),
			file("big.bin", big),
		]);
		await sendFile(s, transferId, "a.txt", small);
		await waitState(s, transferId, "a.txt", "placed");
		await sendPart(s, transferId, "big.bin", big, 50_000);
		leave(s, WRITER);
		await waitState(s, transferId, "big.bin", "interrupted");
		await quiet();
		const skipping = gate();
		const go = gate();
		cleanups.push(() => go.resolve());
		s.world.wrap = (backend) => ({
			remove: async (path) => {
				skipping.resolve();
				await go.promise;
				await backend.remove(path);
			},
		});
		const asked = s.service.resume(AGAIN, {
			type: "TRANSFER_RESUME",
			transferIds: [transferId],
			files: [{ transferId, itemId: 1, action: "skip", why: "gone" }],
		});
		await skipping.promise;
		// The removal under way still holds the upload.
		await resume(s, BESIDE, transferId);
		expect(refusals(s, BESIDE)).toEqual([
			expect.objectContaining({ transferId, code: "NOT_THE_SENDER" }),
		]);
		s.world.holder = READER.clientId;
		go.resolve();
		await asked;
		expect(refusals(s, AGAIN)).toEqual([
			expect.objectContaining({ transferId, code: "WRITE_LOCK_DENIED" }),
		]);
		expect(received(s.world, AGAIN.clientId, "TRANSFER_STATE").at(-1)).toMatchObject({
			transferId,
			state: "done",
		});
		expect(received(s.world, AGAIN.clientId, "TRANSFER_PROGRESS").at(-1)).toMatchObject({
			items: [{ itemId: 1, state: "skipped" }],
		});
	});

	it("a resume whose terminal's lock moved while it looked at the host leaves the upload interrupted", async () => {
		const { h, s } = await remote();
		const looks = holdLooks(s);
		const transferId = await left(s, h);
		const states = itemsOf(s, transferId).map((item) => item.state);
		const asked = resume(s, AGAIN, transferId);
		await looks.waiting;
		s.world.holder = READER.clientId;
		looks.go();
		await asked;
		expect(refusals(s, AGAIN)).toEqual([
			expect.objectContaining({ transferId, code: "WRITE_LOCK_DENIED" }),
		]);
		expect(s.service.describe(transferId)?.state).toBe("interrupted");
		expect(itemsOf(s, transferId).map((item) => item.state)).toEqual(states);
		s.world.holder = null;
		await resume(s, AGAIN, transferId);
		await sendFile(s, transferId, "d/big.bin", big, 64 * 1024, AGAIN);
		await waitState(s, transferId, "d/big.bin", "placed");
		expect(readFileSync(h.local(h.at("d", "big.bin")))).toEqual(big);
	});

	it.each([
		"a retry, while the host was connected",
		"a resume, while the host was connected",
		"a resume, while it looked at the host",
		"a retry, while the host could not be connected",
		"a resume, while the host could not be connected",
		"a start that names it, while the host could not be connected",
	])(
		"a window that asks for an upload discarded meanwhile is told that it is gone: %s",
		async (row) => {
			const { h, s } = await remote();
			const looks = holdLooks(s);
			const transferId = await left(s, h);
			let discarding: Promise<void> | null = null;
			const discard = () => {
				s.world.connect = null;
				discarding = s.service.discard(BESIDE, {
					type: "TRANSFER_DISCARD",
					transferIds: [transferId],
				});
			};
			if (row.endsWith("connected")) {
				whileConnecting(s, discard);
				if (row.includes("could not")) {
					s.world.connect = async () => {
						discard();
						return { connected: false, reason: "host_unreachable" };
					};
				}
				looks.go();
			}
			const asked = row.startsWith("a retry")
				? s.service.retry(AGAIN, { type: "TRANSFER_RETRY", transferId, scope: "upload" })
				: row.startsWith("a resume")
					? resume(s, AGAIN, transferId)
					: s.service.start(AGAIN, {
							type: "TRANSFER_START",
							requestId: "again",
							channelId: CHANNEL,
							dir: h.dir,
							items: TREE,
							onConflict: "ask",
							rejoin: transferId,
						});
			if (!row.endsWith("connected")) {
				await looks.waiting;
				discard();
				looks.go();
			}
			await asked;
			await discarding;
			expect(refusals(s, AGAIN)).toEqual([
				expect.objectContaining({
					code: "TRANSFER_NOT_FOUND",
					...(row.startsWith("a start") ? { requestId: "again" } : { transferId }),
				}),
			]);
			// Every window that showed it hears that it was discarded, and of no failed resume.
			await quiet();
			const said = received(s.world, READER.clientId, "TRANSFER_STATE");
			expect(said.at(-1)).toMatchObject({ transferId, state: "discarded" });
			for (const clientId of [WRITER.clientId, READER.clientId, AGAIN.clientId]) {
				for (const state of received(s.world, clientId, "TRANSFER_STATE")) {
					expect(state).not.toHaveProperty("reason");
				}
			}
		},
	);

	/** Two uploads their window left, on two hosts. */
	async function leftOnTwoHosts(s: Service, h: UploadHarness): Promise<string[]> {
		s.world.hostOf.set(OTHER_CHANNEL, OTHER_HOST);
		mkdirSync(h.local(h.at("other")));
		const first = await startUpload(s, h.dir, [file("one.bin", big)]);
		await sendPart(s, first.transferId, "one.bin", big, 50_000);
		const second = await startUpload(
			s,
			h.at("other"),
			[file("two.bin", big)],
			"ask",
			WRITER,
			OTHER_CHANNEL,
		);
		await sendPart(s, second.transferId, "two.bin", big, 50_000);
		leave(s, WRITER);
		await waitState(s, second.transferId, "two.bin", "interrupted");
		return [first.transferId, second.transferId];
	}

	it("Discard drops every upload it names before it reaches the first host", async () => {
		const { h, s } = await remote();
		const third = "01HZ0000000000000000000CH3";
		const { transferId: locked } = await startUpload(s, h.dir, TREE, "ask", BESIDE, third);
		s.world.holders.set(third, BESIDE.clientId);
		const transferIds = [locked, ...(await leftOnTwoHosts(s, h))];
		let listed = -1;
		s.world.connected = false;
		s.world.connect = async () => {
			if (listed === -1) listed = s.service.listFor().length;
			s.world.connected = true;
			return { connected: true };
		};
		await s.service.discard(AGAIN, { type: "TRANSFER_DISCARD", transferIds });
		expect(listed).toBe(1);
		expect(
			received(s.world, AGAIN.clientId, "TRANSFER_STATE").map(({ transferId, state, reason }) => [
				transferId,
				state,
				reason,
			]),
		).toEqual(transferIds.slice(1).map((transferId) => [transferId, "discarded", undefined]));
		expect(refusals(s, AGAIN)).toEqual([
			expect.objectContaining({ transferId: locked, code: "WRITE_LOCK_DENIED" }),
		]);
		expect(s.service.describe(locked)?.state).toBe("running");
		leave(s, BESIDE);
		s.world.holders.set(third, null);
		await s.service.discard(AGAIN, { type: "TRANSFER_DISCARD", transferIds: [locked] });
		await waitFor(() => {
			expect(temporaries(h)).toEqual([]);
			expect(temporaries(h, h.at("other"))).toEqual([]);
		});
	});

	it("a resume whose window left stops there: no other host is connected for it", async () => {
		const { h, s } = await remote();
		const transferIds = await leftOnTwoHosts(s, h);
		s.world.connected = false;
		s.world.away.add(HOST).add(OTHER_HOST);
		s.world.connect = async (hostId) => {
			leave(s, AGAIN);
			s.world.connected = true;
			s.world.away.delete(hostId);
			return { connected: true };
		};
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds });
		expect(s.world.connects).toEqual([HOST]);
		expect(s.service.listFor().map((upload) => upload.state)).toEqual([
			"interrupted",
			"interrupted",
		]);
	});

	it.each(["one part failed", "its window left"])(
		"a preparation holds the upload until all its work has ended: %s",
		async (row) => {
			const { h, s } = await remote();
			const { transferId } = await startUpload(s, h.dir, [
				file("one.bin", big),
				file("two.bin", big),
			]);
			await sendPart(s, transferId, "one.bin", big, 50_000);
			await sendPart(s, transferId, "two.bin", big, 50_000);
			leave(s, WRITER);
			await waitState(s, transferId, "two.bin", "interrupted");
			await quiet();
			let failing = row === "one part failed";
			const waiting = gate();
			const go = gate();
			cleanups.push(() => go.resolve());
			s.world.wrap = (backend) => ({
				stat: async (path) => {
					if (path.includes("one.bin.") && failing) {
						throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
					}
					if (path.includes("two.bin.")) {
						waiting.resolve();
						await go.promise;
					}
					return backend.stat(path);
				},
			});
			const first = resume(s, AGAIN, transferId);
			await waiting.promise;
			if (row === "its window left") leave(s, AGAIN);
			await quiet();
			await resume(s, BESIDE, transferId);
			expect(refusals(s, BESIDE)).toEqual([
				expect.objectContaining({ transferId, code: "NOT_THE_SENDER" }),
			]);
			go.resolve();
			await first;
			failing = false;
			await resume(s, BESIDE, transferId);
			expect(refusals(s, BESIDE)).toHaveLength(1);
			await waitState(s, transferId, "one.bin", "sending");
		},
	);

	it("a file placed while a resume looked at its temporary stays placed, its bytes counted", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [
			file("asked.txt", small),
			file("big.bin", big),
		]);
		await waitState(s, transferId, "asked.txt", "sending");
		// It appears once the start has looked: a conflict when its bytes are there.
		writeFileSync(h.local(h.at("asked.txt")), "there");
		await sendFile(s, transferId, "asked.txt", small);
		await waitState(s, transferId, "asked.txt", "conflict");
		await sendPart(s, transferId, "big.bin", big, 50_000);
		leave(s, WRITER);
		await waitState(s, transferId, "big.bin", "interrupted");
		await quiet();
		const looks = holdLooks(s);
		const asked = resume(s, AGAIN, transferId);
		// Both temporaries are being looked at, the one of the file answered next included.
		await waitFor(() => expect(looks.looks.count).toBe(2));
		s.service.resolve(READER, {
			type: "TRANSFER_RESOLVE",
			transferId,
			scope: 0,
			action: "replace",
		});
		await waitState(s, transferId, "asked.txt", "placed");
		looks.go();
		await asked;
		expect(itemOf(s, transferId, "asked.txt")).toMatchObject({
			state: "placed",
			acked: small.length,
		});
		expect(s.service.describe(transferId)?.totals).toMatchObject({ acked: 55_000 });
		expect(readFileSync(h.local(h.at("asked.txt")))).toEqual(small);
	});

	it("a file retried as a resume reaches the host is not left out by that resume", async () => {
		const { h, s } = await remote();
		const transferId = await left(s, h);
		// Past the time the hub keeps what it held on the host for the window that left.
		await quiet();
		// Asked for the upload's files on the host, once: another window retries one meanwhile.
		s.world.wrap = () => {
			s.world.wrap = null;
			void s.service.retry(BESIDE, { type: "TRANSFER_RETRY", transferId, scope: 1 });
			return {};
		};
		await s.service.resume(AGAIN, {
			type: "TRANSFER_RESUME",
			transferIds: [transferId],
			files: [{ transferId, itemId: 1, action: "skip", why: "gone" }],
		});
		expect(await waitState(s, transferId, "d/big.bin", "sending")).toMatchObject({
			acked: 100_000,
		});
		await sendFile(s, transferId, "d/big.bin", big, 64 * 1024, AGAIN);
		await waitState(s, transferId, "d/big.bin", "placed");
		expect(readFileSync(h.local(h.at("d", "big.bin")))).toEqual(big);
	});

	it.each([
		"once its window may type again",
		"once the window that may type retries it",
		"once its window may type again, the lock lost while the hub looked at the host",
		"at the next connection, its window allowed to type again before it",
	])("after the host's reconnection an upload goes on only %s", async (row) => {
		const { h, s } = await remote();
		const placing = gate();
		cleanups.push(() => placing.resolve());
		const down = () =>
			new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
		s.world.wrap = (backend) => ({
			mkdirs: async (paths) => {
				if (!s.world.linkDown) await placing.promise;
				if (s.world.linkDown) throw down();
				return backend.mkdirs(paths);
			},
			place: async () => {
				s.world.linkDown = true;
				placing.resolve();
				throw down();
			},
		});
		const { transferId } = await startUpload(s, h.dir, [
			dir("d"),
			file("small.txt", small),
			file("big.bin", big),
		]);
		await sendPart(s, transferId, "big.bin", big, 50_000);
		await sendFile(s, transferId, "small.txt", small);
		for (const path of ["d", "small.txt", "big.bin"]) {
			await waitState(s, transferId, path, "interrupted");
		}
		s.world.wrap = null;
		s.world.linkDown = false;
		const told = received(s.world, WRITER.clientId, "TRANSFER_PROGRESS").length;
		if (row.endsWith("host")) {
			const looks = holdLooks(s);
			s.service.hostConnected(HOST);
			await looks.waiting;
			s.world.holder = READER.clientId;
			looks.go();
		} else {
			const looks = holdLooks(s);
			looks.go();
			s.world.holder = READER.clientId;
			s.service.hostConnected(HOST);
			await quiet();
			expect(looks.looks.count).toBe(0);
		}
		await quiet();
		// Nor is a file announced as sent: its window sends bytes once told so.
		for (const said of received(s.world, WRITER.clientId, "TRANSFER_PROGRESS").slice(told)) {
			for (const item of said.items as { state: string }[]) expect(item.state).toBe("interrupted");
		}
		expect(existsSync(h.local(h.at("d")))).toBe(false);
		expect(existsSync(h.local(h.at("small.txt")))).toBe(false);
		expect(itemsOf(s, transferId).map((item) => item.state)).toEqual([
			"interrupted",
			"interrupted",
			"interrupted",
		]);
		expect(s.service.describe(transferId)?.state).toBe("running");
		if (row.endsWith("retries it")) {
			await s.service.retry(READER, { type: "TRANSFER_RETRY", transferId, scope: "upload" });
			await waitState(s, transferId, "small.txt", "placed");
			await quiet();
			expect(itemOf(s, transferId, "big.bin").state).toBe("queued");
		}
		const next = row.startsWith("at the next");
		if (next) s.world.connected = false;
		s.world.holder = WRITER.clientId;
		s.service.lockChanged(CHANNEL);
		if (next) {
			await quiet();
			expect(itemOf(s, transferId, "big.bin").state).toBe("interrupted");
			s.world.connected = true;
			s.service.hostConnected(HOST);
		}
		await sendFile(s, transferId, "big.bin", big);
		await waitFor(() => expect(s.service.describe(transferId)?.state).toBe("done"));
		expect(existsSync(h.local(h.at("d")))).toBe(true);
		expect(readFileSync(h.local(h.at("small.txt")))).toEqual(small);
		expect(readFileSync(h.local(h.at("big.bin")))).toEqual(big);
		// Its end is said once, whatever the lock does next.
		await quiet();
		s.service.lockChanged(CHANNEL);
		await quiet();
		expect(received(s.world, WRITER.clientId, "TRANSFER_DONE")).toHaveLength(1);
	});

	it("a file stopped by a lost link is said so at the reconnection, whoever may type then", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		await quiet();
		// The connection its file goes over is lost, and no chunk was under way to say so.
		s.world.linkDown = true;
		s.world.holder = READER.clientId;
		s.service.hostConnected(HOST);
		await waitFor(() =>
			expect(received(s.world, READER.clientId, "TRANSFER_PROGRESS").at(-1)).toMatchObject({
				items: [{ itemId: 0, state: "interrupted" }],
			}),
		);
	});

	it("a host that comes back while the hub looks at an upload is not looked at twice at once, and the upload goes on", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		const waiting = gate();
		const go = gate();
		cleanups.push(() => go.resolve());
		let looks = 0;
		s.world.wrap = (backend) => ({
			stat: async (path) => {
				if (path.endsWith(".partial") && ++looks === 1) {
					waiting.resolve();
					await go.promise;
					throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
				}
				return backend.stat(path);
			},
		});
		const reconnect = async () => {
			s.world.linkDown = true;
			s.service.hostConnected(HOST);
			await quiet();
			s.world.linkDown = false;
			s.service.hostConnected(HOST);
			await quiet();
		};
		await reconnect();
		await waiting.promise;
		await reconnect();
		expect(looks).toBe(1);
		go.resolve();
		await sendFile(s, transferId, "big.bin", big);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin")))).toEqual(big);
	});

	it("a start whose window left while its folder was listed removes nothing there", async () => {
		const { h, s } = await remote();
		const leftover = h.local(h.at(".stray.txt.0123456789abcdef.partial"));
		writeFileSync(leftover, "x");
		const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
		utimesSync(leftover, old, old);
		s.world.wrap = (backend) => ({
			list: async (path) => {
				const listed = await backend.list(path);
				leave(s, WRITER);
				return listed;
			},
		});
		await s.service.start(WRITER, {
			type: "TRANSFER_START",
			requestId: "a",
			channelId: CHANNEL,
			dir: h.dir,
			items: TREE,
			onConflict: "ask",
		});
		await quiet();
		expect(existsSync(leftover)).toBe(true);
		expect(s.service.listFor()).toEqual([]);
	});

	it.each(["could not be read", "is a file now"])(
		"a start that names an upload discarded meanwhile is told that it is gone, though its folder %s",
		async (row) => {
			const { h, s } = await remote();
			const transferId = await left(s, h);
			s.world.wrap = (backend) => ({
				stat: async (path) => {
					if (path !== h.dir) return backend.stat(path);
					await s.service.discard(READER, {
						type: "TRANSFER_DISCARD",
						transferIds: [transferId],
					});
					if (row === "is a file now") return { ...(await backend.stat(path)), kind: "file" };
					throw new FileAccessError("PERMISSION_DENIED", "Permission denied");
				},
			});
			expect(await refusedStart(s, h.dir, TREE, AGAIN, transferId)).toMatchObject({
				code: "TRANSFER_NOT_FOUND",
			});
		},
	);

	it("a resume reaches no host for an upload whose terminal's lock moved while another host was connected", async () => {
		const { h, s } = await remote();
		const transferIds = await leftOnTwoHosts(s, h);
		s.world.away.add(HOST).add(OTHER_HOST);
		s.world.connect = async (hostId) => {
			s.world.holders.set(OTHER_CHANNEL, READER.clientId);
			s.world.away.delete(hostId);
			return { connected: true };
		};
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds });
		expect(s.world.connects).toEqual([HOST]);
		expect(refusals(s, AGAIN)).toEqual([
			expect.objectContaining({ transferId: transferIds[1], code: "WRITE_LOCK_DENIED" }),
		]);
	});

	it("a resume that fails says what it left out before that", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [
			file("one.bin", big),
			file("two.bin", big),
		]);
		await sendPart(s, transferId, "one.bin", big, 50_000);
		await sendPart(s, transferId, "two.bin", big, 50_000);
		leave(s, WRITER);
		await waitState(s, transferId, "two.bin", "interrupted");
		await quiet();
		s.world.wrap = (backend) => ({
			stat: async (path) => {
				if (!path.endsWith(".partial")) return backend.stat(path);
				throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
			},
		});
		await s.service.resume(AGAIN, {
			type: "TRANSFER_RESUME",
			transferIds: [transferId],
			files: [{ transferId, itemId: 0, action: "skip", why: "gone" }],
		});
		// The window that asked is told too, though it does not show the upload's terminal.
		for (const { clientId } of [READER, AGAIN]) {
			expect(received(s.world, clientId, "TRANSFER_PROGRESS").at(-1)).toMatchObject({
				items: [{ itemId: 0, state: "skipped" }],
			});
			expect(received(s.world, clientId, "TRANSFER_STATE").at(-1)).toMatchObject({
				state: "interrupted",
				reason: "host_unreachable",
			});
		}
		expect(s.service.describe(transferId)?.state).toBe("interrupted");
	});

	it.each(["the host cannot be connected", "the connection is lost as the hub looks at the host"])(
		"a window hears that its resume failed each time, the others once: %s (#1515)",
		async (row) => {
			const { h, s } = await remote();
			const transferId = await left(s, h);
			await quiet();
			if (row === "the host cannot be connected") {
				s.world.connected = false;
				s.world.connect = async () => ({ connected: false, reason: "host_unreachable" });
			} else {
				s.world.wrap = (backend) => ({
					stat: async (path) => {
						if (!path.endsWith(".partial")) return backend.stat(path);
						throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
					},
				});
			}
			const failed = {
				type: "TRANSFER_STATE",
				transferId,
				channelId: CHANNEL,
				hostId: HOST,
				state: "interrupted",
				reason: "host_unreachable",
			};
			const states = (window: TransferRequester) =>
				received(s.world, window.clientId, "TRANSFER_STATE").filter((said) => "reason" in said);
			const heard = () => [states(AGAIN), states(BESIDE), states(READER)];
			await resume(s, AGAIN, transferId);
			expect(heard()).toEqual([[failed], [], [failed]]);
			await resume(s, AGAIN, transferId);
			expect(heard()).toEqual([[failed, failed], [], [failed]]);
			// Another window, which never heard of it.
			await resume(s, BESIDE, transferId);
			expect(heard()).toEqual([[failed, failed], [failed], [failed]]);
			// Nor does what the hub says in batches repeat it.
			await quiet();
			expect(heard()).toEqual([[failed, failed], [failed], [failed]]);
		},
	);

	it("a resume of an upload that ended does not say it done again", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [file("small.txt", small)]);
		await sendFile(s, transferId, "small.txt", small);
		const said = () => received(s.world, READER.clientId, "TRANSFER_DONE").length;
		await waitFor(() => expect(said()).toBe(1));
		await resume(s, WRITER, transferId);
		await quiet();
		expect(refusals(s, WRITER)).toEqual([]);
		expect(said()).toBe(1);
	});

	it("an upload that ended while it waited for the lock is not said done again", async () => {
		const { h, s } = await remote();
		s.world.wrap = () => ({
			place: async () => {
				s.world.linkDown = true;
				throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
			},
		});
		const { transferId } = await startUpload(s, h.dir, [file("small.txt", small)]);
		await sendFile(s, transferId, "small.txt", small);
		await waitState(s, transferId, "small.txt", "interrupted");
		s.world.wrap = null;
		s.world.linkDown = false;
		s.world.holder = READER.clientId;
		s.service.hostConnected(HOST);
		await s.service.retry(READER, { type: "TRANSFER_RETRY", transferId, scope: "upload" });
		const said = () => received(s.world, WRITER.clientId, "TRANSFER_DONE").length;
		await waitFor(() => expect(said()).toBe(1));
		s.world.holder = WRITER.clientId;
		s.service.lockChanged(CHANNEL);
		await quiet();
		expect(said()).toBe(1);
	});

	it("a file retried while the hub looks at its temporary is sent once the hub has looked", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		s.world.linkDown = true;
		await expect(
			s.service.receive(WRITER, transferId, 0, 100_000, big.subarray(100_000, 150_000)),
		).rejects.toMatchObject({ code: "HOST_NOT_CONNECTED" });
		s.world.linkDown = false;
		const looks = holdLooks(s);
		s.service.hostConnected(HOST);
		await looks.waiting;
		await s.service.retry(WRITER, { type: "TRANSFER_RETRY", transferId, scope: "upload" });
		await quiet();
		expect(itemOf(s, transferId, "big.bin").state).toBe("queued");
		looks.go();
		await sendFile(s, transferId, "big.bin", big);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin")))).toEqual(big);
	});

	it("a start, a resume or a retry whose window left meanwhile takes nothing, and the next window can (#1493)", async () => {
		const { h, s } = await remote();
		const transferId = await left(s, h);
		const states = itemsOf(s, transferId).map((item) => item.state);
		const start = {
			type: "TRANSFER_START" as const,
			channelId: CHANNEL,
			onConflict: "ask" as const,
		};
		/** The window leaves as the hub, asked `what` of the host, gets its answer. */
		const leavingAt = (what: "stat" | "list") => {
			s.world.wrap = (backend) => ({
				[what]: async (path: string) => {
					const answer = await backend[what](path);
					s.world.wrap = null;
					leave(s, AGAIN);
					return answer;
				},
			});
		};
		for (const ask of [
			() => {
				leavingAt("stat");
				return s.service.start(AGAIN, { ...start, requestId: "a", dir: h.dir, items: TREE });
			},
			() => {
				leavingAt("list");
				return s.service.start(AGAIN, {
					...start,
					requestId: "b",
					dir: h.dir,
					items: [dir("other")],
				});
			},
			() => resume(s, AGAIN, transferId),
			() =>
				s.service.retry(AGAIN, { type: "TRANSFER_RETRY", transferId, scope: "upload" as const }),
		]) {
			s.world.gone.delete(AGAIN.clientId);
			whileConnecting(s, () => {
				if (s.world.wrap === null) leave(s, AGAIN);
			});
			await ask();
			expect(s.world.gone.has(AGAIN.clientId)).toBe(true);
			expect(s.world.sent.get(AGAIN.clientId) ?? []).toEqual([]);
			expect(itemsOf(s, transferId).map((item) => item.state)).toEqual(states);
			expect(s.service.listFor()).toEqual([
				expect.objectContaining({ transfer_id: transferId, state: "interrupted" }),
			]);
			expect(s.service.listFor()[0]).not.toMatchObject({ reason: expect.any(String) });
		}
		// Nor is it told, or a reason kept, when the connection fails after it left.
		for (const ask of [
			() => s.service.start(AGAIN, { ...start, requestId: "c", dir: h.dir, items: TREE }),
			() => resume(s, AGAIN, transferId),
			() =>
				s.service.retry(AGAIN, { type: "TRANSFER_RETRY", transferId, scope: "upload" as const }),
		]) {
			s.world.gone.delete(AGAIN.clientId);
			s.world.connected = false;
			s.world.connect = async () => {
				leave(s, AGAIN);
				return { connected: false, reason: "host_unreachable" };
			};
			await ask();
			expect(s.world.sent.get(AGAIN.clientId) ?? []).toEqual([]);
			expect(s.service.listFor()[0]).not.toMatchObject({ reason: expect.any(String) });
		}
		s.world.connected = true;
		await quiet();
		for (const said of received(s.world, READER.clientId, "TRANSFER_STATE")) {
			expect(said).not.toHaveProperty("reason");
		}
		expect(existsSync(h.local(h.at("other")))).toBe(false);
		const next = await startUpload(s, h.dir, TREE, "ask", BESIDE);
		expect(next).toMatchObject({ transferId, accepted: { joined: true } });
		await sendFile(s, transferId, "d/big.bin", big, 64 * 1024, BESIDE);
		await waitState(s, transferId, "d/big.bin", "placed");
		expect(readFileSync(h.local(h.at("d", "big.bin")))).toEqual(big);
		await sendFile(s, transferId, "small.txt", small, 64 * 1024, BESIDE);
		await waitFor(() => expect(s.service.describe(transferId)?.state).toBe("done"));
	});

	it("the hub's own resume leaves an upload whose window left meanwhile to the next one (#1493)", async () => {
		const { h, s } = await remote();
		const { transferId } = await startUpload(s, h.dir, TREE);
		await sendPart(s, transferId, "d/big.bin", big, 100_000);
		s.world.linkDown = true;
		await expect(
			s.service.receive(WRITER, transferId, 1, 100_000, big.subarray(100_000, 150_000)),
		).rejects.toMatchObject({ code: "HOST_NOT_CONNECTED" });
		s.world.linkDown = false;
		const looks = holdLooks(s);
		s.service.hostConnected(HOST);
		await looks.waiting;
		leave(s, WRITER);
		looks.go();
		await quiet();
		expect(s.service.describe(transferId)?.state).toBe("interrupted");
		const next = await startUpload(s, h.dir, TREE, "ask", BESIDE);
		expect(next).toMatchObject({ transferId, accepted: { joined: true } });
	});

	it("of two windows that resume one upload, one sends it and the other is told so (#1493)", async () => {
		const { h, s } = await remote();
		const looks = holdLooks(s);
		const transferId = await left(s, h);
		const first = resume(s, AGAIN, transferId);
		await looks.waiting;
		await quiet();
		const looked = looks.looks.count;
		s.world.holder = AGAIN.clientId;
		await resume(s, BESIDE, transferId);
		expect(refusals(s, BESIDE)).toEqual([
			expect.objectContaining({ transferId, code: "WRITE_LOCK_DENIED" }),
		]);
		s.world.holder = null;
		await resume(s, BESIDE, transferId);
		expect(refusals(s, BESIDE).at(-1)).toMatchObject({ transferId, code: "NOT_THE_SENDER" });
		expect(s.service.wouldJoin(WRITER.tokenId, CHANNEL, h.dir, TREE)).toBeNull();
		// Nor does a drop join it while the first prepares it.
		const rejoined = refusedStart(s, h.dir, TREE, BESIDE, transferId);
		expect(await rejoined).toMatchObject({ code: "TRANSFER_NOT_FOUND" });
		expect(looks.looks.count).toBe(looked);
		const own = await startUpload(s, h.dir, TREE, "ask", BESIDE);
		expect(own.accepted).toMatchObject({ joined: false });
		expect(own.transferId).not.toBe(transferId);
		expect(s.service.describe(own.transferId)?.state).toBe("running");
		expect(s.service.describe(transferId)).not.toBeNull();
		s.service.cancel(BESIDE, {
			type: "TRANSFER_CANCEL",
			transferId: own.transferId,
			scope: "upload",
		});
		looks.go();
		await first;
		expect(refusals(s, AGAIN)).toEqual([]);
		await waitState(s, transferId, "d/big.bin", "sending");
		// Once the first sends it, too.
		const before = refusals(s, BESIDE).length;
		const lookedSince = looks.looks.count;
		await resume(s, BESIDE, transferId);
		expect(refusals(s, BESIDE).slice(before)).toEqual([
			expect.objectContaining({ transferId, code: "NOT_THE_SENDER" }),
		]);
		expect(looks.looks.count).toBe(lookedSince);
		// Nor is the host reached for it, whose failure would be this upload's.
		s.world.connected = false;
		const connects = s.world.connects.length;
		const told = refusals(s, BESIDE).length;
		await resume(s, BESIDE, transferId);
		expect(refusals(s, BESIDE).slice(told)).toEqual([
			expect.objectContaining({ transferId, code: "NOT_THE_SENDER" }),
		]);
		expect(s.world.connects).toHaveLength(connects);
		s.world.connected = true;
		await sendFile(s, transferId, "d/big.bin", big, 64 * 1024, AGAIN);
		await waitState(s, transferId, "d/big.bin", "placed");
		expect(readFileSync(h.local(h.at("d", "big.bin")))).toEqual(big);
	});
});

describe("a file sent again while its earlier attempt is still ending (#1494)", () => {
	// No part of it is like another: bytes in the wrong place, or missing, would show.
	const big = createHash("shake256", { outputLength: 400_000 }).update("big").digest();

	/**
	 * A window leaves with a chunk under way, 100,000 bytes being on the host, and another takes the
	 * upload up: `end` lets that chunk's write answer, `failing` or not.
	 */
	async function sentAgain(failing: Error | null, earlierAttemptMs?: number) {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind, earlierAttemptMs === undefined ? {} : { earlierAttemptMs });
		cleanups.push(() => s.service.shutdown());
		s.world.verify = false;
		const written = gate();
		const answer = gate();
		cleanups.push(() => answer.resolve());
		let opened = 0;
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const sink = await backend.open(path, options);
				if (++opened > 1) return sink;
				return {
					write: async (data, offset) => {
						await sink.write(data, offset);
						if (offset === 0) return;
						// The host holds the bytes; its answer is late.
						written.resolve();
						await answer.promise;
						if (failing !== null) throw failing;
					},
					finish: (sha256) => sink.finish(sha256),
					abort: () => sink.abort(),
				};
			},
		});
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await waitState(s, transferId, "big.bin", "sending");
		await s.service.receive(WRITER, transferId, 0, 0, big.subarray(0, 100_000));
		const late = s.service
			.receive(WRITER, transferId, 0, 100_000, big.subarray(100_000, 200_000))
			.catch((error: unknown) => error);
		await written.promise;
		s.service.clientGone(WRITER.clientId);
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		await waitState(s, transferId, "big.bin", "sending");
		const end = async () => {
			answer.resolve();
			return late;
		};
		return { h, s, transferId, end };
	}

	it("counts none of the earlier attempt's bytes, and arrives whole", async () => {
		const { h, s, transferId, end } = await sentAgain(null);
		expect(await end()).toMatchObject({ code: "ITEM_NOT_SENDING" });
		expect(itemOf(s, transferId, "big.bin")).toMatchObject({ state: "sending", acked: 100_000 });
		await sendFile(s, transferId, "big.bin", big, 100_000, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin"))).equals(big)).toBe(true);
	});

	it("goes on when the earlier attempt's write fails", async () => {
		const { h, s, transferId, end } = await sentAgain(new Error("too late"));
		expect(await end()).toMatchObject({ code: "ITEM_NOT_SENDING" });
		expect(itemOf(s, transferId, "big.bin")).toMatchObject({ state: "sending", acked: 100_000 });
		await sendFile(s, transferId, "big.bin", big, 100_000, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin"))).equals(big)).toBe(true);
	});

	it("takes its bytes once the earlier attempt's write ended, without refusing them meanwhile", async () => {
		const { s, transferId, end } = await sentAgain(null);
		const chunk = s.service.receive(AGAIN, transferId, 0, 100_000, big.subarray(100_000, 200_000));
		await end();
		await expect(chunk).resolves.toEqual({ acked: 200_000 });
		expect(itemOf(s, transferId, "big.bin")).toMatchObject({ state: "sending", acked: 200_000 });
	});

	it("is interrupted, its bytes kept, when the earlier attempt's write never ends, and resumes once it did", async () => {
		const { h, s, transferId, end } = await sentAgain(null, 200);
		const chunk = s.service.receive(AGAIN, transferId, 0, 100_000, big.subarray(100_000, 200_000));
		await expect(chunk).rejects.toMatchObject({ code: "ITEM_NOT_SENDING" });
		expect(itemOf(s, transferId, "big.bin")).toMatchObject({
			state: "interrupted",
			acked: 100_000,
			reason: "The host is still busy with an earlier request for this file after 0.2 s",
		});
		await waitFor(() =>
			expect(received(s.world, AGAIN.clientId, "TRANSFER_PROGRESS").at(-1)?.items).toEqual([
				expect.objectContaining({ itemId: 0, state: "interrupted" }),
			]),
		);
		await end();
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		await sendFile(s, transferId, "big.bin", big, 100_000, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin"))).equals(big)).toBe(true);
	});

	it("is opened once the file the earlier attempt left between two chunks is closed", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const answer = gate();
		cleanups.push(() => answer.resolve());
		let opens = 0;
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				opens++;
				const sink = await backend.open(path, options);
				return {
					write: (data, offset) => sink.write(data, offset),
					finish: (sha256) => sink.finish(sha256),
					abort: async () => {
						await answer.promise;
						await sink.abort();
					},
				};
			},
		});
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		s.service.clientGone(WRITER.clientId);
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		await waitState(s, transferId, "big.bin", "sending");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(opens).toBe(1);
		answer.resolve();
		await sendFile(s, transferId, "big.bin", big, 100_000, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin"))).equals(big)).toBe(true);
	});

	it("waits again, when retried, for an earlier attempt that has still not opened it", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind, { earlierAttemptMs: 1000 });
		cleanups.push(() => s.service.shutdown());
		const answer = gate();
		cleanups.push(() => answer.resolve());
		let opens = 0;
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const first = ++opens === 1;
				const sink = await backend.open(path, options);
				if (first) await answer.promise;
				return sink;
			},
		});
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await waitFor(() => expect(opens).toBe(1));
		s.service.clientGone(WRITER.clientId);
		const again = () =>
			s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		await again();
		await waitState(s, transferId, "big.bin", "sending");
		await waitState(s, transferId, "big.bin", "interrupted");
		await again();
		await waitState(s, transferId, "big.bin", "sending");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(opens).toBe(1);
		answer.resolve();
		await sendFile(s, transferId, "big.bin", big, 100_000, AGAIN);
		await waitState(s, transferId, "big.bin", "placed");
		expect(readFileSync(h.local(h.at("big.bin"))).equals(big)).toBe(true);
	});

	it.each(["opens it", "fails to open it"])(
		"is sent whole when the earlier attempt %s late",
		async (row) => {
			const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
			const h = await hostOf(kind);
			const s = serviceOn(h, kind);
			cleanups.push(() => s.service.shutdown());
			const answer = gate();
			cleanups.push(() => answer.resolve());
			let opens = 0;
			let closed = 0;
			s.world.wrap = (backend) => ({
				open: async (path, options) => {
					if (++opens > 1) return backend.open(path, options);
					const sink = row === "opens it" ? await backend.open(path, options) : null;
					await answer.promise;
					if (sink === null) throw new Error("too late");
					return {
						write: (data, offset) => sink.write(data, offset),
						finish: (sha256) => sink.finish(sha256),
						abort: () => {
							closed++;
							return sink.abort();
						},
					};
				},
			});
			const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
			await waitFor(() => expect(opens).toBe(1));
			const late = s.service
				.receive(WRITER, transferId, 0, 0, big.subarray(0, 100_000))
				.catch((error: unknown) => error);
			s.service.clientGone(WRITER.clientId);
			await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
			await waitState(s, transferId, "big.bin", "sending");
			answer.resolve();
			// What the window that left was sending is not the new attempt's.
			expect(await late).toMatchObject({ code: "ITEM_NOT_SENDING" });
			await sendFile(s, transferId, "big.bin", big, 100_000, AGAIN);
			await waitState(s, transferId, "big.bin", "placed");
			expect(readFileSync(h.local(h.at("big.bin"))).equals(big)).toBe(true);
			expect(closed).toBe(row === "opens it" ? 1 : 0);
		},
	);
});

describe("a dropped link", () => {
	it("resumes by itself when the hub reconnects the host, for an upload whose window is still there", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const data = content("dropped", 300_000);
		const { transferId } = await startUpload(s, h.dir, [
			file("dropped.bin", data),
			file("cancelled.txt", content("cancelled")),
		]);
		await sendPart(s, transferId, "dropped.bin", data, 100_000);
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
		s.world.linkDown = true;
		const item = itemOf(s, transferId, "dropped.bin");
		await expect(
			s.service.receive(WRITER, transferId, item.item_id, 100_000, data.subarray(100_000, 150_000)),
		).rejects.toMatchObject({ code: "HOST_NOT_CONNECTED" });
		expect(itemOf(s, transferId, "dropped.bin")).toMatchObject({
			state: "interrupted",
			acked: 100_000,
		});

		// The hub's own reconnect: nobody asked for anything.
		s.world.linkDown = false;
		s.service.hostConnected(HOST);
		const resumed = await waitState(s, transferId, "dropped.bin", "sending");
		expect(resumed.acked).toBe(100_000);
		expect(s.world.connects).toEqual([]);
		await sendFile(s, transferId, "dropped.bin", data);
		await waitState(s, transferId, "dropped.bin", "placed");
		expect(readFileSync(h.local(h.at("dropped.bin")))).toEqual(data);
		expect(itemOf(s, transferId, "cancelled.txt").state).toBe("cancelled");
	});

	it("the hub's own resume that fails again for the same reason is said once (#1515)", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const data = content("dropped", 300_000);
		const { transferId } = await startUpload(s, h.dir, [file("dropped.bin", data)]);
		await sendPart(s, transferId, "dropped.bin", data, 100_000);
		s.world.linkDown = true;
		await expect(
			s.service.receive(WRITER, transferId, 0, 100_000, data.subarray(100_000, 150_000)),
		).rejects.toMatchObject({ code: "HOST_NOT_CONNECTED" });
		// Each time the host is back, the link drops again as the hub looks at the file.
		let looks = 0;
		s.world.wrap = (backend) => ({
			stat: async (path) => {
				if (!path.endsWith(".partial")) return backend.stat(path);
				looks++;
				s.world.linkDown = true;
				throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
			},
		});
		for (const time of [1, 2]) {
			s.world.linkDown = false;
			s.service.hostConnected(HOST);
			await waitFor(() => expect(looks).toBe(time));
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(
				received(s.world, WRITER.clientId, "TRANSFER_STATE").filter(
					(said) => said.reason === "host_unreachable",
				),
			).toHaveLength(1);
		}
	});

	it.each([
		["being written", "sent again"],
		["being checked", "placed"],
	])("its window hears that a file %s is interrupted, then that it is %s (#1520)", async (row) => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const data = content("dropped", 300_000);
		const states = () =>
			received(s.world, WRITER.clientId, "TRANSFER_PROGRESS")
				.flatMap((said) => said.items as { state: string }[])
				.map((item) => item.state)
				.filter((state, i, all) => state !== all[i - 1]);
		const lost = () => {
			s.world.linkDown = true;
			return new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
		};
		let checks = 0;
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const sink = await backend.open(path, options);
				return {
					write: (bytes, offset) => sink.write(bytes, offset),
					finish: async (sha256) => {
						if (row !== "being checked" || ++checks > 1) return sink.finish(sha256);
						// Later than what was said before it, as a host that is far away.
						await waitFor(() => expect(states().at(-1)).toBe("verifying"));
						throw lost();
					},
					abort: () => sink.abort(),
				};
			},
		});
		const { transferId } = await startUpload(s, h.dir, [file("dropped.bin", data)]);
		await sendPart(s, transferId, "dropped.bin", data, 100_000);
		if (row === "being written") {
			await waitFor(() =>
				expect(
					received(s.world, WRITER.clientId, "TRANSFER_PROGRESS").at(-1)?.items,
				).toContainEqual(expect.objectContaining({ state: "sending", acked: 100_000 })),
			);
			s.world.linkDown = true;
			await expect(
				s.service.receive(WRITER, transferId, 0, 100_000, data.subarray(100_000, 200_000)),
			).rejects.toMatchObject({ code: "HOST_NOT_CONNECTED" });
		} else await sendFile(s, transferId, "dropped.bin", data);
		await waitFor(() => expect(states().at(-1)).toBe("interrupted"));
		s.world.linkDown = false;
		s.service.hostConnected(HOST);
		if (row === "being written") {
			await waitFor(() => expect(states().at(-1)).toBe("sending"));
			await sendFile(s, transferId, "dropped.bin", data);
		}
		await waitFor(() => expect(states().at(-1)).toBe("placed"));
		expect(readFileSync(h.local(h.at("dropped.bin")))).toEqual(data);
	});

	it.each([
		["once its temporary is removed", 60_000],
		["at the latest after a while, the host not answering", 50],
	])("an upload whose file failed is done %s (#1520)", async (_, cleanupMs) => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind, { cleanupMs });
		cleanups.push(() => s.service.shutdown());
		let removing = false;
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const sink = await backend.open(path, options);
				return {
					write: async () => {
						throw new FileAccessError("FILE_ACCESS_FAILED", "The disk is full");
					},
					finish: (sha256) => sink.finish(sha256),
					abort: () => sink.abort(),
				};
			},
			remove: async (path) => {
				removing = true;
				await answered;
				await backend.remove(path);
			},
		});
		const done = () => received(s.world, WRITER.clientId, "TRANSFER_DONE");
		const data = content("a", 1000);
		const { transferId } = await startUpload(s, h.dir, [file("a.bin", data)]);
		await waitState(s, transferId, "a.bin", "sending");
		await expect(s.service.receive(WRITER, transferId, 0, 0, data)).rejects.toMatchObject({
			code: "FILE_ACCESS_FAILED",
		});
		await waitFor(() =>
			expect(received(s.world, WRITER.clientId, "TRANSFER_PROGRESS").at(-1)?.items).toContainEqual(
				expect.objectContaining({ state: "failed" }),
			),
		);
		await waitFor(() => expect(removing).toBe(true));
		if (cleanupMs === 60_000) {
			// Longer than what is gathered before it is said.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(done()).toEqual([]);
			answer();
		}
		await waitFor(() => expect(done()).toHaveLength(1));
		answer();
		await waitFor(() => expect(temporaries(h)).toEqual([]));
	});

	it("its window hears that a file failed as it was written, and the next one starts (#1520)", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		s.world.maxConcurrent = 1;
		let opens = 0;
		s.world.wrap = (backend) => ({
			open: async (path, options) => {
				const sink = await backend.open(path, options);
				const full = ++opens === 1;
				return {
					write: async (bytes, offset) => {
						if (full) throw new FileAccessError("FILE_ACCESS_FAILED", "The disk is full");
						await sink.write(bytes, offset);
					},
					finish: (sha256) => sink.finish(sha256),
					abort: () => sink.abort(),
				};
			},
		});
		const data = content("a", 1000);
		const { transferId } = await startUpload(s, h.dir, [file("a.bin", data), file("b.bin", data)]);
		await waitState(s, transferId, "a.bin", "sending");
		await expect(s.service.receive(WRITER, transferId, 0, 0, data)).rejects.toMatchObject({
			code: "FILE_ACCESS_FAILED",
		});
		await waitFor(() =>
			expect(
				received(s.world, WRITER.clientId, "TRANSFER_PROGRESS").flatMap((said) => said.items),
			).toContainEqual(
				expect.objectContaining({ itemId: 0, state: "failed", reason: "The disk is full" }),
			),
		);
		await waitFor(() =>
			expect(
				received(s.world, WRITER.clientId, "TRANSFER_PROGRESS").flatMap((said) => said.items),
			).toContainEqual(expect.objectContaining({ itemId: 1, state: "sending" })),
		);
		await sendFile(s, transferId, "b.bin", data);
		await waitFor(() =>
			expect(received(s.world, WRITER.clientId, "TRANSFER_DONE")).toHaveLength(1),
		);
	});

	it("takes what was cancelled too when a person asks for the resume", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		const data = content("left", 300_000);
		const small = content("cancelled");
		const { transferId } = await startUpload(s, h.dir, [
			file("left.bin", data),
			file("cancelled.txt", small),
		]);
		await sendPart(s, transferId, "left.bin", data, 100_000);
		s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope: 1 });
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "left.bin", "interrupted");
		await s.service.resume(AGAIN, { type: "TRANSFER_RESUME", transferIds: [transferId] });
		await sendFile(s, transferId, "cancelled.txt", small, 64 * 1024, AGAIN);
		await waitState(s, transferId, "cancelled.txt", "placed");
	});

	it("a retry that connects the host again leaves alone what was cancelled, before or meanwhile (#1447)", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const s = serviceOn(h, kind);
		cleanups.push(() => s.service.shutdown());
		s.world.maxConcurrent = 1;
		const data = content("dropped", 300_000);
		const small = content("small");
		const { transferId } = await startUpload(s, h.dir, [
			file("dropped.bin", data),
			file("before.txt", small),
			file("meanwhile.txt", small),
		]);
		const cancel = (scope: number) =>
			s.service.cancel(WRITER, { type: "TRANSFER_CANCEL", transferId, scope });
		await sendPart(s, transferId, "dropped.bin", data, 100_000);
		cancel(1);
		s.world.linkDown = true;
		await expect(
			s.service.receive(WRITER, transferId, 0, 100_000, data.subarray(100_000, 150_000)),
		).rejects.toMatchObject({ code: "HOST_NOT_CONNECTED" });
		await waitState(s, transferId, "meanwhile.txt", "interrupted");
		s.world.connect = async () => {
			cancel(2);
			s.world.linkDown = false;
			s.service.hostConnected(HOST);
			return { connected: true };
		};

		await s.service.retry(WRITER, { type: "TRANSFER_RETRY", transferId, scope: "upload" });
		await sendFile(s, transferId, "dropped.bin", data);
		await waitState(s, transferId, "dropped.bin", "placed");
		expect(s.world.connects).toEqual([HOST]);
		expect(readFileSync(h.local(h.at("dropped.bin")))).toEqual(data);
		expect(itemOf(s, transferId, "before.txt").state).toBe("cancelled");
		expect(itemOf(s, transferId, "meanwhile.txt").state).toBe("cancelled");
	});

	it("leaves alone an upload a restart or a closed connection interrupted", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s1 = serviceOn(h, kind, { store: new TransfersDAL(dbs.meta) });
		const data = content("left", 300_000);
		const restarted = await startUpload(s1, h.dir, [file("left.bin", data)]);
		await sendPart(s1, restarted.transferId, "left.bin", data, 100_000);
		s1.service.shutdown();
		const s2 = keptOn(h, kind, dbs);
		s2.service.restore();
		// One the person disconnected on purpose, its window still there.
		mkdirSync(h.local(h.at("other")));
		const closed = await startUpload(s2, h.at("other"), [file("left.bin", data)], "ask", AGAIN);
		await waitState(s2, closed.transferId, "left.bin", "sending");
		s2.service.interruptOn(HOST);

		s2.service.hostConnected(HOST);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(itemOf(s2, restarted.transferId, "left.bin").state).toBe("interrupted");
		expect(itemOf(s2, closed.transferId, "left.bin").state).toBe("interrupted");
		expect(s2.world.opened.size).toBe(1);
	});
});

describe("Discard", () => {
	it("removes an upload's temporaries and its record; placed files stay", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s = keptOn(h, kind, dbs);
		const kept = content("kept");
		const big = content("big", 200_000);
		const { transferId } = await startUpload(s, h.dir, [
			file("kept.txt", kept),
			file("big.bin", big),
		]);
		await sendFile(s, transferId, "kept.txt", kept);
		await waitState(s, transferId, "kept.txt", "placed");
		await sendPart(s, transferId, "big.bin", big, 100_000);
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "big.bin", "interrupted");
		expect(temporaries(h)).toHaveLength(1);

		await s.service.discard(AGAIN, { type: "TRANSFER_DISCARD", transferIds: [transferId] });
		expect(temporaries(h)).toEqual([]);
		expect(readFileSync(h.local(h.at("kept.txt")))).toEqual(kept);
		expect(transferRow(dbs, transferId)).toBeUndefined();
		expect(s.service.listFor()).toEqual([]);
		expect(s.service.describe(transferId)).toBeNull();
		expect(received(s.world, AGAIN.clientId, "TRANSFER_STATE").at(-1)).toMatchObject({
			transferId,
			state: "discarded",
		});
	});

	it("marks an upload to a host it cannot reach for removal at the next connection, a restart between", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s1 = serviceOn(h, kind, { store: new TransfersDAL(dbs.meta) });
		const big = content("big", 200_000);
		const { transferId } = await startUpload(s1, h.dir, [file("big.bin", big)]);
		await sendPart(s1, transferId, "big.bin", big, 100_000);
		s1.service.clientGone(WRITER.clientId);
		await waitState(s1, transferId, "big.bin", "interrupted");
		s1.world.away.add(HOST);
		s1.world.connect = async () => ({ connected: false, reason: "host_unreachable" });

		await s1.service.discard(AGAIN, { type: "TRANSFER_DISCARD", transferIds: [transferId] });
		expect(s1.world.connects).toEqual([HOST]);
		expect(temporaries(h)).toHaveLength(1);
		expect(transferRow(dbs, transferId)?.state).toBe("discarded");
		expect(s1.service.listFor()).toEqual([]);
		s1.service.shutdown();

		// The next hub knows what is to be removed there, and removes it once the host is back.
		const s2 = keptOn(h, kind, dbs);
		s2.world.away.add(HOST);
		s2.service.restore();
		expect(s2.service.listFor()).toEqual([]);
		s2.service.hostConnected(HOST);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(temporaries(h)).toHaveLength(1);
		s2.world.away.delete(HOST);
		s2.service.hostConnected(HOST);
		await waitFor(() => expect(temporaries(h)).toEqual([]));
		await waitFor(() => expect(transferRow(dbs, transferId)).toBeUndefined());
	});
});

describe("the 7-day expiry", () => {
	it("discards an upload interrupted for 7 days when the hub starts, removing its temporaries", async () => {
		const kind = LOCAL_BACKEND;
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s1 = serviceOn(h, kind, { store: new TransfersDAL(dbs.meta) });
		const big = content("big", 200_000);
		const { transferId } = await startUpload(s1, h.dir, [file("big.bin", big)]);
		await sendPart(s1, transferId, "big.bin", big, 100_000);
		s1.service.clientGone(WRITER.clientId);
		await waitState(s1, transferId, "big.bin", "interrupted");
		s1.service.shutdown();
		expect(transferRow(dbs, transferId)?.state).toBe("interrupted");

		const s2 = keptOn(h, kind, dbs);
		s2.world.now = Date.parse(transferRow(dbs, transferId)?.updated_at ?? "") + 7 * DAY_MS - 60_000;
		s2.service.restore();
		// A minute short of 7 days: kept.
		expect(s2.service.listFor()).toHaveLength(1);
		s2.service.shutdown();

		const s3 = keptOn(h, kind, dbs);
		s3.world.now = Date.parse(transferRow(dbs, transferId)?.updated_at ?? "") + 7 * DAY_MS;
		s3.service.restore();
		expect(s3.service.listFor()).toEqual([]);
		await waitFor(() => expect(temporaries(h)).toEqual([]));
		await waitFor(() => expect(transferRow(dbs, transferId)).toBeUndefined());
	});

	it("discards one nobody resumed while the hub runs, its temporaries removed at the host's next connection", async () => {
		const kind = sftpBackend("posix", ["hardlink@openssh.com"]);
		const h = await hostOf(kind);
		const dbs = openTestDatabases();
		cleanups.push(() => dbs.close());
		addHost(dbs, kind);
		const s = keptOn(h, kind, dbs);
		const big = content("big", 200_000);
		const { transferId } = await startUpload(s, h.dir, [file("big.bin", big)]);
		await sendPart(s, transferId, "big.bin", big, 100_000);
		s.service.clientGone(WRITER.clientId);
		await waitState(s, transferId, "big.bin", "interrupted");
		await waitFor(() => expect(transferRow(dbs, transferId)?.state).toBe("interrupted"));
		const since = Date.parse(transferRow(dbs, transferId)?.updated_at ?? "");
		s.world.away.add(HOST);

		s.world.now = since + 7 * DAY_MS - 1;
		s.service.expire();
		expect(s.service.listFor()).toHaveLength(1);
		s.world.now = since + 7 * DAY_MS;
		s.service.expire();
		expect(s.service.listFor()).toEqual([]);
		expect(transferRow(dbs, transferId)?.state).toBe("discarded");
		expect(temporaries(h)).toHaveLength(1);
		s.world.away.delete(HOST);
		s.service.hostConnected(HOST);
		await waitFor(() => expect(temporaries(h)).toEqual([]));
		await waitFor(() => expect(transferRow(dbs, transferId)).toBeUndefined());
	});
});

describe.each([LOCAL_BACKEND, sftpBackend("posix", ["hardlink@openssh.com"])])(
	"the sweep, over $name",
	(kind) => {
		it("removes only the temporaries of its naming that no record knows and that are over 8 days old", async () => {
			const h = await hostOf(kind);
			const s = serviceOn(h, kind);
			cleanups.push(() => s.service.shutdown());
			// One an upload knows: interrupted, its temporary kept.
			const big = content("big", 200_000);
			const known = await startUpload(s, h.dir, [file("big.bin", big)]);
			await sendPart(s, known.transferId, "big.bin", big, 100_000);
			s.service.clientGone(WRITER.clientId);
			await waitState(s, known.transferId, "big.bin", "interrupted");
			const [knownTemp] = temporaries(h);
			if (knownTemp === undefined) throw new Error("no temporary");

			const old = (Date.now() - 8 * 24 * 60 * 60_000 - 60_000) / 1000;
			// Another hub keeps an interrupted upload for 7 days.
			const recent = (Date.now() - 7 * 24 * 60 * 60_000 - 60_000) / 1000;
			const put = (name: string, at: number, folder = false) => {
				const path = join(h.local(h.dir), name);
				if (folder) mkdirSync(path);
				else writeFileSync(path, "left");
				utimesSync(path, at, at);
			};
			utimesSync(join(h.local(h.dir), knownTemp), old, old);
			put(".stray.txt.0123456789abcdef.partial", old);
			put(".young.txt.0123456789abcdef.partial", recent);
			put("notes.partial", old);
			put(".other.0123456789abcdef.part", old);
			put(".short.0123456789abcde.partial", old);
			put(".folder.0123456789abcdef.partial", old, true);

			await startUpload(s, h.dir, [file("new.txt", content("new"))], "ask", AGAIN);
			const names = readdirSync(h.local(h.dir)).sort();
			expect(names).not.toContain(".stray.txt.0123456789abcdef.partial");
			expect(names).toEqual(
				expect.arrayContaining([
					knownTemp,
					".young.txt.0123456789abcdef.partial",
					"notes.partial",
					".other.0123456789abcdef.part",
					".short.0123456789abcde.partial",
					".folder.0123456789abcdef.partial",
				]),
			);
			expect(existsSync(join(h.local(h.dir), knownTemp))).toBe(true);
		});
	},
);
