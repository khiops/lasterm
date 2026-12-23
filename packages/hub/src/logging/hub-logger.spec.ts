import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LogConfig } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { DetailFiles, type DetailFilesOptions } from "./detail-files.js";
import { HubLogger } from "./hub-logger.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeConfig(overrides: Partial<LogConfig> = {}): LogConfig {
	return {
		level: "info",
		format: "jsonl",
		output: "file",
		maxAgeDays: 30,
		maxSizeMb: 50,
		...overrides,
	};
}

function readLines(filePath: string): Record<string, unknown>[] {
	const raw = fs.readFileSync(filePath, "utf8");
	return raw
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("HubLogger", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = makeTempDir("lasterm-hub-logger-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeTempDir(tmpDir);
	});

	it("writes JSONL with ISO 8601 ts field", () => {
		const logger = new HubLogger(tmpDir, makeConfig({ format: "jsonl" }));
		logger.log("info", "hub started");

		const filePath = path.join(tmpDir, "hub.jsonl");
		expect(fs.existsSync(filePath)).toBe(true);

		const lines = readLines(filePath);
		expect(lines).toHaveLength(1);
		const entry = lines[0];
		expect(entry).toBeDefined();
		if (!entry) return;
		expect(entry.lvl).toBe("info");
		expect(entry.msg).toBe("hub started");
		// ts is ISO 8601
		expect(typeof entry.ts).toBe("string");
		expect(() => new Date(entry.ts as string)).not.toThrow();
		expect(new Date(entry.ts as string).toISOString()).toBe(entry.ts);
	});

	it("keeps file output as JSONL when text format is configured", () => {
		const logger = new HubLogger(tmpDir, makeConfig({ format: "text", output: "file" }));
		logger.log("warn", "hub started", { port: 4100, component: "server core" });

		const filePath = path.join(tmpDir, "hub.jsonl");
		const lines = readLines(filePath);
		expect(lines).toHaveLength(1);
		expect(lines[0]?.lvl).toBe("warn");
		expect(lines[0]?.msg).toBe("hub started");
		expect(lines[0]?.port).toBe(4100);
		expect(lines[0]?.component).toBe("server core");
	});

	it("writes human-readable text to stderr when text format is configured", () => {
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const logger = new HubLogger(tmpDir, makeConfig({ format: "text", output: "both" }));

		logger.log("warn", "hub\nstarted", { port: 4100, component: "server core" });

		expect(stderrSpy).toHaveBeenCalledTimes(1);
		expect(stderrSpy).toHaveBeenCalledWith(
			expect.stringMatching(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z WARN hub started port=4100 component="server core"\n$/,
			),
		);
		const lines = readLines(path.join(tmpDir, "hub.jsonl"));
		expect(lines[0]?.msg).toBe("hub\nstarted");
	});

	it("writes structured JSONL to stderr by default", () => {
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const logger = new HubLogger(tmpDir, makeConfig({ output: "stderr" }));

		logger.log("info", "hub started", { port: 4100 });

		expect(stderrSpy).toHaveBeenCalledTimes(1);
		const line = stderrSpy.mock.calls[0]?.[0];
		expect(typeof line).toBe("string");
		if (typeof line !== "string") return;
		expect(line.endsWith("\n")).toBe(true);
		const entry = JSON.parse(line) as Record<string, unknown>;
		expect(entry.lvl).toBe("info");
		expect(entry.msg).toBe("hub started");
		expect(entry.port).toBe(4100);
		expect(fs.existsSync(path.join(tmpDir, "hub.jsonl"))).toBe(false);
	});

	it("filters out entries below configured level", () => {
		const logger = new HubLogger(tmpDir, makeConfig({ level: "warn" }));
		logger.log("debug", "filtered");
		logger.log("info", "also filtered");
		logger.log("warn", "visible");
		logger.log("error", "also visible");

		const filePath = path.join(tmpDir, "hub.jsonl");
		const lines = readLines(filePath);
		expect(lines).toHaveLength(2);
		expect(lines[0]?.lvl).toBe("warn");
		expect(lines[1]?.lvl).toBe("error");
	});

	it.each(["debug", "trace"] as const)(
		"keeps %s records out of hub.jsonl, and on stderr when configured there (#1339)",
		(level) => {
			const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const logger = new HubLogger(tmpDir, makeConfig({ level, format: "text", output: "both" }));
			logger.log(level, "local agent trace", { component: "lasterm-agent" });
			logger.log("info", "visible info");

			const lines = readLines(path.join(tmpDir, "hub.jsonl"));
			expect(lines.map(({ msg }) => msg)).toEqual(["visible info"]);
			expect(stderrSpy).toHaveBeenCalledWith(
				expect.stringContaining(`${level.toUpperCase()} local agent trace component=lasterm-agent`),
			);
		},
	);

	it("suppresses debug records when configured at info level", () => {
		const logger = new HubLogger(tmpDir, makeConfig({ level: "info" }));
		logger.log("debug", "hidden trace");
		logger.log("info", "visible info");

		const lines = readLines(path.join(tmpDir, "hub.jsonl"));
		expect(lines).toHaveLength(1);
		expect(lines[0]?.lvl).toBe("info");
		expect(lines[0]?.msg).toBe("visible info");
	});

	it("routes debug records to stderr when stderr output is configured", () => {
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const logger = new HubLogger(
			tmpDir,
			makeConfig({ level: "debug", format: "text", output: "stderr" }),
		);

		logger.log("debug", "local agent trace", { connId: 1 });

		expect(stderrSpy).toHaveBeenCalledTimes(1);
		expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("DEBUG local agent trace"));
		expect(fs.existsSync(path.join(tmpDir, "hub.jsonl"))).toBe(false);
	});

	it("rotates to hub.jsonl.old when size exceeds 10 MB", () => {
		const logger = new HubLogger(tmpDir, makeConfig());
		const filePath = path.join(tmpDir, "hub.jsonl");
		const oldPath = path.join(tmpDir, "hub.jsonl.old");

		// Pre-seed file to just over 10 MB
		const tenMbPlusOne = 10 * 1024 * 1024 + 1;
		fs.writeFileSync(filePath, Buffer.alloc(tenMbPlusOne, "x"), { mode: 0o600 });

		logger.log("info", "triggers rotation");

		// Original file should now be hub.jsonl.old (or have been replaced)
		expect(fs.existsSync(oldPath)).toBe(true);
		// New hub.jsonl should exist and be small
		expect(fs.existsSync(filePath)).toBe(true);
		expect(fs.statSync(filePath).size).toBeLessThan(tenMbPlusOne);
	});

	it("spreads extra fields into the entry", () => {
		const logger = new HubLogger(tmpDir, makeConfig());
		logger.log("error", "crash", { code: 500, component: "ws" });

		const filePath = path.join(tmpDir, "hub.jsonl");
		const lines = readLines(filePath);
		expect(lines[0]?.code).toBe(500);
		expect(lines[0]?.component).toBe("ws");
	});

	it("creates logsDir on first write if missing", () => {
		const subDir = path.join(tmpDir, "nested", "logs");
		expect(fs.existsSync(subDir)).toBe(false);

		const logger = new HubLogger(subDir, makeConfig());
		logger.log("info", "init");

		expect(fs.existsSync(path.join(subDir, "hub.jsonl"))).toBe(true);
	});
});

