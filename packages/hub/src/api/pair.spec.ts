import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADDRESS, type Side, startTestHub, type TestHub } from "../remote-access.fixture.js";
import { createServer } from "../server.fixture.js";
import type { DatabaseManager } from "../storage/db.js";
import { openDatabases, openTestDatabases } from "../storage/db.js";
import { getTestTls } from "../test-tls.fixture.js";
import { pairingCodeHasher } from "./pair.js";

// ─── Mock agents so no real PTY / SSH is spawned ─────────────────────────────

vi.mock("../session/ssh-agent.js", () => {
	const { EventEmitter } = require("node:events");
	class MockSshAgent extends EventEmitter {
		connected = true;
		start = vi.fn().mockResolvedValue(undefined);
		send = vi.fn();
		close = vi.fn(() => {
			this.connected = false;
			this.emit("close");
		});
	}
	return { SshAgent: MockSshAgent };
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TEST_TOKEN = "test-auth-token-for-pairing-flow";

let dbs: DatabaseManager;
let server: FastifyInstance;

function startHub(dbManager: DatabaseManager): Promise<FastifyInstance> {
	return createServer({
		tls: getTestTls(),
		logger: false,
		dbManager,
		skipShellDiscovery: true,
		authToken: TEST_TOKEN,
		authConfig: { tokenTtlDays: 90 },
	});
}

beforeEach(async () => {
	dbs = openTestDatabases();
	server = await startHub(dbs);
});

afterEach(async () => {
	await server.close();
	await dbs.close();
});

function authHeader() {
	return { authorization: `Bearer ${TEST_TOKEN}` };
}

// ─── POST /api/pair ───────────────────────────────────────────────────────────

describe("POST /api/pair", () => {
	it("generates a valid 8-digit code and returns 201", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(201);
		const body = res.json<{ code: string; expires_at: string }>();
		expect(body.code).toMatch(/^\d{8}$/);
		expect(body.expires_at).toBeTruthy();
	});

	it("returns expires_at approximately 60 s from now", async () => {
		const before = Date.now();
		const res = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		const after = Date.now();

		const body = res.json<{ expires_at: string }>();
		const expiresMs = new Date(body.expires_at).getTime();

		// Should be within [before + 59s, after + 61s]
		expect(expiresMs).toBeGreaterThanOrEqual(before + 59_000);
		expect(expiresMs).toBeLessThanOrEqual(after + 61_000);
	});

	it("returns 401 without auth", async () => {
		const res = await server.inject({ method: "POST", url: "/api/pair" });
		expect(res.statusCode).toBe(401);
	});

	it("returns 429 when 3 active codes already exist", async () => {
		// Create 3 codes
		for (let i = 0; i < 3; i++) {
			const r = await server.inject({
				method: "POST",
				url: "/api/pair",
				headers: authHeader(),
			});
			expect(r.statusCode).toBe(201);
		}

		// 4th should be rate-limited
		const res = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(429);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("RATE_LIMIT");
	});
});

// ─── POST /api/pair/verify ────────────────────────────────────────────────────

describe("POST /api/pair/verify", () => {
	it("returns a new token (64-char hex) for a valid code", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		const { code } = createRes.json<{ code: string }>();

		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ token: string }>();
		// A new unique token is issued — not the primary admin token
		expect(body.token).toMatch(/^[0-9a-f]{64}$/);
		expect(body.token).not.toBe(TEST_TOKEN);
	});

	it("requires no auth header (unauthenticated endpoint)", async () => {
		// Just verifying that verify works without Bearer token
		const createRes = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		const { code } = createRes.json<{ code: string }>();

		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			// No auth header
			payload: { code },
		});
		expect(res.statusCode).toBe(200);
	});

	it("requires no auth header whatever its spelling", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		const { code } = createRes.json<{ code: string }>();

		// The router decodes %61 to the verify route, whose exemption must follow it.
		const res = await server.inject({
			method: "POST",
			url: "/%61pi/pair/verify",
			payload: { code },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json<{ token: string }>().token).toMatch(/^[0-9a-f]{64}$/);
	});

	it("returns 400 for non-string code", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code: 123456 },
		});
		// Fastify schema validation rejects non-string before handler runs
		expect(res.statusCode).toBe(400);
	});

	it("returns 400 for code with wrong length", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code: "12345" },
		});
		// Fastify schema validation rejects strings not matching ^\d{8}$ before handler runs
		expect(res.statusCode).toBe(400);
	});

	it("returns 400 for code with non-digit characters", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code: "12345a" },
		});
		// Fastify schema validation rejects non-digit strings before handler runs
		expect(res.statusCode).toBe(400);
	});

	it("returns 404 for unknown code", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code: "00000000" },
		});
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("CODE_NOT_FOUND");
	});

	it("returns 409 for already-used code", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		const { code } = createRes.json<{ code: string }>();

		// First verify — succeeds
		await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code },
		});

		// Second verify — conflict
		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code },
		});
		expect(res.statusCode).toBe(409);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("CODE_USED");
	});

	describe("with the name a browser gives itself (#96)", () => {
		const issueCode = async () => {
			const res = await server.inject({ method: "POST", url: "/api/pair", headers: authHeader() });
			return res.json<{ code: string }>().code;
		};
		const verify = (payload: Record<string, unknown>) =>
			server.inject({ method: "POST", url: "/api/pair/verify", payload });
		const labels = () =>
			dbs.meta
				.prepare("SELECT label FROM auth_tokens WHERE id <> 'primary'")
				.all()
				.map((row) => (row as { label: string }).label);

		it.each([
			["a name", "Edge on Windows", "Edge on Windows"],
			// 64 characters, 128 UTF-16 units.
			["the longest name, in Unicode characters", "\u{1F600}".repeat(64), "\u{1F600}".repeat(64)],
			["a name with spaces around", " Edge ", " Edge "],
			["a blank name", "  ", "Paired from 127.0.0.1"],
			["none", undefined, "Paired from 127.0.0.1"],
		])("labels the pairing, given %s", async (_, name, label) => {
			const res = await verify({ code: await issueCode(), ...(name !== undefined && { name }) });

			expect(res.statusCode).toBe(200);
			expect(labels()).toEqual([label]);
		});

		it.each([
			["65 characters", "x".repeat(65)],
			["a number", 42],
			["null", null],
		])("refuses %s, and the code still pairs", async (_, name) => {
			const code = await issueCode();

			const refused = await verify({ code, name });
			expect(refused.statusCode).toBe(400);
			expect(refused.json<{ error: { code: string } }>().error.code).toBe("INVALID_NAME");
			expect(labels()).toEqual([]);

			expect((await verify({ code })).statusCode).toBe(200);
		});
	});

	it("returns 410 for an expired code", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/pair",
			headers: authHeader(),
		});
		const { code } = createRes.json<{ code: string }>();

		// The only code there is, made to have expired 1 second ago
		const pastExpiry = new Date(Date.now() - 1000).toISOString();
		dbs.meta.prepare("UPDATE pairing_codes SET expires_at = ?").run(pastExpiry);

		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code },
		});
		expect(res.statusCode).toBe(410);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("CODE_EXPIRED");
	});

	it("returns 429 after 10 verify attempts within 60 s", async () => {
		// Exhaust the 10-attempt budget with unknown codes (fast, no DB setup needed)
		for (let i = 0; i < 10; i++) {
			const r = await server.inject({
				method: "POST",
				url: "/api/pair/verify",
				payload: { code: "00000000" },
			});
			// All return 404, but that's fine — counter still increments
			expect(r.statusCode).toBe(404);
		}

		// 11th attempt → rate limited
		const res = await server.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: { code: "00000000" },
		});
		expect(res.statusCode).toBe(429);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("RATE_LIMIT");
	});
});

