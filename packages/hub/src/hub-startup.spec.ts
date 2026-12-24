import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import TOML from "@iarna/toml";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createToken,
	sweepNonPrimaryTokens,
	upsertPrimaryToken,
	validateTokenRecord,
} from "./auth.js";
import { getStateDir, loadRuntime } from "./cli.js";
import { buildDaemonSpawnPlan, DAEMON_LOG_ENV } from "./daemon-launch.js";
import { STARTUP_UNWIND_TIMEOUT_MS, startHub } from "./hub-startup.js";
import { SecurityLog } from "./logging/security-log.js";
import { usePlatformDirs } from "./platform-dirs.fixture.js";
import { createServer } from "./server.fixture.js";
import { type DatabaseManager, openDatabases, openTestDatabases } from "./storage/db.js";
import { Database } from "./storage/sqlite.js";
import { makeTempDir, removeTempDir } from "./temp-dir.fixture.js";
import { getTestTls } from "./test-tls.fixture.js";

/** What a test makes the hub's file calls do: throw, or act first. Absent, the real call runs. */
const fsHooks = vi.hoisted(() => ({
	lstat: undefined as ((path: string) => void) | undefined,
	open: undefined as ((path: string) => void) | undefined,
	/** Writes to an open descriptor; `write` puts bytes there for real. */
	write: undefined as ((write: (text: string) => void) => void) | undefined,
	/** A finished file about to take its name, by a link or a rename. */
	publish: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		lstatSync: ((path: string, ...rest: []) => {
			fsHooks.lstat?.(String(path));
			return actual.lstatSync(path, ...rest);
		}) as typeof actual.lstatSync,
		openSync: ((path: string, ...rest: [string]) => {
			fsHooks.open?.(String(path));
			return actual.openSync(path, ...rest);
		}) as typeof actual.openSync,
		writeFileSync: ((target: number | string, ...rest: [string]) => {
			if (typeof target === "number") {
				fsHooks.write?.((text) => actual.writeFileSync(target, text));
			}
			actual.writeFileSync(target, ...rest);
		}) as typeof actual.writeFileSync,
		linkSync: ((from: string, to: string) => {
			fsHooks.publish?.(String(to));
			actual.linkSync(from, to);
		}) as typeof actual.linkSync,
		renameSync: ((from: string, to: string) => {
			fsHooks.publish?.(String(to));
			actual.renameSync(from, to);
		}) as typeof actual.renameSync,
	};
});

const TEST_TLS_IDENTITY = {
	tls: { cert: "certificate", key: "key" },
	certificate: "certificate",
	spki: "test-spki",
};

// A start that completes listens for SIGTERM and SIGINT on the process; the
// ones each test's starts add are taken away again, so the file stays under
// Node's listener warning.
const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
let signalListeners = new Map<NodeJS.Signals, unknown[]>();
beforeEach(() => {
	signalListeners = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
});
afterEach(() => {
	for (const signal of SIGNALS) {
		for (const listener of process.listeners(signal)) {
			if (!signalListeners.get(signal)?.includes(listener)) process.off(signal, listener);
		}
	}
});

