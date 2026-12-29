import { decodeMessage, encodeMessage } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToken } from "../auth.js";
import { SecurityLog } from "../logging/security-log.js";
import { createServer } from "../server.fixture.js";
import type { DatabaseManager } from "../storage/db.js";
import { openTestDatabases } from "../storage/db.js";
import { getTestTls } from "../test-tls.fixture.js";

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

const TEST_TOKEN = "test-auth-token-for-token-management";

let dbs: DatabaseManager;
let server: FastifyInstance;
/** What the security log records, in order. */
let recorded: Readonly<Record<string, string | number>>[];

beforeEach(async () => {
	dbs = openTestDatabases();
	recorded = [];
	server = await createServer({
		securityLog: new SecurityLog((_msg, fields) => recorded.push(fields)),
		tls: getTestTls(),
		logger: false,
		dbManager: dbs,
		skipShellDiscovery: true,
		authToken: TEST_TOKEN,
		authConfig: { tokenTtlDays: 90 },
	});
});

afterEach(async () => {
	await server.close();
	dbs.close();
});

function authHeader() {
	return { authorization: `Bearer ${TEST_TOKEN}` };
}

/** A window signed in with `token`: what the hub sent it, and the code it closed it with. */
async function openWindow(token: string) {
	await server.ready();
	const ws = await server.injectWS("/ws", { socket: { remoteAddress: "127.0.0.1" } } as never);
	const received: string[] = [];
	let closedWith: number | null = null;
	ws.on("message", (data: unknown) => {
		received.push(decodeMessage(new Uint8Array(data as Buffer)).type);
	});
	ws.on("close", (code: number) => {
		closedWith = code;
	});
	ws.send(encodeMessage({ type: "AUTH", token }));
	await vi.waitFor(() => expect(received).toContain("AUTH_OK"));
	return { ws, received, closedWith: () => closedWith };
}

interface Listed {
	id: string;
	windows: number;
	connected_since: string | null;
	current: boolean;
}

/** The credentials as the holder of `token` reads them, by id. */
async function listedBy(token: string): Promise<Map<string, Listed>> {
	const res = await server.inject({
		method: "GET",
		url: "/api/auth/tokens",
		headers: { authorization: `Bearer ${token}` },
	});
	expect(res.statusCode).toBe(200);
	return new Map(res.json<{ tokens: Listed[] }>().tokens.map((entry) => [entry.id, entry]));
}

// ─── GET /api/auth/tokens ────────────────────────────────────────────────────

describe("GET /api/auth/tokens", () => {
	it("returns 401 without auth", async () => {
		const res = await server.inject({ method: "GET", url: "/api/auth/tokens" });
		expect(res.statusCode).toBe(401);
	});

	it("returns a list with the primary token on startup", async () => {
		const res = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ tokens: Array<{ id: string; label: string }> }>();
		expect(Array.isArray(body.tokens)).toBe(true);
		// Primary token is always seeded
		const primary = body.tokens.find((t) => t.id === "primary");
		expect(primary).toBeDefined();
		expect(primary?.label).toBe("Primary");
	});

	it("does not expose token hashes", async () => {
		const res = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: authHeader(),
		});
		const body = res.json<{ tokens: Array<Record<string, unknown>> }>();
		for (const token of body.tokens) {
			expect(token).not.toHaveProperty("token_hash");
			expect(token).not.toHaveProperty("tokenHash");
		}
	});

	it("includes tokens created via createToken", async () => {
		createToken(dbs.meta, { label: "My device", expiresAt: null });

		const res = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: authHeader(),
		});
		const body = res.json<{ tokens: Array<{ label: string }> }>();
		expect(body.tokens.some((t) => t.label === "My device")).toBe(true);
	});

	it("shows expires_at and revoked_at fields", async () => {
		const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
		const { id } = createToken(dbs.meta, { label: "expiring", expiresAt });

		const res = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: authHeader(),
		});
		const body = res.json<{
			tokens: Array<{ id: string; expires_at: string | null; revoked_at: string | null }>;
		}>();
		const found = body.tokens.find((t) => t.id === id);
		expect(found?.expires_at).toBe(expiresAt);
		expect(found?.revoked_at).toBeNull();
	});

	it("shows swept_at for a token invalidated on restart", async () => {
		const { id } = createToken(dbs.meta, { label: "previous browser", expiresAt: null });
		const sweptAt = new Date().toISOString();
		dbs.meta.prepare("UPDATE auth_tokens SET swept_at = ? WHERE id = ?").run(sweptAt, id);

		const res = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: authHeader(),
		});
		const body = res.json<{ tokens: Array<{ id: string; swept_at: string | null }> }>();
		expect(body.tokens.find((token) => token.id === id)?.swept_at).toBe(sweptAt);
	});
});

