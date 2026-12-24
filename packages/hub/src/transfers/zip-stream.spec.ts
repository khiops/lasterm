import {
	appendFileSync,
	mkdirSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ExecFileBackend } from "../files/exec-files.js";
import {
	execKind,
	HOST,
	KINDS,
	LOCAL,
	type ReadBackendKind,
	type ReadHarness,
	sftpKind,
} from "../files/read-host.fixture.js";
import { machineStyle } from "../files/upload-backends.fixture.js";
import { ZipWriter, zipStream } from "./zip-stream.js";

/** An entry as the archive's directory has it, and the bytes it points to. */
interface Entry {
	readonly name: string;
	readonly bytes: string;
	readonly crc: number;
}

/** What a program that goes by the directory finds, for an archive small enough to need no ZIP64. */
function read(zip: Buffer): Entry[] {
	const end = zip.length - 22;
	if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new Error("not a whole ZIP");
	const entries: Entry[] = [];
	let at = zip.readUInt32LE(end + 16);
	for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
		expect(zip.readUInt32LE(at)).toBe(0x02014b50);
		// Names in UTF-8, stored.
		expect(zip.readUInt16LE(at + 8) & 0x0800).toBe(0x0800);
		expect(zip.readUInt16LE(at + 10)).toBe(0);
		const nameEnd = at + 46 + zip.readUInt16LE(at + 28);
		const name = zip.toString("utf8", at + 46, nameEnd);
		const crc = zip.readUInt32LE(at + 16);
		const size = zip.readUInt32LE(at + 24);
		expect(zip.readUInt32LE(at + 20)).toBe(size);
		const local = zip.readUInt32LE(at + 42);
		expect(zip.readUInt32LE(local)).toBe(0x04034b50);
		const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
		expect(zip.toString("utf8", local + 30, local + 30 + zip.readUInt16LE(local + 26))).toBe(name);
		expect(zip.readUInt16LE(local + 6)).toBe(zip.readUInt16LE(at + 8));
		if (name.endsWith("/")) expect(zip.readUInt32LE(at + 38)).toBe(0x10);
		else {
			const descriptor = [0x08074b50, crc, size, size];
			expect([0, 4, 8, 12].map((field) => zip.readUInt32LE(start + size + field))).toEqual(
				descriptor,
			);
		}
		entries.push({ name, bytes: zip.toString("utf8", start, start + size), crc });
		at = nameEnd + zip.readUInt16LE(at + 30);
	}
	expect(at).toBe(end);
	return entries;
}

const namesOf = (zip: Buffer) => read(zip).map(({ name }) => name);
const textOf = (zip: Buffer, name: string) => read(zip).find((entry) => entry.name === name)?.bytes;

/** Larger than what the connections between the hub and a client that stopped reading may hold. */
const LARGE = 32 * 1024 * 1024;

/** More than what comes before a large file in any plan here. */
const UNDER_WAY = 256 * 1024;

interface PlanItem {
	source: string;
	dest: string;
	kind: "file" | "directory";
}

/** An archive being received: `rest` is how it ended. */
interface Receiving {
	rest(): Promise<{ bytes: Buffer; whole: boolean }>;
	leave(): void;
}

let harness: ReadHarness;
let started: ReadHarness | null = null;
afterEach(async () => {
	await started?.close();
	started = null;
});

async function start(kind: ReadBackendKind): Promise<void> {
	harness = await kind.start();
	started = harness;
}

async function ask(entries: PlanItem[], skipped: { source: string; reason: string }[] = []) {
	return harness.server.inject({
		method: "POST",
		url: `/api/hosts/${HOST}/files/archive-ticket`,
		payload: { name: "www.zip", entries, skipped },
	});
}

async function urlFor(...plan: Parameters<typeof ask>): Promise<string> {
	const response = await ask(...plan);
	expect(response.statusCode, response.body).toBe(200);
	return `/api/hosts/${HOST}/files/archive?ticket=${response.json().ticket}`;
}

async function archive(...plan: Parameters<typeof ask>): Promise<Buffer> {
	const response = await harness.server.inject({ method: "GET", url: await urlFor(...plan) });
	expect(response.statusCode).toBe(200);
	return response.rawPayload;
}