describe("startHub token restart sweep", () => {
	it("leaves no readable runtime record when publication fails after TLS bind", async () => {
		const stateRoot = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);
		const restoreStateRoot = usePlatformDirs({ state: stateRoot });
		const dbs = openTestDatabases();
		try {
			await expect(
				startHub(
					{},
					{
						getStateDir,
						getConfigDir: () => getStateDir(),
						acquireHubLock: () => null as never,
						initAuth: () => randomBytes(32).toString("hex"),
						createOwnerToken: () => "owner-token",
						openDatabases: () => dbs,
						createServer: async () => ({ close: async () => undefined }) as never,
						startServer: async () => "https://127.0.0.1:4321",
						addStartupCorsOrigins: () => 4321,
						persistRuntime: () => {
							throw new Error("injected failure between bind and publish");
						},
					},
				),
			).rejects.toThrow("injected failure between bind and publish");

			expect(loadRuntime()).toEqual({ kind: "absent" });
			expect(existsSync(join(getStateDir(), "runtime.json"))).toBe(false);
		} finally {
			dbs.close();
			await removeTempDir(stateRoot);
			restoreStateRoot();
		}
	});

	it("commits the sweep before constructing or binding the server", async () => {
		const dbs = openTestDatabases();
		const primaryToken = randomBytes(32).toString("hex");
		upsertPrimaryToken(dbs.meta, primaryToken);
		const pairing = createToken(dbs.meta, { label: "browser", expiresAt: null });
		const steps: string[] = [];
		const stateDir = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);

		await startHub(
			{ port: 4100 },
			{
				getStateDir: () => stateDir,
				getConfigDir: () => stateDir,
				acquireHubLock: () => null as never,
				initAuth: () => primaryToken,
				createOwnerToken: () => "owner-token",
				resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
				openDatabases: () => dbs,
				sweepNonPrimaryTokens: (db) => {
					steps.push("sweep");
					sweepNonPrimaryTokens(db);
				},
				createServer: async () => {
					steps.push("create-server");
					return {} as never;
				},
				startServer: async () => {
					steps.push("listen");
					expect(validateTokenRecord(dbs.meta, pairing.token)).toEqual({
						status: "invalid",
						reason: "swept",
					});
					return "http://127.0.0.1:4100";
				},
				addStartupCorsOrigins: () => 4100,
				persistRuntime: () => undefined,
				deleteRuntime: () => false,
			},
		);

		expect(steps).toEqual(["sweep", "create-server", "listen"]);
		dbs.close();
	});

	it("announces the same SPKI that it published for the TLS listener", async () => {
		const dbs = openTestDatabases();
		const stateDir = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);
		let announced: { address: string; port: number; spki: string } | undefined;

		await startHub(
			{
				port: 4100,
				announce: (details) => {
					announced = details;
				},
			},
			{
				getStateDir: () => stateDir,
				getConfigDir: () => stateDir,
				acquireHubLock: () => null as never,
				initAuth: () => randomBytes(32).toString("hex"),
				createOwnerToken: () => "owner-token",
				resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
				openDatabases: () => dbs,
				createServer: async () => ({}) as never,
				startServer: async () => "https://127.0.0.1:4100",
				addStartupCorsOrigins: () => 4100,
				persistRuntime: () => undefined,
				deleteRuntime: () => false,
			},
		);

		expect(announced).toMatchObject({
			address: "https://127.0.0.1:4100",
			port: 4100,
			spki: TEST_TLS_IDENTITY.spki,
		});
		dbs.close();
	});

	it("shuts down gracefully when the launcher's stdin closes (#188)", async () => {
		const dbs = openTestDatabases();
		const stateDir = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);
		const stdin = new PassThrough();
		const close = vi.fn(async () => undefined);
		const deleteRuntime = vi.fn(() => true);
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		try {
			await startHub(
				{ port: 4100, shutdownWhenClosed: stdin },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => null as never,
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => dbs,
					createServer: async () => ({ close, log: { error: vi.fn() } }) as never,
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: () => undefined,
					deleteRuntime,
				},
			);
			expect(close).not.toHaveBeenCalled();

			stdin.end();

			await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
			expect(close).toHaveBeenCalledTimes(1);
			expect(deleteRuntime).toHaveBeenCalledTimes(1);
		} finally {
			exit.mockRestore();
		}
	});

	it("refuses startup before server construction when the sweep column is missing", async () => {
		const meta = new Database(":memory:");
		meta.exec(`CREATE TABLE auth_tokens (
			id TEXT PRIMARY KEY,
			token_hash TEXT NOT NULL UNIQUE,
			label TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT,
			revoked_at TEXT,
			last_used_at TEXT
		)`);
		const spool = new Database(":memory:");
		const createServer = vi.fn();
		const stateDir = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);

		await expect(
			startHub(
				{ port: 4100 },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => null as never,
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => ({
						meta,
						spool,
						close: async () => {
							meta.close();
							spool.close();
						},
					}),
					createServer,
				},
			),
		).rejects.toMatchObject({ code: "AUTH_TOKEN_SWEEP_FAILED" });

		expect(createServer).not.toHaveBeenCalled();
	});

	it("refuses startup before server construction when the database is unreadable", async () => {
		const dbs = openTestDatabases();
		dbs.meta.close();
		const createServer = vi.fn();
		const stateDir = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);

		await expect(
			startHub(
				{ port: 4100 },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => null as never,
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => dbs,
					createServer,
				},
			),
		).rejects.toMatchObject({ code: "AUTH_TOKEN_SWEEP_FAILED" });

		expect(createServer).not.toHaveBeenCalled();
	});
});

// The key that names this hub to its agent daemons lives in the directory it
// locked, and has to reach the server that hands it to them (#127).
describe("startHub carries the hub key", () => {
	function startWith(stateDir: string, createServer: (options: { hubKey?: string }) => unknown) {
		const dbs = openTestDatabases();
		return startHub(
			{ port: 4100, logging: true },
			{
				getStateDir: () => stateDir,
				getConfigDir: () => stateDir,
				acquireHubLock: () => null as never,
				initAuth: () => randomBytes(32).toString("hex"),
				createOwnerToken: () => "owner-token",
				resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
				openDatabases: () => dbs,
				createServer: async (options) => createServer(options) as never,
				startServer: async () => "https://127.0.0.1:4100",
				addStartupCorsOrigins: () => 4100,
				persistRuntime: () => undefined,
				deleteRuntime: () => false,
			},
		).finally(() => dbs.close());
	}

	it("reads it from the directory it locked, hands it to the server, and keeps it across restarts", async () => {
		const stateDir = makeTempDir("lasterm-startup-key-");
		try {
			const handed: (string | undefined)[] = [];
			const createServer = (options: { hubKey?: string }) => {
				handed.push(options.hubKey);
				return {};
			};

			await startWith(stateDir, createServer);
			await startWith(stateDir, createServer);

			const stored = readFileSync(join(stateDir, "hub-key"), "utf8");
			expect(stored).toMatch(/^[0-9a-f]{64}$/);
			expect(handed).toEqual([stored, stored]);
			// Written nowhere a log is kept.
			const hubLog = readFileSync(join(stateDir, "logs", "hub.jsonl"), "utf8");
			expect(hubLog).toContain("hub started");
			expect(hubLog).not.toContain(stored);
		} finally {
			await removeTempDir(stateDir);
		}
	});

	it("refuses to start on a malformed key, naming the file, before any server exists", async () => {
		const stateDir = makeTempDir("lasterm-startup-key-");
		try {
			const keyPath = join(stateDir, "hub-key");
			writeFileSync(keyPath, "garbage");
			const createServer = vi.fn(() => ({}));

			await expect(startWith(stateDir, createServer)).rejects.toThrow(keyPath);

			expect(createServer).not.toHaveBeenCalled();
			expect(readFileSync(keyPath, "utf8")).toBe("garbage");
		} finally {
			await removeTempDir(stateDir);
		}
	});
});