describe("GET /api/auth/tokens, who is connected (#96)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("counts each credential's windows, dates the oldest, and marks the caller's own", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const browser = createToken(dbs.meta, { label: "browser", expiresAt: null });
		vi.setSystemTime("2026-01-05T10:00:00.000Z");
		const older = await openWindow(browser.token);
		vi.setSystemTime("2026-01-05T11:00:00.000Z");
		const newer = await openWindow(browser.token);
		vi.setSystemTime("2026-01-05T12:00:00.000Z");
		const desktop = await openWindow(TEST_TOKEN);
		// A connection that has not signed in is nobody's window.
		const stranger = await server.injectWS("/ws");

		const all = await listedBy(browser.token);
		expect(all.get("primary")).toMatchObject({
			windows: 1,
			connected_since: expect.stringMatching(/^2026-01-05T12:00:00\.\d{3}Z$/),
			current: false,
		});
		expect(all.get(browser.id)).toMatchObject({
			windows: 2,
			connected_since: expect.stringMatching(/^2026-01-05T10:00:00\.\d{3}Z$/),
			current: true,
		});
		const byDesktop = [...(await listedBy(TEST_TOKEN)).values()];
		expect(byDesktop.filter((entry) => entry.current).map((entry) => entry.id)).toEqual([
			"primary",
		]);
		expect([...all.values()].reduce((total, entry) => total + entry.windows, 0)).toBe(3);

		older.ws.terminate();
		await vi.waitFor(async () =>
			expect((await listedBy(TEST_TOKEN)).get(browser.id)).toMatchObject({
				windows: 1,
				connected_since: expect.stringMatching(/^2026-01-05T11:00:00\.\d{3}Z$/),
				current: false,
			}),
		);

		newer.ws.terminate();
		await vi.waitFor(async () =>
			expect((await listedBy(TEST_TOKEN)).get(browser.id)).toMatchObject({
				windows: 0,
				connected_since: null,
			}),
		);
		desktop.ws.terminate();
		stranger.terminate();
	});

	it("still counts the idle window of a credential whose date has passed, and disconnects it", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime("2026-01-05T10:00:00.000Z");
		const { id, token } = createToken(dbs.meta, {
			label: "browser",
			expiresAt: "2026-01-06T10:00:00.000Z",
		});
		// Signing in renews the date, for 90 days.
		const window = await openWindow(token);
		vi.setSystemTime("2026-05-05T10:00:00.000Z");

		const listed = (await listedBy(TEST_TOKEN)).get(id);
		expect(listed).toMatchObject({
			windows: 1,
			expires_at: expect.stringMatching(/^2026-04-05T10:00:0/),
		});
		expect(window.closedWith()).toBeNull();

		const res = await server.inject({
			method: "POST",
			url: `/api/auth/tokens/${id}/disconnect`,
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(200);
		await vi.waitFor(() => expect(window.closedWith()).toBe(1000));
		expect(window.received.at(-1)).toBe("DISCONNECTED");
	});
});

// ─── POST /api/auth/tokens/:id/disconnect ────────────────────────────────────

describe("POST /api/auth/tokens/:id/disconnect (#96)", () => {
	const disconnect = (id: string, headers: Record<string, string> = authHeader()) =>
		server.inject({ method: "POST", url: `/api/auth/tokens/${id}/disconnect`, headers });

	it("disconnects the desktop application, whose credential cannot be removed", async () => {
		const browser = createToken(dbs.meta, { label: "browser", expiresAt: null });
		const desktop = await openWindow(TEST_TOKEN);

		const res = await disconnect("primary", { authorization: `Bearer ${browser.token}` });

		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ ok: true });
		// The page reads the list again at once.
		expect((await listedBy(browser.token)).get("primary")?.windows).toBe(0);
		await vi.waitFor(() => expect(desktop.closedWith()).toBe(1000));
		expect(desktop.received.at(-1)).toBe("DISCONNECTED");
		(await openWindow(TEST_TOKEN)).ws.terminate();
	});

	it("answers 200 for a device that is not connected", async () => {
		const { id } = createToken(dbs.meta, { label: "browser", expiresAt: null });

		const res = await disconnect(id);

		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ ok: true });
	});

	it.each([
		["unknown", () => "01HZZZZZZZZZZZZZZZZZZZZZZZ"],
		[
			"removed",
			() => {
				const { id } = createToken(dbs.meta, { label: "browser", expiresAt: null });
				dbs.meta
					.prepare("UPDATE auth_tokens SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
					.run(id);
				return id;
			},
		],
	])("answers 404 for a device that is %s, and ends nothing", async (_, target) => {
		const browser = createToken(dbs.meta, { label: "other", expiresAt: null });
		const other = await openWindow(browser.token);
		const asking = await openWindow(TEST_TOKEN);

		const res = await disconnect(target());

		expect(res.statusCode).toBe(404);
		expect(res.json<{ error: { code: string } }>().error.code).toBe("TOKEN_NOT_FOUND");
		const after = await listedBy(TEST_TOKEN);
		expect([browser.id, "primary"].map((id) => after.get(id)?.windows)).toEqual([1, 1]);
		for (const { ws, received } of [other, asking]) {
			expect(received).not.toContain("DISCONNECTED");
			ws.terminate();
		}
	});

	it.each([
		["no credential", {}],
		["a wrong credential", { authorization: `Bearer ${"0".repeat(64)}` }],
	])("refuses a request with %s, and ends nothing", async (_, headers) => {
		const browser = createToken(dbs.meta, { label: "browser", expiresAt: null });
		const window = await openWindow(browser.token);

		const res = await disconnect(browser.id, headers as Record<string, string>);

		expect(res.statusCode).toBe(401);
		expect((await listedBy(TEST_TOKEN)).get(browser.id)?.windows).toBe(1);
		expect(window.received).not.toContain("DISCONNECTED");
		window.ws.terminate();
	});

	it("records each answer: the credential, who asked, and what became of it", async () => {
		const browser = createToken(dbs.meta, { label: "browser", expiresAt: null });

		await disconnect("primary", { authorization: `Bearer ${browser.token}` });
		await disconnect("01HZZZZZZZZZZZZZZZZZZZZZZZ");
		// Not an id at all: the refusal is recorded, without what was sent.
		await disconnect("not-an-id");

		// Removed, then one with two windows: one event all the same.
		const removed = createToken(dbs.meta, { label: "removed", expiresAt: null });
		dbs.meta
			.prepare("UPDATE auth_tokens SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
			.run(removed.id);
		await disconnect(removed.id);
		await openWindow(browser.token);
		await openWindow(browser.token);
		await disconnect(browser.id);

		const events = recorded.filter(({ event }) => String(event).startsWith("token."));
		const asked = { event: "token.disconnect", sourceIp: "127.0.0.1" };
		expect(events).toEqual([
			{ ...asked, tokenId: "primary", byTokenId: browser.id, outcome: "disconnected" },
			{
				...asked,
				tokenId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
				byTokenId: "primary",
				outcome: "not_found",
			},
			{ ...asked, tokenId: "<withheld>", byTokenId: "primary", outcome: "not_found" },
			{ ...asked, tokenId: removed.id, byTokenId: "primary", outcome: "not_found" },
			{ ...asked, tokenId: browser.id, byTokenId: "primary", outcome: "disconnected" },
		]);
	});
});