// ─── How a code is stored (#521) ──────────────────────────────────────────────

function generateCode(hub: FastifyInstance = server) {
	return hub.inject({ method: "POST", url: "/api/pair", headers: authHeader() });
}

function verifyCode(code: string, hub: FastifyInstance = server) {
	return hub.inject({ method: "POST", url: "/api/pair/verify", payload: { code } });
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** A directory for a meta.db on disk, removed afterwards as far as Windows lets it. */
function makeDataDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "lasterm-pairing-"));
}

function removeDataDir(dir: string): void {
	try {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	} catch {
		// A handle Windows has not released yet leaves it in the temp folder.
	}
}

describe("pairingCodeHasher", () => {
	// 10^8 codes: an unkeyed hash of one is found again by hashing them all, so
	// only a key the reader does not have makes the stored value worth nothing.
	it("is keyed: one run hashes a code the same way, another run differently, neither to its SHA-256", () => {
		const run = pairingCodeHasher();
		const nextRun = pairingCodeHasher();
		const code = "84729316";

		expect(run(code)).toMatch(/^[0-9a-f]{64}$/);
		expect(run(code)).toBe(run(code));
		expect(run(code)).not.toBe(run("84729317"));
		expect(run(code)).not.toBe(nextRun(code));
		expect(run(code)).not.toBe(sha256(code));
	});
});