// The lock, the databases and the runtime record name one directory. A record
// published wherever the resolver points after startup's asynchronous work would
// advertise a hub in a directory whose lock it does not hold, and `stop` or the
// launcher reading that directory would find a hub that is not there.
describe("startHub carries the directory it locked", () => {
	it("publishes and withdraws the record where it took the lock, whatever the environment says later", async () => {
		const root = join(tmpdir(), `lasterm-carry-${randomBytes(8).toString("hex")}`);
		const restoreFirst = usePlatformDirs({ state: join(root, "first") });
		let restoreSecond: (() => void) | undefined;
		const lockedDir = getStateDir();
		const dbs = openTestDatabases();
		const failure = new Error("injected failure after runtime publication");
		const locked: string[] = [];
		let publishedIn: string[] = [];
		const serverOptions: { configDir?: string; logsDir?: string }[] = [];
		const recordIn = (dir: string) => existsSync(join(dir, "runtime.json"));
		try {
			await expect(
				startHub(
					{
						port: 4100,
						announce: () => {
							publishedIn = [lockedDir, getStateDir()].filter(recordIn);
							throw failure;
						},
					},
					{
						getConfigDir: () => join(root, "config"),
						acquireHubLock: (dir) => {
							locked.push(dir);
							return null as never;
						},
						initAuth: () => randomBytes(32).toString("hex"),
						createOwnerToken: () => "owner-token",
						resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
						openDatabases: () => dbs,
						createServer: async (options) => {
							serverOptions.push(options);
							// The environment moves while startup is awaiting.
							restoreSecond = usePlatformDirs({ state: join(root, "second") });
							return { close: async () => undefined } as never;
						},
						startServer: async () => "https://127.0.0.1:4100",
						addStartupCorsOrigins: () => 4100,
					},
				),
			).rejects.toThrow(failure);

			expect(getStateDir()).not.toBe(lockedDir);
			expect(locked).toEqual([lockedDir]);
			expect(publishedIn).toEqual([lockedDir]);
			// Withdrawn from the directory it was published in, on the way out.
			expect(recordIn(lockedDir)).toBe(false);
			// The server reads its configuration and logs from the same places.
			expect(serverOptions).toEqual([
				expect.objectContaining({
					configDir: join(root, "config"),
					logsDir: join(lockedDir, "logs"),
				}),
			]);
		} finally {
			restoreSecond?.();
			restoreFirst();
			dbs.close();
			await removeTempDir(root);
		}
	});

	// A relative directory means whatever the working directory is at each use; the
	// lock resolved it once already, and everything else has to mean the same place.
	it("resolves a relative directory once, before anything uses it", async () => {
		const dbs = openTestDatabases();
		const name = `lasterm-relative-${randomBytes(8).toString("hex")}`;
		const cwd = process.cwd();
		const seen: string[] = [];
		process.chdir(tmpdir());
		const absolute = resolve(name);
		try {
			await startHub(
				{ port: 4100 },
				{
					getStateDir: () => name,
					getConfigDir: () => name,
					acquireHubLock: (dir) => {
						seen.push(dir);
						return null as never;
					},
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: (dir) => {
						seen.push(dir);
						return TEST_TLS_IDENTITY;
					},
					openDatabases: (dir) => {
						seen.push(dir);
						return dbs;
					},
					createServer: async () => ({}) as never,
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: (_runtime, dir) => {
						seen.push(dir);
					},
					deleteRuntime: () => false,
				},
			);

			expect(seen).toEqual([absolute, absolute, absolute, absolute]);
		} finally {
			process.chdir(cwd);
			dbs.close();
			await removeTempDir(absolute);
		}
	});
});