/** Start receiving the archive of a plan over a real connection, and stop once a large file is under way. */
async function begin(...plan: Parameters<typeof ask>): Promise<Receiving> {
	const url = await urlFor(...plan);
	await harness.server.listen({ port: 0, host: "127.0.0.1" });
	const { port } = harness.server.server.address() as AddressInfo;
	return new Promise((resolve, reject) => {
		const request = http.get({ host: "127.0.0.1", port, path: url }, (response) => {
			const chunks: Buffer[] = [];
			response.on("error", () => {});
			let length = 0;
			response.on("data", (chunk: Buffer) => {
				chunks.push(chunk);
				const before = length;
				length += chunk.length;
				if (before >= UNDER_WAY || length < UNDER_WAY) return;
				response.pause();
				resolve({
					rest: () =>
						new Promise((ended) => {
							response.once("close", () => {
								ended({ bytes: Buffer.concat(chunks), whole: response.complete });
							});
							response.resume();
						}),
					leave: () => request.destroy(),
				});
			});
		});
		request.on("error", reject);
	});
}

const file = (name: string, dest = name): PlanItem => ({
	source: harness.at(...name.split("/")),
	dest,
	kind: "file",
});
const folder = (name: string): PlanItem => ({
	source: harness.at(...name.split("/")),
	dest: name,
	kind: "directory",
});

const running = KINDS.filter((kind) => kind.runs);
const remote: readonly ReadBackendKind[] = [sftpKind("posix"), execKind(machineStyle)];