// ─── Detailed logging's files (#1339) ─────────────────────────────────────────

describe("detail stays within its bound", () => {
	let dir: string;
	let losses: number;

	beforeEach(() => {
		dir = makeTempDir("lasterm-hub-detail-");
		losses = 0;
	});
	const made: DetailFiles[] = [];
	afterEach(async () => {
		vi.useRealTimers();
		for (const files of made.splice(0)) {
			files.finish();
			await files.flush(5_000);
		}
		await removeTempDir(dir);
	});

	const LINE = "x".repeat(99); // 100 bytes with its line break
	const filesOf = (options: Partial<DetailFilesOptions> = {}): DetailFiles => {
		const files = new DetailFiles(dir, {
			onLoss: () => {
				losses += 1;
			},
			folderBytes: 1_000,
			fileBytes: 250,
			...options,
		});
		made.push(files);
		return files;
	};
	/** Made as the hub makes it, with the bounds that ship. */
	const shipped = (): DetailFiles => {
		const files = new DetailFiles(dir, {
			onLoss: () => {
				losses += 1;
			},
		});
		made.push(files);
		return files;
	};
	/** One line at a time, so that each goes to the disk by itself. */
	async function write(files: DetailFiles, lines: readonly string[]): Promise<void> {
		for (const line of lines) {
			files.write(line);
			await files.flush(5_000);
		}
	}
	const ours = (): string[] =>
		fs
			.readdirSync(dir)
			.filter((name) => /^hub-detail\.\d{8}T\d{9}Z\.\d+\.\d+\.jsonl$/.test(name))
			.filter((name) => fs.lstatSync(path.join(dir, name)).isFile())
			.sort();
	const bytes = (): number =>
		ours().reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
	const text = (): string =>
		ours()
			.map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
			.join("");
	const numbered = (from: number, to: number): string[] =>
		Array.from({ length: to - from }, (_, i) => String(from + i).padStart(99, "-"));

	it("deletes the oldest files first and keeps the newest line", async () => {
		const files = filesOf();
		await write(files, numbered(0, 40));

		expect(bytes()).toBeLessThanOrEqual(1_000);
		expect(bytes()).toBeGreaterThan(500);
		expect(text()).toContain(numbered(39, 40)[0]);
		expect(text()).not.toContain(numbered(0, 1)[0]);
		expect(losses).toBe(0);
	});

	it("is 48,000,000 bytes a folder", async () => {
		for (let i = 0; i < 47; i += 1) {
			const name = `hub-detail.20260101T0000000${String(i).padStart(2, "0")}Z.1.1.jsonl`;
			fs.writeFileSync(path.join(dir, name), "");
			fs.truncateSync(path.join(dir, name), 1_000_000);
		}
		await write(shipped(), [LINE]);
		expect(ours()).toHaveLength(48);

		const oldest = path.join(dir, "hub-detail.20260101T000000000Z.1.1.jsonl");
		fs.appendFileSync(oldest, "x");
		await write(shipped(), [LINE]);
		expect(fs.existsSync(oldest)).toBe(false);
	});

	it("neither counts nor deletes the agent's files, look-alikes, or a link with its name", async () => {
		const kept = [
			"agent-detail.20200101T000000000Z.1.1.jsonl",
			"agent-detail.notes.jsonl",
			"agent-daemon.20200101T000000000Z.1.1.jsonl",
			"hub-detail.notes.jsonl",
			"hub-detail.20200101T000000000Z.1.1.jsonl.old",
			"hub.jsonl",
		];
		for (const name of kept) fs.writeFileSync(path.join(dir, name), "y".repeat(5_000));
		const link = path.join(dir, "hub-detail.20200101T000000000Z.1.1.jsonl");
		// A junction needs no right on Windows.
		fs.symlinkSync(os.tmpdir(), link, "junction");
		const elsewhere = path.join(dir, "elsewhere.txt");
		fs.writeFileSync(elsewhere, "e".repeat(5_000));
		const fileLink = path.join(dir, "hub-detail.20200101T000000001Z.1.1.jsonl");
		try {
			fs.symlinkSync(elsewhere, fileLink, "file");
		} catch (error) {
			// Windows gives that right to developers only.
			if (process.platform !== "win32") throw error;
			fs.symlinkSync(os.tmpdir(), fileLink, "junction");
		}
		const witness = path.join(dir, "hub-detail.20200102T000000000Z.1.1.jsonl");
		fs.writeFileSync(witness, "z".repeat(900));

		await write(filesOf(), numbered(0, 40));

		for (const name of kept) expect(fs.statSync(path.join(dir, name)).size).toBe(5_000);
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		expect(fs.lstatSync(fileLink).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(witness)).toBe(false);
		expect(text().length).toBeGreaterThan(500);
	});

	it("keeps what is written after the clock was set back 3 days, and deletes older files", async () => {
		vi.useFakeTimers({ now: new Date("2026-12-23T10:00:00.000Z"), toFake: ["Date"] });
		const files = filesOf();
		await write(files, numbered(0, 10));
		vi.setSystemTime("2026-12-20T10:00:00.000Z");
		await write(files, numbered(10, 18));

		expect(text()).toContain(numbered(17, 18)[0]);
		expect(text()).toContain(numbered(11, 12)[0]);
		expect(text()).not.toContain(numbered(0, 1)[0]);
		expect(bytes()).toBeLessThanOrEqual(1_000);
	});

	it("writes nothing more while no file can be deleted, says so once, then goes on", async () => {
		let locked = true;
		const files = filesOf({
			remove: async (file) => {
				if (locked) throw new Error("EBUSY");
				fs.unlinkSync(file);
			},
		});
		await write(files, numbered(0, 20));
		const before = ours();
		const written = bytes();
		expect(written).toBeLessThanOrEqual(1_000);
		expect(losses).toBe(1);

		await write(files, numbered(20, 25));
		expect(ours()).toEqual(before);
		expect(bytes()).toBe(written);
		expect(losses).toBe(1);

		locked = false;
		await write(files, ["room again"]);
		expect(text()).toContain("room again");
	});

	it("says a loss once for each time it records", async () => {
		const files = filesOf({ remove: async () => Promise.reject(new Error("EBUSY")) });
		await write(files, numbered(0, 20));
		expect(losses).toBe(1);
		files.finish();
		await files.flush(5_000);
		await write(files, numbered(20, 22));
		expect(losses).toBe(2);
	});

	it("says a loss when the disk has not answered for 5 seconds, with nothing more to write", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		fs.writeFileSync(path.join(dir, "hub-detail.20200101T000000000Z.1.1.jsonl"), "z".repeat(900));
		let answer: (() => void) | undefined;
		const files = filesOf({
			remove: () =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		});
		files.write("one line");
		while (answer === undefined) await new Promise((resolve) => setImmediate(resolve));
		try {
			vi.advanceTimersByTime(4_000);
			expect(losses).toBe(0);
			vi.advanceTimersByTime(2_000);
			expect(losses).toBe(1);
		} finally {
			answer();
		}
	});

	it("starts another file when the current one was deleted under it", async () => {
		const files = filesOf();
		await write(files, ["first"]);
		// Windows keeps the name of a file held open until its last handle closes.
		fs.unlinkSync(path.join(dir, ours()[0] as string));
		await write(files, ["second"]);
		expect(text()).toBe("second\n");
	});

	it("drops what a slow disk leaves waiting past its bound, and never grows with it", async () => {
		const files = filesOf({ queueBytes: 250 });
		for (const line of numbered(0, 10)) files.write(line);
		await files.flush(5_000);
		expect(losses).toBe(1);
		// Those that fitted are there, whole and in order; the last is not.
		const [first, second] = numbered(0, 2);
		expect(text().startsWith(`${first}\n${second}\n`)).toBe(true);
		expect(text()).not.toContain(numbered(9, 10)[0]);
	});
});