// Both entry points exit once startHub rejects, and that exit is what releases
// the lock. A server whose close never settles must therefore not hold the unwind:
// without a bound, the databases stay open, the error is never reported and the
// process keeps the lock for as long as the close hangs.
describe("startHub bounds the unwind of a failed start", () => {
	// No await deletes runtime too early; no bound hangs instead of reporting the start error.
	it.each(["settles", "hangs", "rejects"] as const)(
		"waits within its bound when database close %s",
		async (mode) => {
			const dbs = openTestDatabases();
			const stateDir = makeTempDir("lasterm-unwind-dbs-");
			const failure = new Error("announcement failed");
			const order: string[] = [];
			let finish!: () => void;
			let failClose!: (error: Error) => void;
			const closed = new Promise<void>((resolve, reject) => {
				finish = resolve;
				failClose = reject;
			});
			let settled = false;
			let outcome: unknown;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const started = startHub(
					{
						logging: true,
						announce: () => {
							throw failure;
						},
					},
					{
						getStateDir: () => stateDir,
						getConfigDir: () => stateDir,
						acquireHubLock: () => null as never,
						initAuth: () => randomBytes(32).toString("hex"),
						createOwnerToken: () => "owner-token",
						resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
						openDatabases: () => ({
							...dbs,
							close: () => {
								order.push("databases");
								return closed;
							},
						}),
						createServer: async () => ({ close: async () => undefined }) as never,
						startServer: async () => "https://127.0.0.1:4100",
						addStartupCorsOrigins: () => 4100,
						persistRuntime: () => undefined,
						deleteRuntime: () => {
							order.push("record");
							return true;
						},
					},
				).catch((error: unknown) => {
					settled = true;
					outcome = error;
				});
				await vi.advanceTimersByTimeAsync(STARTUP_UNWIND_TIMEOUT_MS - 1);
				expect(order).toEqual(["databases"]);
				expect(settled).toBe(false);
				if (mode === "hangs") await vi.advanceTimersByTimeAsync(1);
				else if (mode === "rejects") failClose(new Error("close failed"));
				else finish();
				await vi.advanceTimersByTimeAsync(0);
				expect(settled).toBe(true);
				await started;
				expect(outcome).toBe(failure);
				expect(order).toEqual(["databases", "record"]);
				const lines = readFileSync(join(stateDir, "logs", "hub.jsonl"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				const warning = lines.find(
					(line) => line.msg === "databases did not close while unwinding a failed start",
				);
				if (mode === "hangs")
					expect(warning).toMatchObject({ lvl: "warn", timeoutMs: STARTUP_UNWIND_TIMEOUT_MS });
				else expect(warning).toBeUndefined();
			} finally {
				finish();
				vi.useRealTimers();
				await dbs.close();
				await removeTempDir(stateDir);
			}
		},
	);

	it("closes the databases and rethrows when the server never finishes closing", async () => {
		const dbs = openTestDatabases();
		const stateDir = join(tmpdir(), `lasterm-startup-${randomBytes(8).toString("hex")}`);
		const failure = new Error("injected failure after runtime publication");
		const order: string[] = [];
		const close = vi.fn(() => {
			order.push("server");
			return new Promise<never>(() => undefined);
		});
		const databases = {
			...dbs,
			close: () => {
				order.push("databases");
				return dbs.close();
			},
		};
		let settled = false;
		let outcome: unknown;

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			void startHub(
				{
					port: 4100,
					announce: () => {
						throw failure;
					},
				},
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => null as never,
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => databases,
					createServer: async () => ({ close }) as never,
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: () => undefined,
					deleteRuntime: () => {
						order.push("record");
						return true;
					},
				},
			).then(
				() => {
					settled = true;
				},
				(error: unknown) => {
					settled = true;
					outcome = error;
				},
			);

			// Within the bound the unwind still waits: nothing is closed underneath a
			// server that may yet finish, and the record still names a live hub.
			await vi.advanceTimersByTimeAsync(STARTUP_UNWIND_TIMEOUT_MS - 1);
			expect(close).toHaveBeenCalledTimes(1);
			expect(settled).toBe(false);
			expect(order).toEqual(["server"]);

			await vi.advanceTimersByTimeAsync(1);
			expect(settled).toBe(true);
			expect(outcome).toBe(failure);
			expect(order).toEqual(["server", "databases", "record"]);
		} finally {
			vi.useRealTimers();
			await removeTempDir(stateDir);
		}
	});
});

// initAuth refuses a group-writable configuration directory, and this is the call
// that creates it. Without an explicit mode the umask decides: 002 yields 0775 and
// a first launch fails before writing auth.json. The mode is the contract between
// the two, so it is asserted here rather than left to whatever umask the host has.
describe("startHub creates the configuration directory owner-only", () => {
	it.runIf(process.platform !== "win32")(
		"creates it 0700 under a group-writable umask",
		async () => {
			const dbs = openTestDatabases();
			const root = join(tmpdir(), `lasterm-umask-${randomBytes(8).toString("hex")}`);
			const configDir = join(root, "config");
			const stateDir = join(root, "state");
			const previous = process.umask(0o002);

			try {
				await startHub(
					{ port: 4100 },
					{
						getStateDir: () => stateDir,
						getConfigDir: () => configDir,
						acquireHubLock: () => null as never,
						initAuth: () => randomBytes(32).toString("hex"),
						createOwnerToken: () => "owner-token",
						resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
						openDatabases: () => dbs,
						createServer: async () => ({}) as never,
						startServer: async () => "http://127.0.0.1:4100",
					},
				);

				expect(statSync(configDir).mode & 0o777).toBe(0o700);
			} finally {
				process.umask(previous);
				dbs.close();
				await removeTempDir(root);
			}
		},
	);

	it.runIf(process.platform !== "win32")(
		"refuses a group-writable directory before loading TLS configuration from it",
		async () => {
			const dbs = openTestDatabases();
			const root = join(tmpdir(), `lasterm-untrusted-${randomBytes(8).toString("hex")}`);
			const configDir = join(root, "config");
			const stateDir = join(root, "state");
			mkdirSync(configDir, { recursive: true, mode: 0o770 });
			chmodSync(configDir, 0o770);
			const loadTlsConfig = vi.fn();
			const initAuth = vi.fn();

			try {
				await expect(
					startHub(
						{ port: 4100 },
						{
							getStateDir: () => stateDir,
							getConfigDir: () => configDir,
							acquireHubLock: () => null as never,
							initAuth,
							loadTlsConfig,
							createOwnerToken: () => "owner-token",
							resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
							openDatabases: () => dbs,
							createServer: async () => ({}) as never,
							startServer: async () => "http://127.0.0.1:4100",
						},
					),
				).rejects.toThrow(/group- or world-writable/);

				// The point of moving the check up: nothing read the directory first.
				expect(loadTlsConfig).not.toHaveBeenCalled();
				expect(initAuth).not.toHaveBeenCalled();
			} finally {
				dbs.close();
				chmodSync(configDir, 0o700);
				await removeTempDir(root);
			}
		},
	);
});