describe("the archive of a host's files (#840)", { timeout: 60_000 }, () => {
	describe("holds exactly the plan", () => {
		it.each(running)("over $name", async (kind) => {
			await start(kind);
			mkdirSync(harness.local("www", "vide"), { recursive: true });
			writeFileSync(harness.local("www", "été.txt"), "123456789");
			writeFileSync(harness.local("www", "empty"), "");
			writeFileSync(harness.local("www", "not planned"), "x");
			const zip = await archive([
				folder("www"),
				folder("www/vide"),
				file("www/été.txt"),
				file("www/empty", "www/renamed"),
			]);
			expect(read(zip)).toEqual([
				{ name: "www/", bytes: "", crc: 0 },
				{ name: "www/vide/", bytes: "", crc: 0 },
				{ name: "www/été.txt", bytes: "123456789", crc: 0xcbf43926 },
				{ name: "www/renamed", bytes: "", crc: 0 },
			]);
		});

		it("a file's bytes as they are, read in several parts", async () => {
			await start(LOCAL);
			const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, index) => index % 251));
			writeFileSync(harness.local("data.bin"), bytes);
			const zip = await archive([file("data.bin")]);
			expect(zip.subarray(38, 38 + bytes.length).equals(bytes)).toBe(true);
			expect(read(zip)[0]?.crc).toBe(0xa745_c145);
		});

		it("a folder is written without being read, and the answer is an attachment under its name", async () => {
			await start(LOCAL);
			const issued = await harness.server.inject({
				method: "POST",
				url: `/api/hosts/${HOST}/files/archive-ticket`,
				payload: { name: 'été "1".zip', entries: [folder("gone")], skipped: [] },
			});
			expect(issued.json()).toEqual({ ticket: expect.any(String), expires_in: 60 });
			const response = await harness.server.inject({
				method: "GET",
				url: `/api/hosts/${HOST}/files/archive?ticket=${issued.json().ticket}`,
			});
			expect(namesOf(response.rawPayload)).toEqual(["gone/"]);
			expect(response.headers).toMatchObject({
				"content-type": "application/zip",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
				"content-disposition": `attachment; filename="_t_ _1_.zip"; filename*=UTF-8''%C3%A9t%C3%A9%20%221%22.zip`,
			});
		});
	});

	describe("passes the 32-bit limits", () => {
		/** The parts of an archive but the bytes of its files, which are one buffer given again and again. */
		async function partsOf(sizes: readonly number[]): Promise<Buffer[]> {
			const block = Buffer.alloc(256 * 1024 * 1024);
			function* bytes(size: number): Generator<Buffer> {
				for (let left = size; left > 0; left -= block.length) {
					yield left >= block.length ? block : block.subarray(0, left);
				}
			}
			const zip = new ZipWriter();
			const parts: Buffer[] = [];
			for (const [index, size] of sizes.entries()) {
				for await (const part of zip.stored(`${index}`, size, bytes(size))) {
					if (part.buffer !== block.buffer) parts.push(part);
				}
			}
			return [...parts, ...zip.directory(), zip.end()];
		}
		const hex = (part: Buffer | undefined, start: number, end?: number) =>
			part?.subarray(start, end).toString("hex");

		it("a file and an offset just below 4 GiB", async () => {
			// The second file's header is at 4294967247 + 31 + 16 = 0xfffffffe.
			const parts = await partsOf([4_294_967_247, 0]);
			const [local, descriptor, , , first, second, end] = parts;
			expect(parts).toHaveLength(7);
			// Version 2.0, no extra field; the descriptor's sizes on 4 bytes.
			expect(hex(local, 4, 6)).toBe("1400");
			expect(hex(local, 18, 30)).toBe("000000000000000001000000");
			expect(hex(descriptor, 8)).toBe("cfffffffcfffffff");
			expect(hex(first, 20, 32)).toBe("cfffffffcfffffff01000000");
			expect(hex(second, 30, 32)).toBe("0000");
			expect(hex(second, 42, 46)).toBe("feffffff");
			expect(end).toHaveLength(22 + 56 + 20);
		});

		it("an offset at 4 GiB less one, which says ZIP64", async () => {
			const parts = await partsOf([4_294_967_248, 0]);
			const second = parts[5];
			expect(hex(second, 4, 8)).toBe("2d002d00");
			expect(hex(second, 42, 46)).toBe("ffffffff");
			// One field of 8 bytes: the offset.
			expect(hex(second, 30, 32)).toBe("0c00");
			expect(hex(second, 47)).toBe("01000800ffffffff00000000");
		});

		it("a file of 4 GiB less one, and an archive past 4 GiB", async () => {
			const parts = await partsOf([4_294_967_295, 0]);
			const [local, descriptor, , , first, second, end] = parts;
			expect(hex(local, 4, 6)).toBe("2d00");
			expect(hex(local, 18, 30)).toBe("ffffffffffffffff01001400");
			expect(hex(local, 31)).toBe("0100100000000000000000000000000000000000");
			expect(hex(descriptor, 8)).toBe("ffffffff00000000ffffffff00000000");
			expect(hex(first, 20, 28)).toBe("ffffffffffffffff");
			expect(hex(first, 47)).toBe("01001000ffffffff00000000ffffffff00000000");
			// At 51 + 4294967295 + 24 = 0x10000004a.
			expect(hex(second, 47)).toBe("010008004a00000001000000");
			// The directory: 2 entries, 67 + 59 = 126 bytes, at 0x10000004a + 31 + 16 = 0x100000079.
			expect(hex(end, 0, 56)).toBe(
				"504b06062c000000000000002d002d00000000000000000002000000000000000200000000000000" +
					"7e000000000000007900000001000000",
			);
			// The locator: the record above, at 0x100000079 + 126 = 0x1000000f7.
			expect(hex(end, 56, 76)).toBe("504b060700000000f70000000100000001000000");
			expect(hex(end, 76)).toBe("504b05060000000002000200" + "7e000000" + "ffffffff" + "0000");
		});

		it("65,536 entries of an archive a browser receives", async () => {
			await start(LOCAL);
			const zip = await archive(Array.from({ length: 65_536 }, (_, index) => folder(`${index}`)));
			const end = zip.subarray(-98);
			expect(hex(end, 0, 4)).toBe("504b0606");
			expect(hex(end, 24, 40)).toBe("00000100000000000000010000000000");
		});

		it("a file past 4 GiB", async () => {
			const [local, descriptor, , , first] = await partsOf([4_294_967_301, 0]);
			expect(hex(local, 18, 30)).toBe("ffffffffffffffff01001400");
			expect(hex(descriptor, 8)).toBe("05000000010000000500000001000000");
			expect(hex(first, 20, 28)).toBe("ffffffffffffffff");
			expect(hex(first, 47)).toBe("0100100005000000010000000500000001000000");
		});

		it("the archive of a machine's logs has no ZIP64 at 65,535 files", async () => {
			async function* files() {
				for (let index = 0; index < 65_535; index++) yield { name: `${index}`, bytes: none() };
			}
			async function* none(): AsyncGenerator<Buffer> {}
			// Compressing that many files takes most of a minute on a busy machine.
			const deflated = vi.spyOn(ZipWriter.prototype, "deflated");
			onTestFinished(() => deflated.mockRestore());
			deflated.mockImplementation(async function* (this: ZipWriter, file) {
				yield* this.folder(file.name);
			});
			let end: Buffer | undefined;
			for await (const part of zipStream(files())) end = part;
			expect(end).toHaveLength(22);
			expect(hex(end, 0, 12)).toBe("504b050600000000ffffffff");
		});

		it.each([
			[65_534, 22, "feff", ""],
			[65_535, 98, "ffff", "ffff000000000000ffff000000000000"],
			[65_536, 98, "ffff", "00000100000000000000010000000000"],
		])("%d entries", (count, length, said, large) => {
			const zip = new ZipWriter();
			for (let index = 0; index < count; index++) for (const _ of zip.folder(`${index}`));
			for (const _ of zip.directory());
			const end = zip.end();
			expect(end).toHaveLength(length);
			expect(hex(end, length - 14, length - 10)).toBe(`${said}${said}`);
			if (large !== "") expect(hex(end, 24, 40)).toBe(large);
		});
	});

	describe("says what it left out", () => {
		it.each(running)("a file refused, and one that changes midway, over $name", async (kind) => {
			await start(kind);
			writeFileSync(harness.local("before.txt"), "before");
			writeFileSync(harness.local("large.bin"), Buffer.alloc(LARGE, "a"));
			writeFileSync(harness.local("after.txt"), "after");
			const receiving = await begin(
				[file("before.txt"), file("missing.txt"), file("large.bin"), file("after.txt")],
				[{ source: "/srv/a\nb", reason: "a link\r" }],
			);
			appendFileSync(harness.local("large.bin"), "more");
			const { bytes, whole } = await receiving.rest();
			expect(whole).toBe(true);
			expect(bytes.length).toBeGreaterThan(LARGE);
			expect(namesOf(bytes)).toEqual(["before.txt", "after.txt", "LASTERM-SKIPPED.txt"]);
			expect(textOf(bytes, "before.txt")).toBe("before");
			expect(textOf(bytes, "after.txt")).toBe("after");
			expect(textOf(bytes, "LASTERM-SKIPPED.txt")).toBe(
				"/srv/a\\u000ab\ta link\\u000d\n" +
					`${harness.at("missing.txt")}\tit does not exist\n` +
					`${harness.at("large.bin")}\tit changed while it was being read\n`,
			);
		});

		it("a file missing, and the next one read, on a host that allows one command at a time", async () => {
			harness = await execKind(machineStyle).start({ allowExec: (running) => running === 0 });
			started = harness;
			writeFileSync(harness.local("next.txt"), "next");
			const zip = await archive([file("missing.txt"), file("next.txt")]);
			expect(textOf(zip, "next.txt")).toBe("next");
			expect(textOf(zip, "LASTERM-SKIPPED.txt")).toBe(
				`${harness.at("missing.txt")}\tit does not exist\n`,
			);
		});

		it("under the first name the plan does not have, whatever its case", async () => {
			await start(LOCAL);
			writeFileSync(harness.local("f"), "f");
			const zip = await archive(
				[
					{ ...folder("x"), dest: "lasterm-skipped.txt" },
					file("f", "LASTERM-SKIPPED (2).txt"),
					file("missing", "m"),
				],
				[],
			);
			expect(namesOf(zip)).toEqual([
				"lasterm-skipped.txt/",
				"LASTERM-SKIPPED (2).txt",
				"LASTERM-SKIPPED (3).txt",
			]);
		});

		it("an empty file that changes before its last check", async () => {
			await start(LOCAL);
			writeFileSync(harness.local("empty"), "");
			harness.beforeRecheck(async (path) => appendFileSync(path, "x"));
			expect(namesOf(await archive([file("empty")]))).toEqual(["LASTERM-SKIPPED.txt"]);
		});

		it("a file written again at the same size", async () => {
			await start(LOCAL);
			writeFileSync(harness.local("same"), "old");
			harness.beforeRecheck(async (path) => {
				writeFileSync(path, "new");
				utimesSync(path, 1_000, 1_000);
			});
			expect(namesOf(await archive([file("same")]))).toEqual(["LASTERM-SKIPPED.txt"]);
		});

		it("a link and a folder planned as files", async () => {
			await start(LOCAL);
			mkdirSync(harness.local("folder"));
			symlinkSync(harness.local("folder"), harness.local("link"), "junction");
			const zip = await archive([file("link"), file("folder")]);
			expect(namesOf(zip)).toEqual(["LASTERM-SKIPPED.txt"]);
			expect(textOf(zip, "LASTERM-SKIPPED.txt")).toBe(
				`${harness.at("link")}\tit is a link, and links are not followed\n${harness.at("folder")}\tit is not a file\n`,
			);
		});

		it("a local file cut short, the last of the plan", async () => {
			await start(LOCAL);
			writeFileSync(harness.local("large.bin"), Buffer.alloc(LARGE));
			const receiving = await begin([file("large.bin")]);
			truncateSync(harness.local("large.bin"), 1);
			const { bytes, whole } = await receiving.rest();
			expect(whole).toBe(true);
			expect(namesOf(bytes)).toEqual(["LASTERM-SKIPPED.txt"]);
		});

		it.each(remote)(
			"nothing once the host is lost midway through the last file, over $name",
			async (kind) => {
				await start(kind);
				writeFileSync(harness.local("large.bin"), Buffer.alloc(LARGE));
				const receiving = await begin([file("large.bin")]);
				harness.host?.server.drop();
				const { bytes, whole } = await receiving.rest();
				expect(whole).toBe(false);
				expect(() => read(bytes)).toThrow("not a whole ZIP");
				await vi.waitFor(() => expect(harness.holding()).toBe(0));
			},
		);

		it("nothing once the host is lost just after it answered", async () => {
			await start(execKind(machineStyle));
			const { client, server } = harness.host as NonNullable<ReadHarness["host"]>;
			const answers = vi.spyOn(ExecFileBackend.prototype, "answers");
			onTestFinished(() => answers.mockRestore());
			answers.mockImplementation(async () => {
				const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
				server.drop();
				await closed;
				return true;
			});
			writeFileSync(harness.local("large.bin"), Buffer.alloc(LARGE));
			const receiving = await begin([file("large.bin"), file("missing")]);
			const { bytes, whole } = await receiving.rest();
			expect(answers).toHaveBeenCalledTimes(1);
			expect(whole).toBe(false);
			expect(() => read(bytes)).toThrow("not a whole ZIP");
		});

		it("no question more to a host whose client left during one", async () => {
			// The time a silent SFTP server is given, 10 s, shortened.
			const wait = globalThis.setTimeout;
			const timers = vi.spyOn(globalThis, "setTimeout");
			timers.mockImplementation(((run: () => void, ms?: number) =>
				wait(run, ms === 10_000 ? 400 : ms)) as typeof setTimeout);
			onTestFinished(() => timers.mockRestore());
			let commands = 0;
			let asked = false;
			harness = await sftpKind(machineStyle).start({
				sftpServer: {
					allowExec: () => {
						commands++;
						return false;
					},
					before: (request) => {
						if (request !== "REALPATH") return request === "LSTAT" ? "EIO" : undefined;
						asked = true;
						return new Promise(() => {});
					},
				},
			});
			started = harness;
			const url = await urlFor([file("fails")]);
			await harness.server.listen({ port: 0, host: "127.0.0.1" });
			const { port } = harness.server.server.address() as AddressInfo;
			const request = http.get({ host: "127.0.0.1", port, path: url });
			request.on("error", () => {});
			await vi.waitFor(() => expect(asked).toBe(true));
			request.destroy();
			await new Promise((resolve) => wait(resolve, 900));
			// The file's own, tried after SFTP failed it.
			expect(commands).toBe(1);
		});

		it.each([LOCAL, ...remote])(
			"nothing to a client that left, whose reading stops, over $name",
			async (kind) => {
				await start(kind);
				writeFileSync(harness.local("large.bin"), Buffer.alloc(LARGE));
				writeFileSync(harness.local("next.bin"), "next");
				const receiving = await begin([file("large.bin"), file("next.bin")]);
				expect(harness.holding()).toBe(1);
				// With the three places left, none remains.
				for (let place = 2; place <= 4; place++) await urlFor([]);
				expect((await ask([])).statusCode).toBe(429);
				receiving.leave();
				await vi.waitFor(() => expect(harness.holding()).toBe(0));
				await vi.waitFor(() => expect(harness.closed()).toBe(1));
				await urlFor([]);
				const read = harness.read();
				expect(read).toBeLessThan(LARGE);
				await new Promise((resolve) => setTimeout(resolve, 300));
				expect(harness.read()).toBe(read);
				expect(harness.closed()).toBe(1);
			},
		);

		it("nothing to a client that left while its first file was being opened", async () => {
			await start(LOCAL);
			writeFileSync(harness.local("first"), "first");
			writeFileSync(harness.local("next"), "next");
			const opened: string[] = [];
			let open = (): void => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			onTestFinished(open);
			harness.between(async (path) => {
				opened.push(path);
				await gate;
			});
			const url = await urlFor([file("first"), file("next")]);
			await harness.server.listen({ port: 0, host: "127.0.0.1" });
			const { port } = harness.server.server.address() as AddressInfo;
			const request = http.get({ host: "127.0.0.1", port, path: url });
			request.on("error", () => {});
			onTestFinished(() => {
				request.destroy();
			});
			await vi.waitFor(() => expect(opened).toHaveLength(1));
			request.destroy();
			await vi.waitFor(() => expect(harness.holding()).toBe(0));
			// Its own failure, once the client is gone, is no reason to go on to the next.
			unlinkSync(harness.local("first"));
			open();
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(opened).toHaveLength(1);
			expect(harness.read()).toBe(0);
		});
	});
});