describe("a pairing code does not outlive the hub run that issued it", () => {
	it("cannot be redeemed after a restart, even from a row left in place: its key is gone", async () => {
		const { code } = (await generateCode()).json<{ code: string }>();
		const row = dbs.meta.prepare("SELECT * FROM pairing_codes").get() as Record<string, unknown>;

		await server.close();
		server = await startHub(dbs);
		// The restart deletes it; put it back, as a backup restored after the restart would.
		dbs.meta
			.prepare(
				"INSERT OR REPLACE INTO pairing_codes (id, code_hash, created_at, expires_at) VALUES (@id, @code_hash, @created_at, @expires_at)",
			)
			.run(row);

		const res = await verifyCode(code);
		expect(res.statusCode).toBe(404);
		expect(res.json<{ error: { code: string } }>().error.code).toBe("CODE_NOT_FOUND");
	});

	it("does not count against the three active codes a restarted hub allows", async () => {
		for (let i = 0; i < 3; i++) {
			expect((await generateCode()).statusCode).toBe(201);
		}

		await server.close();
		server = await startHub(dbs);

		const res = await generateCode();
		expect(res.statusCode).toBe(201);
		expect((await verifyCode(res.json<{ code: string }>().code)).statusCode).toBe(200);
	});
});

describe("meta.db never holds a pairing code", () => {
	/** Every byte SQLite keeps for meta.db: the database, its WAL and its shared memory. */
	function metaDbBytes(dir: string): string {
		return fs
			.readdirSync(dir)
			.filter((name) => name.startsWith("meta.db"))
			.map((name) => fs.readFileSync(path.join(dir, name)).toString("latin1"))
			.join("\n");
	}

	it("stores a keyed hash, and the code in no byte of the file, its WAL, or the file left behind", async () => {
		const dir = makeDataDir();
		const disk = openDatabases(dir);
		let hub: FastifyInstance | undefined;
		try {
			hub = await startHub(disk);
			const { code } = (await generateCode(hub)).json<{ code: string }>();

			// While the code is live, which is the only time it is worth anything.
			expect(metaDbBytes(dir)).not.toContain(code);
			const rows = disk.meta.prepare("SELECT * FROM pairing_codes").all() as Array<
				Record<string, unknown>
			>;
			expect(rows).toHaveLength(1);
			expect(Object.values(rows[0] ?? {})).not.toContain(code);
			expect(rows[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);
			expect(rows[0]?.code_hash).not.toBe(sha256(code));

			// Redeemed, then checkpointed into meta.db as the hub closes it.
			expect((await verifyCode(code, hub)).statusCode).toBe(200);
			expect(metaDbBytes(dir)).not.toContain(code);
			await hub.close();
			hub = undefined;
			await disk.close();
			expect(metaDbBytes(dir)).not.toContain(code);
		} finally {
			await hub?.close();
			await disk.close();
			removeDataDir(dir);
		}
	});
});

describe("pairing through the remote access (#96)", () => {
	let hub: TestHub;
	afterEach(async () => {
		vi.useRealTimers();
		await hub.close();
	});

	const newCode = async () => (await hub.ask("private", "POST", "/api/pair")).body.code as string;
	const give = (side: Side, code: string, rest: object = {}) =>
		hub.ask(side, "POST", "/api/pair/verify", { token: null, body: { code, ...rest } });

	it.each([
		["private", true],
		["remote", "true"],
		["remote", 1],
		["remote", null],
	] as const)(
		"refuses on the %s listener trust = %j, and the code still pairs",
		async (side, trust) => {
			hub = await startTestHub();
			const code = await newCode();
			const refused = await give(side, code, { trust });
			expect(refused.status).toBe(400);
			expect(refused.body).toEqual({
				error: {
					code: "INVALID_TRUST",
					message: "trust must be true or false, and true only through the remote access",
				},
			});
			expect((await give(side, code, { trust: false })).status).toBe(200);
		},
	);

	it.each([30, 0])(
		"says there how long a device is trusted (%i days), and nothing here",
		async (days) => {
			hub = await startTestHub({ authConfig: { tokenTtlDays: days } });
			const health = async (side: Side) =>
				(await hub.ask(side, "GET", "/api/health", { token: null })).body;
			expect((await health("remote")).trust_days).toBe(days);
			expect(await health("private")).not.toHaveProperty("trust_days");
		},
	);

	it.each([
		["remote", "private"],
		["private", "remote"],
	] as const)(
		"counts the tries of the %s listener apart from those of the %s one",
		async (tried, other) => {
			hub = await startTestHub();
			const code = await newCode();
			const statuses: number[] = [];
			for (let i = 0; i < 11; i++) statuses.push((await give(tried, "00000000")).status);
			expect(statuses).toEqual([...Array(10).fill(404), 429]);
			expect((await give(other, code)).status).toBe(200);
		},
	);

	it("goes on counting after a change of the access, for two minutes from the first try", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		hub = await startTestHub();
		const first = Date.now();
		for (let i = 0; i < 10; i++) {
			vi.setSystemTime(first + i * 1_000);
			await give("remote", "00000000");
		}
		await hub.save({ enabled: false });
		await hub.save({ enabled: true, address: ADDRESS, port: hub.remotePort });
		vi.setSystemTime(first + 119_999);
		expect((await give("remote", await newCode())).status).toBe(429);
		vi.setSystemTime(first + 120_000);
		expect((await give("remote", await newCode())).status).toBe(200);
	});
});