// A state directory an earlier version made under a loose umask, or one made by
// hand, holds the databases, the TLS key and the hub key. The hub creates its own
// 0700, but only judged an existing one's mode by way of the TLS key writer, which
// refuses group write and nothing else: 0755 went unnoticed (#536).
describe("startHub holds the state directory to 0700", () => {
	// Mutations: check it before the lock, and a start that loses to a running hub
	// changes that hub's directory (#133); check it later, or not at all, and the
	// daemon's log, the TLS key and the databases land in a directory still 0755.
	it.runIf(process.platform !== "win32")(
		"tightens an existing loose one once it holds the lock, before anything is written there",
		async () => {
			const dbs = openTestDatabases();
			const root = join(tmpdir(), `lasterm-state-mode-${randomBytes(8).toString("hex")}`);
			const stateDir = join(root, "state");
			mkdirSync(stateDir, { recursive: true });
			chmodSync(stateDir, 0o755);
			const modeWhen: Record<string, string> = {};
			const modeOf = () => (statSync(stateDir).mode & 0o777).toString(8);

			try {
				await startHub(
					{ port: 4100 },
					{
						getStateDir: () => stateDir,
						getConfigDir: () => join(root, "config"),
						acquireHubLock: () => {
							modeWhen.lock = modeOf();
							return null as never;
						},
						boundDaemonLog: () => {
							modeWhen.daemonLog = modeOf();
							return false;
						},
						initAuth: () => randomBytes(32).toString("hex"),
						createOwnerToken: () => "owner-token",
						resolveHubTlsIdentity: () => {
							modeWhen.tlsKey = modeOf();
							return TEST_TLS_IDENTITY;
						},
						openDatabases: () => {
							modeWhen.databases = modeOf();
							return dbs;
						},
						createServer: async () => ({}) as never,
						startServer: async () => "https://127.0.0.1:4100",
						addStartupCorsOrigins: () => 4100,
						persistRuntime: () => undefined,
						deleteRuntime: () => false,
					},
				);

				expect(modeWhen).toEqual({
					lock: "755",
					daemonLog: "700",
					tlsKey: "700",
					databases: "700",
				});
			} finally {
				dbs.close();
				await removeTempDir(root);
			}
		},
	);
});

// `lasterm start` — what the desktop runs, and the only command the single
// executable serves — never passes `logging`, and a hub started that way used to
// write no log file at all. The security events must reach one regardless, and
// the diagnostics the other entry points ask for must stay where they were.
describe("startHub records its security events whichever entry point started it", () => {
	async function start(options: { logging?: boolean }) {
		const dbs = openTestDatabases();
		const stateDir = join(tmpdir(), `lasterm-security-${randomBytes(8).toString("hex")}`);
		const createServer = vi.fn(async (_options: { securityLog?: unknown }) => ({}) as never);
		await startHub(
			{ port: 4100, ...options },
			{
				getStateDir: () => stateDir,
				getConfigDir: () => stateDir,
				acquireHubLock: () => null as never,
				initAuth: () => randomBytes(32).toString("hex"),
				createOwnerToken: () => "owner-token",
				resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
				openDatabases: () => dbs,
				createServer,
				startServer: async () => "https://127.0.0.1:4100",
				addStartupCorsOrigins: () => 4100,
				persistRuntime: () => undefined,
				deleteRuntime: () => false,
			},
		);
		dbs.close();
		const logFile = join(stateDir, "logs", "hub.jsonl");
		const entries = existsSync(logFile)
			? readFileSync(logFile, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as Record<string, unknown>)
			: [];
		await removeTempDir(stateDir);
		return { entries, createServer };
	}

	it("writes the hub start to logs/hub.jsonl without `logging`, and nothing else", async () => {
		const { entries } = await start({});

		expect(entries).toEqual([
			expect.objectContaining({
				lvl: "info",
				msg: "security: hub start",
				event: "hub.start",
				bindAddress: "127.0.0.1",
				port: 4100,
				permissionsCheck: process.platform === "win32" ? "not_checked_on_windows" : "passed",
			}),
		]);
	});

	it("keeps the diagnostics for the entry points that ask for them", async () => {
		const { entries } = await start({ logging: true });

		expect(entries.map((entry) => entry.msg)).toEqual(["security: hub start", "hub started"]);
	});

	it("hands the same log to the server, so its routes record there too", async () => {
		const { createServer } = await start({});

		expect(createServer.mock.calls[0]?.[0].securityLog).toBeInstanceOf(SecurityLog);
	});
});