// ─── DELETE /api/auth/tokens/:id ─────────────────────────────────────────────

describe("DELETE /api/auth/tokens/:id", () => {
	it("returns 401 without auth", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/auth/tokens/someid",
		});
		expect(res.statusCode).toBe(401);
	});

	it("revokes an active token and returns 200", async () => {
		const { id } = createToken(dbs.meta, { label: "to-revoke", expiresAt: null });

		const res = await server.inject({
			method: "DELETE",
			url: `/api/auth/tokens/${id}`,
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ ok: boolean }>();
		expect(body.ok).toBe(true);
	});

	it("refuses to revoke the primary token, says how to retire it, and keeps it working", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/auth/tokens/primary",
			headers: authHeader(),
		});

		expect(res.statusCode).toBe(409);
		const body = res.json<{ error: { code: string; message: string } }>();
		expect(body.error.code).toBe("PRIMARY_TOKEN_NOT_REVOCABLE");
		expect(body.error.message).toContain("auth.json");
		const row = dbs.meta.prepare("SELECT revoked_at FROM auth_tokens WHERE id = 'primary'").get();
		expect(row).toEqual({ revoked_at: null });
		const after = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: authHeader(),
		});
		expect(after.statusCode).toBe(200);
	});

	it("returns 404 for unknown token ID", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/auth/tokens/nonexistent",
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("TOKEN_NOT_FOUND");
	});

	it("returns 404 for already-revoked token", async () => {
		const { id } = createToken(dbs.meta, { label: "revoked", expiresAt: null });

		// Revoke once
		await server.inject({
			method: "DELETE",
			url: `/api/auth/tokens/${id}`,
			headers: authHeader(),
		});

		// Revoke again
		const res = await server.inject({
			method: "DELETE",
			url: `/api/auth/tokens/${id}`,
			headers: authHeader(),
		});
		expect(res.statusCode).toBe(404);
	});

	it("revoked token is rejected by auth hook", async () => {
		// Create a new token, use it to auth, then revoke it
		const { id, token: newToken } = createToken(dbs.meta, { label: "temp", expiresAt: null });

		// Verify it works before revocation
		const before = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: { authorization: `Bearer ${newToken}` },
		});
		expect(before.statusCode).toBe(200);

		// Revoke via primary token
		await server.inject({
			method: "DELETE",
			url: `/api/auth/tokens/${id}`,
			headers: authHeader(),
		});

		// Now the revoked token should be rejected
		const after = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: { authorization: `Bearer ${newToken}` },
		});
		expect(after.statusCode).toBe(401);
	});

	it("expired token is rejected by auth hook", async () => {
		const pastExpiry = new Date(Date.now() - 1000).toISOString();
		const { token: expiredToken } = createToken(dbs.meta, {
			label: "expired",
			expiresAt: pastExpiry,
		});

		const res = await server.inject({
			method: "GET",
			url: "/api/auth/tokens",
			headers: { authorization: `Bearer ${expiredToken}` },
		});
		expect(res.statusCode).toBe(401);
	});
});