describe("a shipped hub records detail (#1339)", () => {
	const read = (dir: string, name: RegExp): Record<string, unknown>[] =>
		existsSync(dir)
			? readdirSync(dir)
					.filter((file) => name.test(file))
					.flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean))
					.map((line) => JSON.parse(line) as Record<string, unknown>)
			: [];

	const TOKEN = "a".repeat(64);
	async function run(
		config: string,
		options: { logging?: boolean },
		act: (server: FastifyInstance) => Promise<unknown> = async () => {},
	) {
		const dbs = openTestDatabases();
		const stateDir = makeTempDir("lasterm-shipped-");
		writeFileSync(join(stateDir, "config.toml"), config);
		let server: FastifyInstance | undefined;
		const printed: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
			printed.push(String(text));
			return true;
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await startHub(
				{ port: 4100, ...options },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => null as never,
					initAuth: () => TOKEN,
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => dbs,
					createServer: async (given) => {
						const { hubLogger } = given;
						hubLogger?.log("warn", "a warning");
						hubLogger?.log("debug", "a debug line");
						server = await createServer({
							...given,
							tls: getTestTls(),
							logger: false,
							skipShellDiscovery: true,
						});
						return server as never;
					},
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: () => undefined,
					deleteRuntime: () => false,
				},
			);
			try {
				await act(server as FastifyInstance);
			} finally {
				await server?.close();
			}
			const logs = join(stateDir, "logs");
			return {
				usual: read(logs, /^hub\.jsonl$/).map(({ lvl, msg }) => `${lvl} ${msg}`),
				detail: read(logs, /^hub-detail\./).map(({ msg }) => msg),
				printed: printed.join(""),
			};
		} finally {
			stderr.mockRestore();
			error.mockRestore();
			dbs.close();
			await removeTempDir(stateDir);
		}
	}
	const level = (name: string, more = "") => `[logging]\nlevel = "${name}"\n${more}`;

	it("started as the desktop starts it: its detail in its files, security events alone in hub.jsonl", async () => {
		const { usual, detail } = await run(level("trace"), {});
		expect(detail).toEqual(["detailed logging on"]);
		expect(usual).toEqual(["info security: hub start"]);
	});

	it("turned on by its switch: the same", async () => {
		const { usual, detail } = await run(level("info"), {}, async (server) => {
			const answer = await server.inject({
				method: "PUT",
				url: "/api/logging",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: { on: true },
			});
			expect(answer.statusCode).toBe(200);
		});
		expect(detail).toEqual(["detailed logging on"]);
		expect(usual).toContain("info security: hub start");
		expect(usual.filter((line) => !line.startsWith("info security: "))).toEqual([]);
	});

	it("with its security events on stderr when `output` says so", async () => {
		const { usual, detail, printed } = await run(level("trace", 'output = "stderr"\n'), {});
		expect(detail).toEqual(["detailed logging on"]);
		expect(usual).toEqual([]);
		expect(printed).toContain("security: hub start");
	});

	it.each([
		["info", ["warn a warning", "info security: hub start", "info hub started"], []],
		["warn", ["warn a warning", "info security: hub start"], []],
		[
			"debug",
			["warn a warning", "info security: hub start", "info hub started"],
			["detailed logging on"],
		],
	] as const)("started by main.ts at %s", async (name, expected, detail) => {
		const ran = await run(level(name), { logging: true });
		const watched = ["warn a warning", "info security: hub start", "info hub started"];
		expect(ran.usual.filter((line) => watched.includes(line)).sort()).toEqual([...expected].sort());
		expect(ran.usual.filter((line) => line.startsWith("debug"))).toEqual([]);
		expect(ran.detail).toEqual(detail);
	});

	it("keeps DEBUG lines on stderr for main.ts", async () => {
		const { printed } = await run(level("debug", 'output = "stderr"\n'), { logging: true });
		expect(printed).toContain("a debug line");
	});
});

describe("startHub and the daemon's log (#525)", () => {
	async function start(boundDaemonLog: () => boolean) {
		const dbs = openTestDatabases();
		const stateDir = join(tmpdir(), `lasterm-daemon-log-${randomBytes(8).toString("hex")}`);
		const steps: string[] = [];
		let logger: unknown;
		try {
			await startHub(
				{ port: 4100 },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => {
						steps.push("lock");
						return null as never;
					},
					boundDaemonLog: () => {
						steps.push("bound the log");
						return boundDaemonLog();
					},
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => dbs,
					createServer: async (options) => {
						steps.push("create server");
						logger = options.logger;
						return {} as never;
					},
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: () => undefined,
					deleteRuntime: () => false,
				},
			);
		} finally {
			dbs.close();
			await removeTempDir(stateDir);
		}
		return { steps, logger };
	}

	// Mutation: bound the log before the lock, and a start that loses to a
	// running hub moves that hub's log aside: the incumbent's evidence, which a
	// losing start must never change (#133).
	it("bounds the log only once it holds the lock", async () => {
		const boundDaemonLog = vi.fn(() => true);

		await expect(
			startHub(
				{ port: 4100 },
				{
					getStateDir: () => "/nonexistent/state",
					acquireHubLock: () => {
						throw Object.assign(new Error("Hub already running"), {
							code: "LASTERM_HUB_ALREADY_RUNNING",
						});
					},
					boundDaemonLog,
				},
			),
		).rejects.toThrow("Hub already running");
		expect(boundDaemonLog).not.toHaveBeenCalled();

		const { steps } = await start(() => true);
		expect(steps).toEqual(["lock", "bound the log", "create server"]);
	});

	// Mutation: leave Fastify's log on its default destination, and pino writes
	// its lines to descriptor 1 itself, unchecked. Most of what a running hub
	// prints is Fastify's log, so the file would pass its limit.
	it("sends Fastify's log through standard output once the log is bounded", async () => {
		const { logger } = await start(() => true);
		const destination = (logger as { destination?: { write(line: string): void } } | undefined)
			?.destination;
		expect(destination).toBeDefined();

		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			destination?.write('{"level":30,"msg":"a line from pino"}\n');
			expect(write).toHaveBeenCalledWith('{"level":30,"msg":"a line from pino"}\n');
		} finally {
			write.mockRestore();
		}

		// A hub the launch did not start as a daemon keeps Fastify's own destination.
		expect((await start(() => false)).logger).toBeUndefined();
	});
});

describe("startHub and what its launch set in the environment (#540)", () => {
	/**
	 * Which of `names` a child spawned as the agent launcher spawns the agent
	 * sees, with their values. The launcher passes no `env`, so the agent gets
	 * this process's environment, and the agent passes its own on to every shell.
	 */
	async function seenBySpawnedChild(names: readonly string[]): Promise<Record<string, string>> {
		const child = spawn(
			process.execPath,
			[
				"-e",
				"const seen = {}; for (const name of process.argv.slice(1)) if (process.env[name] !== undefined) seen[name] = process.env[name]; process.stdout.write(JSON.stringify(seen));",
				...names,
			],
			{ stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
		);
		let output = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
		});
		const code = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		expect(code).toBe(0);
		return JSON.parse(output) as Record<string, string>;
	}

	// Mutation: leave the variables in the environment, and the agent this hub
	// spawns inherits them, then every shell it starts: a `lasterm start` typed in
	// a terminal opens a browser, and aims at the port of the hub already serving.
	it("spawns its agent without the variables its launch set for it", async () => {
		const launch = buildDaemonSpawnPlan({
			sea: false,
			port: 4100,
			open: true,
			moduleUrl: import.meta.url,
			logPath: join(tmpdir(), "hub-daemon.log"),
		}).env;
		// The log's variable is taken once the lock is held, and has its own spec.
		const forHub = Object.fromEntries(
			Object.entries(launch).filter(([name]) => name !== DAEMON_LOG_ENV),
		);
		const names = Object.keys(forHub);
		expect([...names].sort()).toEqual(["LASTERM_OPEN", "LASTERM_PORT"]);
		const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
		const dbs = openTestDatabases();
		const stateDir = join(tmpdir(), `lasterm-start-env-${randomBytes(8).toString("hex")}`);
		Object.assign(process.env, forHub);
		try {
			// Before the hub starts, a child sees what the launch set.
			expect(await seenBySpawnedChild(names)).toEqual(forHub);

			await startHub(
				{ port: 4100 },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => stateDir,
					acquireHubLock: () => null as never,
					boundDaemonLog: () => false,
					initAuth: () => randomBytes(32).toString("hex"),
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: () => dbs,
					createServer: async () => ({}) as never,
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: () => undefined,
					deleteRuntime: () => false,
				},
			);

			expect(await seenBySpawnedChild(names)).toEqual({});
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			dbs.close();
			await removeTempDir(stateDir);
		}
	});
});

// A new installation starts on the neutral themes; the settings of every other one stay as they are (#1378).
describe("startHub and the theme of a new installation", () => {
	const TOKEN = "b".repeat(64);
	const NEUTRAL_CONFIG = {
		appearance: {
			theme: "lasterm-dark",
			auto_switch: { enabled: true, dark_theme: "lasterm-dark", light_theme: "lasterm-light" },
		},
	};
	const NEUTRAL = {
		theme: "lasterm-dark",
		autoSwitch: { enabled: true, darkTheme: "lasterm-dark", lightTheme: "lasterm-light" },
	};
	const TODAY = { theme: "catppuccin-mocha", autoSwitch: { enabled: false } };

	let root: string;
	let stateDir: string;
	let configDir: string;
	let configFile: string;
	/** Whether the final name showed a file while its bytes were being written. */
	let seenHalfWritten: boolean;
	beforeEach(() => {
		seenHalfWritten = false;
		root = makeTempDir("lasterm-new-");
		stateDir = join(root, "state");
		configDir = join(root, "config");
		configFile = join(configDir, "config.toml");
	});
	afterEach(async () => {
		fsHooks.lstat = undefined;
		fsHooks.open = undefined;
		fsHooks.write = undefined;
		fsHooks.publish = undefined;
		vi.unstubAllEnvs();
		await removeTempDir(root);
	});

	/** One start of the hub, then its answers; `act` runs while it serves. */
	async function start(
		act: (server: FastifyInstance) => Promise<unknown> = async () => {},
		options: { logging?: boolean } = {},
	) {
		let databases: DatabaseManager | undefined;
		let server: FastifyInstance | undefined;
		const printed: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
			printed.push(String(text));
			return true;
		});
		const get = async (url: string) => {
			const headers = { authorization: `Bearer ${TOKEN}` };
			const answer = await (server as FastifyInstance).inject({ method: "GET", url, headers });
			expect(answer.statusCode).toBe(200);
			return answer.json();
		};
		try {
			await startHub(
				{ port: 4100, ...options },
				{
					getStateDir: () => stateDir,
					getConfigDir: () => configDir,
					acquireHubLock: () => null as never,
					initAuth: () => TOKEN,
					createOwnerToken: () => "owner-token",
					resolveHubTlsIdentity: () => TEST_TLS_IDENTITY,
					openDatabases: (dir) => {
						databases = openDatabases(dir);
						return databases;
					},
					createServer: async (given) => {
						given.hubLogger?.log("warn", "a warning line");
						given.hubLogger?.log("error", "an error line");
						server = await createServer({
							...given,
							tls: getTestTls(),
							logger: false,
							skipShellDiscovery: true,
						});
						return server as never;
					},
					startServer: async () => "https://127.0.0.1:4100",
					addStartupCorsOrigins: () => 4100,
					persistRuntime: () => undefined,
					deleteRuntime: () => false,
				},
			);
			const { appearance } = (await get("/api/config/cascade")) as { appearance: unknown };
			const themes = ((await get("/api/themes")) as { name: string }[]).map(({ name }) => name);
			await act(server as FastifyInstance);
			return {
				appearance,
				themes: themes.sort(),
				warnings: printed.filter((line) => line.includes("WARN")),
				printed: printed.join(""),
			};
		} finally {
			stderr.mockRestore();
			await server?.close();
			await databases?.close();
		}
	}

	/** An error as the file system gives it. */
	const failure = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
	const configDirEntries = () => readdirSync(configDir).filter((name) => /config/.test(name));

	it("writes the neutral pair, following the system, and answers it", async () => {
		const { appearance, warnings } = await start();

		expect(TOML.parse(readFileSync(configFile, "utf8"))).toEqual(NEUTRAL_CONFIG);
		expect(configDirEntries()).toEqual(["config.toml"]);
		expect(appearance).toMatchObject(NEUTRAL);
		expect(warnings).toEqual([]);
	});

	it.each([
		["meta.db", () => writeFileSync(join(stateDir, "meta.db"), "")],
		["config.toml", () => writeFileSync(configFile, "[tabs]\n")],
		["themes/", () => mkdirSync(join(configDir, "themes"))],
	])("leaves an installation that has only %s as it is", async (_trace, make) => {
		mkdirSync(stateDir, { mode: 0o700 });
		mkdirSync(configDir, { mode: 0o700 });
		make();
		const before = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined;
		// An attempt to create the file would leave this warning.
		fsHooks.open = (path) => {
			if (path.startsWith(configFile)) throw failure("EACCES");
		};

		const { appearance, warnings } = await start();

		expect(existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined).toBe(before);
		expect(warnings).toEqual([]);
		expect(appearance).toMatchObject(TODAY);
	});

	it("never counts a development build as new", async () => {
		vi.stubEnv("LASTERM_CHANNEL", "dev");
		// The dev channel also reads the release's file, which must not be there.
		const restore = usePlatformDirs({ config: join(root, "roaming"), state: join(root, "local") });
		try {
			await start();
		} finally {
			restore();
		}
		expect(existsSync(configFile)).toBe(false);
	});

	it("writes once: the next start keeps the theme chosen in between", async () => {
		await start(async (server) => {
			const answer = await server.inject({
				method: "PUT",
				url: "/api/config/appearance",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: { theme: "nord", autoSwitch: { enabled: false } },
			});
			expect(answer.statusCode).toBe(200);
		});
		const chosen = readFileSync(configFile);
		expect(chosen.toString()).toContain('theme = "nord"');

		const { appearance } = await start();

		expect(readFileSync(configFile).equals(chosen)).toBe(true);
		expect(appearance).toMatchObject({ theme: "nord", autoSwitch: { enabled: false } });
	});

	it("lets a config.toml that appears meanwhile win, its log settings included", async () => {
		const theirs =
			'[appearance]\ntheme = "nord"\n\n[logging]\nlevel = "error"\nformat = "text"\noutput = "stderr"\n';
		// At the last moment: a look just before taking the name would find nothing.
		fsHooks.publish = (path) => {
			if (path !== configFile) return;
			fsHooks.publish = undefined;
			writeFileSync(configFile, theirs);
		};

		const { appearance, warnings, printed } = await start(undefined, { logging: true });

		expect(readFileSync(configFile, "utf8")).toBe(theirs);
		expect(configDirEntries()).toEqual(["config.toml"]);
		expect(appearance).toMatchObject({ theme: "nord", autoSwitch: { enabled: false } });
		expect(warnings).toEqual([]);
		// The early reading of the file decides where the start's own lines go, and at what level.
		expect(printed).toContain("security: hub start");
		expect(printed).toMatch(/^\S+ ERROR.* an error line$/m);
		expect(printed).not.toContain("hub started");
		expect(printed).not.toContain("a warning line");
		expect(existsSync(join(stateDir, "logs", "hub.jsonl"))).toBe(false);
	});

	it("counts a path it cannot examine as present", async () => {
		const metaDb = join(stateDir, "meta.db");
		fsHooks.lstat = (path) => {
			if (path === metaDb) throw failure("EACCES");
		};

		const { appearance } = await start();

		expect(existsSync(configFile)).toBe(false);
		expect(appearance).toMatchObject(TODAY);
	});

	it.each([
		[
			"before the first byte",
			"EACCES",
			() => {
				fsHooks.open = (path) => {
					if (path.startsWith(configFile)) throw failure("EACCES");
				};
			},
		],
		[
			"after the first byte",
			"ENOSPC",
			() => {
				fsHooks.write = (write) => {
					fsHooks.write = undefined;
					write("[appear");
					seenHalfWritten = existsSync(configFile);
					throw failure("ENOSPC");
				};
			},
		],
	])(
		"starts on today's theme when the write fails %s, and stays on it",
		async (_when, code, fail) => {
			fail();

			const first = await start();

			expect(seenHalfWritten).toBe(false);
			expect(configDirEntries()).toEqual([]);
			expect(first.appearance).toMatchObject(TODAY);
			expect(first.warnings).toEqual([expect.stringMatching(`config\\.toml.*${code}`)]);

			fsHooks.open = undefined;
			const second = await start();

			expect(existsSync(configFile)).toBe(false);
			expect(second.appearance).toMatchObject(TODAY);
			expect(second.warnings).toEqual([]);
		},
	);

	it("starts with the nine themes it has when their folder refuses the new ones", async () => {
		await start();
		const themesDir = join(configDir, "themes");
		for (const name of ["lasterm-dark", "lasterm-light"]) {
			unlinkSync(join(themesDir, `${name}.json`));
		}
		fsHooks.open = (path) => {
			if (path.startsWith(themesDir)) throw failure("EACCES");
		};

		const { themes, warnings } = await start();

		expect(themes).toEqual([
			"catppuccin-mocha",
			"dracula",
			"github-light",
			"gruvbox-dark",
			"nord",
			"one-half-dark",
			"one-half-light",
			"solarized-light",
			"tokyo-night",
		]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("lasterm-dark");
		expect(warnings[0]).toContain("lasterm-light");
	});
});
