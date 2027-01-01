import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createToken, PRIMARY_TOKEN_ID, revokeToken } from "./auth.js";
import { readZip } from "./log-download/log-host.fixture.js";
import { type SecurityFields, SecurityLog } from "./logging/security-log.js";
import { usePlatformDirs } from "./platform-dirs.fixture.js";
import { RawSocket } from "./raw-socket.fixture.js";
import {
	ADDRESS,
	freePort,
	holdPort,
	OWNER,
	PRIMARY,
	type Side,
	stalledDownload,
	startTestHub,
	type TestHub,
} from "./remote-access.fixture.js";
import { createServer, startServer } from "./server.fixture.js";
import { addCorsOrigins, addStartupCorsOrigins, type ServerOptions } from "./server.js";
import type { DatabaseManager } from "./storage/db.js";
import { openTestDatabases } from "./storage/db.js";
import { MetaDAL } from "./storage/meta.js";
import { makeTempDir, removeTempDir } from "./temp-dir.fixture.js";
import { getTestTls } from "./test-tls.fixture.js";
import { type EmbeddedFile, registerEmbeddedWebUi } from "./web-ui-files.js";

/** Known token used across auth tests */
const TEST_TOKEN = "a".repeat(64);
const TTF_MAGIC = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const PUBLIC_ASSET_CASES = [
	{ kind: "fonts", filename: "Test-Regular.ttf", body: TTF_MAGIC },
	{ kind: "sounds", filename: "Bell.wav", body: "RIFF....WAVEfmt " },
	{ kind: "wallpapers", filename: "Wallpaper.png", body: "fake-png" },
] as const;

/** Make every read of the token table throw, as a locked or closed database does. */
function failTokenStore(dbs: DatabaseManager) {
	const prepare = dbs.meta.prepare.bind(dbs.meta);
	return vi.spyOn(dbs.meta, "prepare").mockImplementation(((sql: string) => {
		if (sql.includes("FROM auth_tokens")) {
			throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
		}
		return prepare(sql);
	}) as typeof dbs.meta.prepare);
}

/** The web UI the SEA serves, reduced to its page: what its catch-all route answers with. */
function webUiFiles(): ReadonlyMap<string, EmbeddedFile> {
	return new Map([
		["/index.html", { buf: Buffer.from("<html></html>"), contentType: "text/html" }],
	]);
}

/** GET a path exactly as written, over the socket, with no normalisation on the way. */
function rawGet(address: string, path: string): Promise<{ statusCode: number; body: string }> {
	const { port } = new URL(address);
	return new Promise((resolve, reject) => {
		const req = httpsRequest(
			{ host: "127.0.0.1", port, path, method: "GET", ca: getTestTls().cert },
			(res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

describe("Hub Server", () => {
	let server: FastifyInstance;

	afterEach(async () => {
		if (server) await server.close();
	});

	it("should create a server instance", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		expect(server).toBeDefined();
	});

	it("GET /api/health returns ok status with build hash and version", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({ method: "GET", url: "/api/health" });
		expect(response.statusCode).toBe(200);
		const body = response.json();
		expect(body.status).toBe("ok");
		expect(typeof body.version).toBe("string");
		expect(body.version.length).toBeGreaterThan(0);
		expect(typeof body.build).toBe("string");
		expect(body.build.length).toBeGreaterThan(0);
		expect(body.uptime).toBeUndefined();
	});

	it("GET /unknown returns 404", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({ method: "GET", url: "/unknown" });
		expect(response.statusCode).toBe(404);
	});

	it("lets a served page connect back to this hub only", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({ method: "GET", url: "/api/health" });
		const policy = String(response.headers["content-security-policy"]);
		const connectSrc = policy.split(";").find((d) => d.trim().startsWith("connect-src"));
		// Mutation caught: the ws: and wss: scheme sources allowed a socket to any
		// host; 'self' alone still covers the same-origin WebSocket (#210).
		expect(connectSrc?.trim()).toBe("connect-src 'self'");
	});
});

describe("Hub Server — Bearer auth", () => {
	let server: FastifyInstance;
	let dbs: DatabaseManager;

	beforeEach(() => {
		dbs = openTestDatabases();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (server) await server.close();
		dbs.meta.close();
		dbs.spool.close();
	});

	it("GET /api/health is accessible without token", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
		const response = await server.inject({ method: "GET", url: "/api/health" });
		expect(response.statusCode).toBe(200);
	});

	it("GET /api/pair/verify is accessible without token", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
		// Route doesn't exist yet (M4.2) — but auth must not block it; expect 404 not 401
		const response = await server.inject({ method: "GET", url: "/api/pair/verify" });
		expect(response.statusCode).not.toBe(401);
	});

	it("API route without Authorization header → 401 AUTH_REQUIRED", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
		const response = await server.inject({ method: "GET", url: "/api/unknown" });
		expect(response.statusCode).toBe(401);
		const body = response.json();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("API route with wrong token → 401 AUTH_INVALID", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
		const response = await server.inject({
			method: "GET",
			url: "/api/unknown",
			headers: { authorization: `Bearer ${"b".repeat(64)}` },
		});
		expect(response.statusCode).toBe(401);
		const body = response.json();
		expect(body.error).toBe("AUTH_INVALID");
	});

	it("API route with malformed Authorization header → 401", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
		const response = await server.inject({
			method: "GET",
			url: "/api/unknown",
			headers: { authorization: "Token abc123" },
		});
		expect(response.statusCode).toBe(401);
		const body = response.json();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("API route with correct token → passes auth (404 from missing route, not 401)", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
		const response = await server.inject({
			method: "GET",
			url: "/api/unknown",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		expect(response.statusCode).toBe(404);
	});

	it("lets the primary through while the token store cannot be read, refuses other tokens with 503, and reports each outage once", async () => {
		const security: SecurityFields[] = [];
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
			securityLog: new SecurityLog((_msg, fields) => security.push(fields)),
		});
		const paired = createToken(dbs.meta, { label: "browser", expiresAt: null });
		const errors = vi.spyOn(server.log, "error");
		const warnings = vi.spyOn(server.log, "warn");
		const request = (token: string) =>
			server.inject({
				method: "GET",
				url: "/api/unknown",
				headers: { authorization: `Bearer ${token}` },
			});

		const outage = failTokenStore(dbs);
		const primary = await request(TEST_TOKEN);
		const again = await request(TEST_TOKEN);
		const first = await request(paired.token);
		const second = await request(paired.token);
		outage.mockRestore();

		// The store has nothing to say about auth.json's token: it never expires and
		// cannot be revoked, so it is compared with the value the hub holds.
		expect(primary.statusCode).toBe(404);
		expect(again.statusCode).toBe(404);
		for (const response of [first, second]) {
			expect(response.statusCode).toBe(503);
			expect(response.json().error).toBe("AUTH_UNAVAILABLE");
		}
		expect(errors).toHaveBeenCalledTimes(1);
		// Nobody failed to authenticate: an outage is not a run of failures.
		expect(security.filter((fields) => fields.event === "auth.failure")).toEqual([]);
		expect(security.filter((fields) => fields.event === "auth.success")).toEqual([
			expect.objectContaining({ via: "rest", tokenId: "primary" }),
		]);

		// The store answers again: the outage closes, counting the two refusals only.
		expect((await request(paired.token)).statusCode).toBe(404);
		expect(warnings).toHaveBeenCalledWith({ refused: 2 }, expect.stringContaining("answering"));

		// An outage only the primary saw is still opened once and closed once.
		const lone = failTokenStore(dbs);
		expect((await request(TEST_TOKEN)).statusCode).toBe(404);
		lone.mockRestore();
		expect((await request(TEST_TOKEN)).statusCode).toBe(404);
		expect(errors).toHaveBeenCalledTimes(2);
		expect(warnings).toHaveBeenCalledWith({ refused: 0 }, expect.stringContaining("answering"));
	});

	it("names the primary as the credential that asked while the token store cannot be read", async () => {
		const security: SecurityFields[] = [];
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
			securityLog: new SecurityLog((_msg, fields) => security.push(fields)),
		});
		const paired = createToken(dbs.meta, { label: "browser", expiresAt: null });

		// Reads of the token table fail; the revocation's UPDATE still runs.
		const outage = failTokenStore(dbs);
		const response = await server.inject({
			method: "DELETE",
			url: `/api/auth/tokens/${paired.id}`,
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		outage.mockRestore();

		expect(response.statusCode).toBe(200);
		expect(security.filter((fields) => fields.event === "token.revoke")).toEqual([
			expect.objectContaining({ tokenId: paired.id, byTokenId: "primary", outcome: "revoked" }),
		]);
	});

	it("refuses a percent-encoded spelling of an /api route without the token", async () => {
		server = await bearerHub();
		const response = await server.inject({ method: "GET", url: "/%61pi/hosts" });
		expect(response.statusCode).toBe(401);
		expect(response.json().error).toBe("AUTH_REQUIRED");
	});

	it("refuses the asset token to a percent-encoded path without the bearer", async () => {
		server = await bearerHub();
		const response = await server.inject({ method: "GET", url: "/%61pi/assets/token" });
		expect(response.statusCode).toBe(401);
		expect(response.json().error).toBe("AUTH_REQUIRED");
		expect(response.json().assetToken).toBeUndefined();
	});

	it("serves a percent-encoded spelling of an /api route to the bearer", async () => {
		server = await bearerHub();
		const response = await server.inject({
			method: "GET",
			url: "/%61pi/hosts",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		expect(response.statusCode).toBe(200);
		expect(Array.isArray(response.json())).toBe(true);
	});

	it("keeps /api/health open whatever its spelling", async () => {
		server = await bearerHub();
		const response = await server.inject({ method: "GET", url: "/%61pi/health" });
		expect(response.statusCode).toBe(200);
		expect(response.json().status).toBe("ok");
	});

	it.each(["quit", "shutdown"])(
		"leaves %s to its owner token whatever its spelling",
		async (route) => {
			server = await bearerHub();
			const response = await server.inject({ method: "POST", url: `/%61pi/${route}` });
			expect(response.statusCode).toBe(401);
			expect(response.json().error).toBe("OWNER_TOKEN_REQUIRED");
		},
	);

	it("leaves routes outside /api/ open whatever their spelling", async () => {
		server = await bearerHub();
		server.get("/probe-page", async () => "page");
		for (const url of ["/probe-page", "/%70robe-page"]) {
			const response = await server.inject({ method: "GET", url });
			expect(response.statusCode, url).toBe(200);
			expect(response.body).toBe("page");
		}
	});

	it("authenticates an unknown /api path under the web UI's catch-all", async () => {
		server = await bearerHub();
		registerEmbeddedWebUi(server, webUiFiles());
		const response = await server.inject({ method: "GET", url: "/api/unknown" });
		expect(response.statusCode).toBe(401);
		expect(response.json().error).toBe("AUTH_REQUIRED");
	});

	it("gates a protected asset prefix the web UI's catch-all would answer", async () => {
		server = await bearerHub();
		registerEmbeddedWebUi(server, webUiFiles());
		const response = await server.inject({ method: "GET", url: "/public/system-fonts" });
		expect(response.statusCode).toBe(403);
		expect(response.json().error.code).toBe("ASSET_TOKEN_REQUIRED");
	});

	it("never exempts a request the router gave to another route, over a real socket", async () => {
		server = await bearerHub();
		registerEmbeddedWebUi(server, webUiFiles());
		const address = await server.listen({ port: 0, host: "127.0.0.1" });
		// `inject` removes dot segments; a client on a socket does not have to. The
		// pathname reads /api/health, but the router hands the request to the catch-all.
		const response = await rawGet(address, "/api/x/../health");
		expect(response.statusCode).toBe(401);
		expect(JSON.parse(response.body).error).toBe("AUTH_REQUIRED");
	});

	it("refuses an Authorization header with more than a scheme and a token", async () => {
		server = await bearerHub();
		const response = await server.inject({
			method: "GET",
			url: "/api/hosts",
			headers: { authorization: `Bearer ${TEST_TOKEN} extra` },
		});
		expect(response.statusCode).toBe(401);
		expect(response.json().error).toBe("AUTH_REQUIRED");
	});

	it("records an agent route's refusal as a REST authentication failure", async () => {
		const security: SecurityFields[] = [];
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: dbs,
			skipShellDiscovery: true,
			securityLog: new SecurityLog((_msg, fields) => security.push(fields)),
		});
		const response = await server.inject({
			method: "GET",
			url: "/api/agents/targets",
			headers: { authorization: `Bearer ${"b".repeat(64)}` },
		});
		expect(response.statusCode).toBe(401);
		expect(response.json().error.code).toBe("AUTH_INVALID");
		expect(security.filter((fields) => fields.event === "auth.failure")).toEqual([
			expect.objectContaining({ via: "rest", reason: "invalid_token" }),
		]);
	});

	it("judges the primary alone on a hub built with no token store", async () => {
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			skipShellDiscovery: true,
		});
		const primary = await server.inject({
			method: "GET",
			url: "/api/assets/token",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		const other = await server.inject({
			method: "GET",
			url: "/api/assets/token",
			headers: { authorization: `Bearer ${"b".repeat(64)}` },
		});
		expect(primary.statusCode).toBe(200);
		expect(other.statusCode).toBe(401);
		expect(other.json().error).toBe("AUTH_INVALID");
	});

	/** A hub with the primary token and a token store, as `startHub` builds one. */
	function bearerHub(): Promise<FastifyInstance> {
		return createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
		});
	}

	it("no authToken configured → all routes accessible without auth", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({ method: "GET", url: "/unknown" });
		// Without auth, falls through to 404 — not 401
		expect(response.statusCode).toBe(404);
	});
});

describe("Hub Server — CORS allowlist", () => {
	let server: FastifyInstance;

	afterEach(async () => {
		if (server) await server.close();
	});

	it("allowed origin (localhost:5173) gets Access-Control-Allow-Origin header when explicitly allowed", async () => {
		// SEC-020: localhost:5173 is NOT in the default allowlist — it must be explicitly added
		// (done by startup code after startServer() in non-production, or via corsOrigins override).
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			corsOrigins: ["http://localhost:5173"],
		});
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://localhost:5173" },
		});
		expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
	});

	// A recording's export says its file name and where its parts go on in response
	// headers, which a page of another allowed origin (the desktop's) reads only once
	// exposed (#80). Mutation caught: one of the four left out of `exposedHeaders`.
	it("exposes the export's file name and cursor headers to an allowed origin", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "tauri://localhost" },
		});
		const exposed = String(response.headers["access-control-expose-headers"] ?? "")
			.split(",")
			.map((name) => name.trim())
			.sort();
		// Among those a download exposes (#840).
		expect(exposed).toEqual(
			expect.arrayContaining([
				"Content-Disposition",
				"X-Lasterm-Cast-Last-Seq",
				"X-Lasterm-Cast-Lost",
				"X-Lasterm-Cast-Next-Seq",
			]),
		);
	});

	it("disallowed origin (http://evil.com) gets no CORS allow header", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://evil.com" },
		});
		expect(response.headers["access-control-allow-origin"]).toBeUndefined();
	});

	it("subdomain bypass blocked (http://localhost.evil.com:5173)", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://localhost.evil.com:5173" },
		});
		expect(response.headers["access-control-allow-origin"]).toBeUndefined();
	});

	it("default config allows Tauri origin (tauri://localhost)", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "tauri://localhost" },
		});
		expect(response.headers["access-control-allow-origin"]).toBe("tauri://localhost");
	});

	it("default config allows http://tauri.localhost", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://tauri.localhost" },
		});
		expect(response.headers["access-control-allow-origin"]).toBe("http://tauri.localhost");
	});

	it("empty allowlist rejects all origins", async () => {
		server = await createServer({ tls: getTestTls(), logger: false, corsOrigins: [] });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://localhost:5173" },
		});
		expect(response.headers["access-control-allow-origin"]).toBeUndefined();
	});

	it("missing origin header results in no CORS allow header", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
		});
		expect(response.headers["access-control-allow-origin"]).toBeUndefined();
	});

	it("127.0.0.1 origin is allowed after addCorsOrigins() injects the actual port", async () => {
		// SEC-020: Exact localhost origins are not in defaults — addCorsOrigins() injects them
		// after startServer() returns the actual port.
		server = await createServer({ tls: getTestTls(), logger: false });
		addCorsOrigins("http://127.0.0.1:4100");
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://127.0.0.1:4100" },
		});
		expect(response.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:4100");
	});

	it("localhost:5173 is NOT allowed by default (no wildcard)", async () => {
		// SEC-020: Verify wildcard removal — localhost:5173 must not be allowed without explicit config.
		server = await createServer({ tls: getTestTls(), logger: false, corsOrigins: [] });
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://localhost:5173" },
		});
		expect(response.headers["access-control-allow-origin"]).toBeUndefined();
	});

	it("addCorsOrigins() adds an exact origin to the allowlist", async () => {
		server = await createServer({ tls: getTestTls(), logger: false, corsOrigins: [] });
		addCorsOrigins("http://localhost:9999");
		const response = await server.inject({
			method: "GET",
			url: "/api/health",
			headers: { origin: "http://localhost:9999" },
		});
		expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:9999");
	});
});

describe("Hub Server — startup CORS origin injection", () => {
	let server: FastifyInstance | undefined;
	let dbs: DatabaseManager | undefined;
	const tempDirs: string[] = [];

	afterEach(async () => {
		if (server) await server.close();
		dbs?.close();
		server = undefined;
		dbs = undefined;
		for (const dir of tempDirs.splice(0)) await removeTempDir(dir);
	});

	it("adds the actual bound loopback port so agent mutations are not blocked by Origin guard", async () => {
		const configDir = makeTempDir("lasterm-startup-cors-config-");
		tempDirs.push(configDir);
		dbs = openTestDatabases();
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
			configDir,
		});

		const actualPort = addStartupCorsOrigins("https://127.0.0.1:4217", 4100);
		const response = await server.inject({
			method: "POST",
			url: "/api/agents/fetch",
			headers: {
				authorization: `Bearer ${TEST_TOKEN}`,
				"content-type": "application/json",
				host: "127.0.0.1:4217",
				origin: "https://127.0.0.1:4217",
			},
			payload: { os: "plan9", arch: "x64" },
		});

		expect(actualPort).toBe(4217);
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toEqual({
			code: "UNSUPPORTED_TARGET",
			message: "No Lasterm agent release is built for plan9/x64.",
		});
	});

	it("allows agent mutations from a wildcard CORS origin when the hub Host differs", async () => {
		dbs = openTestDatabases();
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
			corsOrigins: ["https://ui.example.com:*"],
		});

		const response = await server.inject({
			method: "POST",
			url: "/api/agents/fetch",
			headers: {
				authorization: `Bearer ${TEST_TOKEN}`,
				"content-type": "application/json",
				host: "hub.example.com",
				origin: "https://ui.example.com:8443",
			},
			payload: { os: "plan9", arch: "x64" },
		});

		expect(response.statusCode).toBe(400);
		expect(response.json().error.code).toBe("UNSUPPORTED_TARGET");
	});

	it("allows agent mutations from an exact CORS origin regardless of Host", async () => {
		dbs = openTestDatabases();
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			authToken: TEST_TOKEN,
			dbManager: dbs,
			skipShellDiscovery: true,
			corsOrigins: ["https://ui.example.com"],
		});

		const response = await server.inject({
			method: "POST",
			url: "/api/agents/fetch",
			headers: {
				authorization: `Bearer ${TEST_TOKEN}`,
				"content-type": "application/json",
				host: "hub.example.com",
				origin: "https://ui.example.com",
			},
			payload: { os: "plan9", arch: "x64" },
		});

		expect(response.statusCode).toBe(400);
		expect(response.json().error.code).toBe("UNSUPPORTED_TARGET");
	});
});

describe("Hub Server — security headers", () => {
	let server: FastifyInstance | undefined;
	let dbs: DatabaseManager | undefined;
	let configDir: string | undefined;

	afterEach(async () => {
		if (server) await server.close();
		dbs?.close();
		if (configDir) await removeTempDir(configDir);
		server = undefined;
		dbs = undefined;
		configDir = undefined;
	});

	async function createProtectedAssetServer(
		kind: (typeof PUBLIC_ASSET_CASES)[number]["kind"],
		filename: string,
		body: Buffer | string,
	): Promise<string> {
		configDir = makeTempDir("lasterm-public-corp-");
		mkdirSync(join(configDir, kind), { recursive: true });
		writeFileSync(join(configDir, kind, filename), body);
		dbs = openTestDatabases();
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: dbs,
			skipShellDiscovery: true,
			configDir,
		});

		const tokenRes = await server.inject({ method: "GET", url: "/api/assets/token" });
		const { assetToken } = tokenRes.json<{ assetToken: string }>();
		return assetToken;
	}

	it.each(PUBLIC_ASSET_CASES)(
		"GET /public/$kind/:file serves signed public assets with same-origin CORP (#194)",
		async ({ kind, filename, body }) => {
			const assetToken = await createProtectedAssetServer(kind, filename, body);

			const response = await server?.inject({
				method: "GET",
				url: `/public/${kind}/${filename}?asset_token=${assetToken}`,
				headers: { origin: "tauri://localhost" },
			});

			expect(response?.statusCode).toBe(200);
			expect(response?.headers["cross-origin-resource-policy"]).toBe("same-origin");
		},
	);

	it.each(PUBLIC_ASSET_CASES)(
		"GET /public/$kind/:file rejects missing asset token",
		async ({ kind, filename, body }) => {
			await createProtectedAssetServer(kind, filename, body);

			const response = await server?.inject({
				method: "GET",
				url: `/public/${kind}/${filename}`,
				headers: { origin: "tauri://localhost" },
			});

			expect(response?.statusCode).toBe(403);
			expect(response?.json<{ error: { code: string } }>().error.code).toBe("ASSET_TOKEN_REQUIRED");
		},
	);

	it.each(PUBLIC_ASSET_CASES)(
		"GET /public/$kind/:file rejects invalid asset token",
		async ({ kind, filename, body }) => {
			await createProtectedAssetServer(kind, filename, body);

			const response = await server?.inject({
				method: "GET",
				url: `/public/${kind}/${filename}?asset_token=bad-token`,
				headers: { origin: "tauri://localhost" },
			});

			expect(response?.statusCode).toBe(403);
			expect(response?.json<{ error: { code: string } }>().error.code).toBe("ASSET_TOKEN_REQUIRED");
		},
	);

	it("GET /public/system-fonts/:file needs the asset token like every served asset (#100)", async () => {
		const assetToken = await createProtectedAssetServer("fonts", "unused.woff2", "x");

		const missing = await server?.inject({
			method: "GET",
			url: "/public/system-fonts/unknown.ttf",
		});
		expect(missing?.statusCode).toBe(403);
		expect(missing?.json<{ error: { code: string } }>().error.code).toBe("ASSET_TOKEN_REQUIRED");

		// With the token the request reaches the route, which knows no such font.
		const signed = await server?.inject({
			method: "GET",
			url: `/public/system-fonts/unknown.ttf?asset_token=${assetToken}`,
		});
		expect(signed?.statusCode).toBe(404);
		expect(signed?.json<{ error: { code: string } }>().error.code).toBe("FONT_NOT_FOUND");
	});

	/**
	 * A hub as production starts it: a bearer and a token store (#194). Returns
	 * the asset token the browser would use, and a paired token besides the
	 * primary one.
	 */
	async function createAuthenticatedAssetServer(
		kind: (typeof PUBLIC_ASSET_CASES)[number]["kind"],
		filename: string,
		body: Buffer | string,
	): Promise<{ assetToken: string; paired: { id: string; token: string } }> {
		configDir = makeTempDir("lasterm-public-bearer-");
		mkdirSync(join(configDir, kind), { recursive: true });
		writeFileSync(join(configDir, kind, filename), body);
		dbs = openTestDatabases();
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: dbs,
			skipShellDiscovery: true,
			configDir,
			authToken: TEST_TOKEN,
		});
		const paired = createToken(dbs.meta, { label: "paired", expiresAt: null });
		const tokenRes = await server.inject({
			method: "GET",
			url: "/api/assets/token",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		return { assetToken: tokenRes.json<{ assetToken: string }>().assetToken, paired };
	}

	it.each(PUBLIC_ASSET_CASES)(
		"GET /public/$kind/:file serves the file to the bearer alone (#194)",
		async ({ kind, filename, body }) => {
			await createAuthenticatedAssetServer(kind, filename, body);

			const response = await server?.inject({
				method: "GET",
				url: `/public/${kind}/${filename}`,
				headers: { authorization: `Bearer ${TEST_TOKEN}` },
			});

			expect(response?.statusCode).toBe(200);
			expect(response?.rawPayload.equals(Buffer.from(body))).toBe(true);
		},
	);

	it("GET /public/system-fonts/:file reaches its route with the bearer alone (#194)", async () => {
		await createAuthenticatedAssetServer("fonts", "unused.woff2", "x");

		const response = await server?.inject({
			method: "GET",
			url: "/public/system-fonts/unknown.ttf",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});

		expect(response?.statusCode).toBe(404);
		expect(response?.json<{ error: { code: string } }>().error.code).toBe("FONT_NOT_FOUND");
	});

	it("GET /public/wallpapers/:file serves a paired bearer, not only the primary one (#194)", async () => {
		const { paired } = await createAuthenticatedAssetServer("wallpapers", "w.png", "png-bytes");

		const response = await server?.inject({
			method: "GET",
			url: "/public/wallpapers/w.png",
			headers: { authorization: `Bearer ${paired.token}` },
		});

		expect(response?.statusCode).toBe(200);
		expect(response?.body).toBe("png-bytes");
	});

	it("an asset token alone still opens /public on a hub with a bearer, with same-origin CORP (#194)", async () => {
		const { assetToken } = await createAuthenticatedAssetServer("wallpapers", "w.png", "png-bytes");

		const response = await server?.inject({
			method: "GET",
			url: `/public/wallpapers/w.png?asset_token=${assetToken}`,
			headers: { origin: "https://evil.example" },
		});

		expect(response?.statusCode).toBe(200);
		expect(response?.headers["cross-origin-resource-policy"]).toBe("same-origin");
	});

	it.each([
		["a wrong bearer", () => "Bearer wrong"],
		["another scheme", () => "Basic eDp5"],
	])("GET /public refuses %s with 401 (#194)", async (_case, header) => {
		await createAuthenticatedAssetServer("wallpapers", "w.png", "png-bytes");

		const response = await server?.inject({
			method: "GET",
			url: "/public/wallpapers/w.png",
			headers: { authorization: header() },
		});

		expect(response?.statusCode).toBe(401);
	});

	it("GET /public refuses a revoked paired bearer with 401 (#194)", async () => {
		const { paired } = await createAuthenticatedAssetServer("wallpapers", "w.png", "png-bytes");
		revokeToken(dbs?.meta as NonNullable<typeof dbs>["meta"], paired.id);

		const response = await server?.inject({
			method: "GET",
			url: "/public/wallpapers/w.png",
			headers: { authorization: `Bearer ${paired.token}` },
		});

		expect(response?.statusCode).toBe(401);
	});

	it("a bearer opens nothing on /public when the hub has no bearer configured (#194)", async () => {
		await createProtectedAssetServer("wallpapers", "w.png", "png-bytes");

		const response = await server?.inject({
			method: "GET",
			url: "/public/wallpapers/w.png",
			headers: { authorization: "Bearer anything" },
		});

		expect(response?.statusCode).toBe(403);
		expect(response?.json<{ error: { code: string } }>().error.code).toBe("ASSET_TOKEN_REQUIRED");
	});

	it.each(["/unknown", "/public/other/x"])(
		"%s keeps answering without credentials on a hub with a bearer (#194)",
		async (path) => {
			await createAuthenticatedAssetServer("wallpapers", "w.png", "png-bytes");

			const response = await server?.inject({ method: "GET", url: path });

			expect(response?.statusCode).toBe(404);
		},
	);

	it("GET /public/system-fonts/:file needs the asset token whatever its spelling", async () => {
		const assetToken = await createProtectedAssetServer("fonts", "unused.woff2", "x");

		// The router decodes %73 to the system-font route; the gate must judge that route.
		const missing = await server?.inject({
			method: "GET",
			url: "/public/%73ystem-fonts/unknown.ttf",
		});
		expect(missing?.statusCode).toBe(403);
		expect(missing?.json<{ error: { code: string } }>().error.code).toBe("ASSET_TOKEN_REQUIRED");

		const signed = await server?.inject({
			method: "GET",
			url: `/public/%73ystem-fonts/unknown.ttf?asset_token=${assetToken}`,
		});
		expect(signed?.statusCode).toBe(404);
		expect(signed?.json<{ error: { code: string } }>().error.code).toBe("FONT_NOT_FOUND");
	});

	it("GET /api/health keeps Helmet's same-origin CORP", async () => {
		server = await createServer({ tls: getTestTls(), logger: false });

		const response = await server.inject({ method: "GET", url: "/api/health" });

		expect(response.statusCode).toBe(200);
		expect(response.headers["cross-origin-resource-policy"]).toBe("same-origin");
	});
});

describe("Hub Server — listening", () => {
	/** A server whose `listen` refuses `refused` with EACCES, as Windows does a reserved port. */
	function refusingServer(refused: number) {
		const listen = vi.fn(async ({ port }: { host: string; port: number }) => {
			if (port === refused) {
				throw Object.assign(new Error(`listen EACCES: 127.0.0.1:${port}`), { code: "EACCES" });
			}
			return `https://127.0.0.1:${port === 0 ? 50_123 : port}`;
		});
		const info = vi.fn();
		return { server: { listen, log: { info } } as unknown as FastifyInstance, listen, info };
	}

	it("moves an explicit port past one the system refuses, and logs where it went (#573)", async () => {
		const { server, listen, info } = refusingServer(4100);
		await expect(startServer(server, { port: 4100 })).resolves.toBe("https://127.0.0.1:4101");
		expect(listen.mock.calls.map(([options]) => options)).toEqual([
			{ host: "127.0.0.1", port: 4100 },
			{ host: "127.0.0.1", port: 4101 },
		]);
		expect(info).toHaveBeenCalledWith(
			{ basePort: 4100, port: 4101 },
			"hub: port unavailable, using zero_conf port",
		);
	});

	it("leaves the port to the system when none is asked for, without the fallback", async () => {
		const { server, listen, info } = refusingServer(0);
		await expect(startServer(server)).rejects.toMatchObject({ code: "EACCES" });
		expect(listen.mock.calls.map(([options]) => options)).toEqual([{ host: "127.0.0.1", port: 0 }]);
		expect(info).not.toHaveBeenCalled();
	});
});

describe("Hub Server — remote access (#96)", () => {
	let hub: TestHub;
	const sockets: Socket[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const socket of sockets.splice(0)) socket.destroy();
		await hub.close();
	});

	const SIDES = ["private", "remote"] as const;
	const AS_OWNER = { "x-lasterm-owner": OWNER };
	const agentChange = async (side: Side, origin: string) =>
		hub.ask(side, "POST", "/api/agents/import", { headers: { origin } });
	/** Whether a change of an agent asked from `origin` is let through, with that origin in the CORS header. */
	async function takesOrigin(origin: string): Promise<boolean> {
		const answer = await agentChange("private", origin);
		const refused = answer.status === 403;
		// Let through, it reaches the route, which finds no file in it.
		expect(answer.body.error.code).toBe(refused ? "ORIGIN_FORBIDDEN" : "BAD_MULTIPART");
		expect(answer.headers["access-control-allow-origin"]).toBe(refused ? undefined : origin);
		return !refused;
	}
	/** A big file of this computer, and the path that downloads it: more than the sockets hold. */
	function bigFile(): string {
		const [local] = new MetaDAL(hub.dbs.meta).listLocalHosts();
		const path = join(hub.configDir, "big.bin");
		writeFileSync(path, Buffer.alloc(64 * 1024 * 1024, 1));
		return `/api/hosts/${local?.id}/files/content?path=${encodeURIComponent(path)}`;
	}
	const tokensOf = async (side: Side, token?: string) =>
		(await hub.ask(side, "GET", "/api/auth/tokens", token === undefined ? {} : { token })).body
			.tokens as { id: string; current: boolean; label: string; windows: number }[];
	const idOf = async (token: string) =>
		(await tokensOf("private", token)).find(({ current }) => current)?.id as string;

	describe("who it lets in", () => {
		it("refuses the primary token as an unknown one, also while the store fails, which this computer still takes", async () => {
			hub = await startTestHub();
			const unknown = await hub.ask("remote", "GET", "/api/hosts", { token: "f".repeat(64) });
			const primary = await hub.ask("remote", "GET", "/api/hosts");
			expect(primary.status).toBe(401);
			expect(primary.text).toBe(unknown.text);
			expect((await hub.ask("private", "GET", "/api/hosts")).status).toBe(200);

			const store = failTokenStore(hub.dbs);
			const other = await hub.ask("remote", "GET", "/api/access", { token: "f".repeat(64) });
			const failing = await hub.ask("remote", "GET", "/api/access");
			expect(other.status).toBe(503);
			expect([failing.status, failing.text]).toEqual([other.status, other.text]);
			expect((await hub.ask("private", "GET", "/api/access")).status).toBe(200);
			store.mockRestore();
		});

		it.each([
			["private", "remote"],
			["remote", "private"],
		] as const)(
			"pairs with a code asked on the %s listener and given on the %s one, for both",
			async (asked, given) => {
				hub = await startTestHub();
				const first = await hub.pair();
				const code = await hub.ask(asked, "POST", "/api/pair", { token: first });
				expect(code.status).toBe(201);
				const paired = await hub.ask(given, "POST", "/api/pair/verify", {
					token: null,
					body: { code: code.body.code },
				});
				expect(paired.status).toBe(200);
				for (const side of SIDES) {
					const answer = await hub.ask(side, "GET", "/api/hosts", { token: paired.body.token });
					expect(answer.status).toBe(200);
				}
			},
		);

		it("counts the codes of both listeners together: a fourth is refused on either", async () => {
			hub = await startTestHub();
			const token = await hub.pair();
			for (const side of ["private", "remote", "private"] as const) {
				expect((await hub.ask(side, "POST", "/api/pair", { token })).status).toBe(201);
			}
			for (const side of SIDES) {
				expect((await hub.ask(side, "POST", "/api/pair", { token })).status).toBe(429);
			}
		});

		it("tells who may change the access by the listener, not by the credential", async () => {
			hub = await startTestHub();
			const token = await hub.pair();
			const said = async (side: Side) =>
				(await hub.ask(side, "GET", "/api/access", { token })).body.may_change;
			expect([await said("private"), await said("remote")]).toEqual([true, false]);
		});

		it("gives a file, an archive and the logs by a pairing's link, and nothing by one of the primary token", async () => {
			hub = await startTestHub();
			const token = await hub.pair();
			const [local] = new MetaDAL(hub.dbs.meta).listLocalHosts();
			const files = `/api/hosts/${local?.id}/files`;
			const path = join(hub.configDir, "report.txt");
			writeFileSync(path, "the report");
			mkdirSync(join(hub.configDir, "logs"));
			writeFileSync(join(hub.configDir, "logs", "hub.jsonl"), "{}\n");
			const plan = {
				name: "all.zip",
				entries: [{ source: path, dest: "report.txt", kind: "file" }],
				skipped: [],
			};
			/** The one file of an archive, stored as it is, by the directory that ends it. */
			const storedOf = (zip: Buffer) => {
				const end = zip.length - 22;
				expect(zip.readUInt32LE(end)).toBe(0x06054b50);
				const size = zip.readUInt32LE(zip.readUInt32LE(end + 16) + 24);
				const start = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
				return zip.toString("utf8", start, start + size);
			};
			const same = (bytes: Buffer) => bytes.toString();
			const logOf = (zip: Buffer) =>
				Object.entries(readZip(zip)).find(([name]) => name.endsWith("hub.jsonl"))?.[1];
			for (const [ticket, content, body, fileOf, holds] of [
				[`${files}/content-ticket`, `${files}/content`, { path }, same, "the report"],
				[`${files}/archive-ticket`, `${files}/archive`, plan, storedOf, "the report"],
				[
					"/api/logs/machines/local/ticket",
					"/api/logs/machines/local/content",
					undefined,
					logOf,
					"{}\n",
				],
			] as const) {
				const linkOf = async (bearer: string) => {
					const given = await hub.ask("private", "POST", ticket, {
						token: bearer,
						...(body !== undefined && { body }),
					});
					expect(given.status, `${ticket}: ${given.text}`).toBe(200);
					return `${content}?ticket=${given.body.ticket}`;
				};
				const paired = await hub.ask("remote", "GET", await linkOf(token), { token: null });
				expect(paired.status, content).toBe(200);
				expect(fileOf(paired.bytes)).toBe(holds);
				const primary = await hub.ask("remote", "GET", await linkOf(PRIMARY), { token: null });
				expect(primary.status, content).toBe(401);
				const here = await hub.ask("private", "GET", await linkOf(PRIMARY), { token: null });
				expect(here.status, content).toBe(200);
			}
		});

		it("gives the health answer alone without a credential", async () => {
			hub = await startTestHub();
			mkdirSync(join(hub.configDir, "wallpapers"), { recursive: true });
			writeFileSync(join(hub.configDir, "wallpapers", "Sea.png"), "fake-png");
			const status = async (method: string, path: string) =>
				(await hub.ask("remote", method, path, { token: null })).status;
			expect(await status("GET", "/api/access")).toBe(401);
			expect(await status("POST", "/api/pair")).toBe(401);
			expect(await status("GET", "/api/auth/tokens")).toBe(401);
			expect(await status("GET", "/public/wallpapers/Sea.png")).toBe(403);
			expect(await status("GET", "/api/health")).toBe(200);
		});

		it("shows every device and disconnects another, but not the desktop application", async () => {
			const security: SecurityFields[] = [];
			hub = await startTestHub({
				securityLog: new SecurityLog((_msg, fields) => security.push(fields)),
			});
			const token = await hub.pair();
			const other = await hub.pair({ given: "private" });
			const desktop = await hub.socket("private");
			await desktop.authenticate(PRIMARY);
			const phone = await hub.socket("remote");
			await phone.authenticate(other);
			expect((await tokensOf("remote", token)).map(({ id }) => id).sort()).toEqual(
				[PRIMARY_TOKEN_ID, await idOf(token), await idOf(other)].sort(),
			);

			const disconnect = (side: Side, id: string) =>
				hub.ask(side, "POST", `/api/auth/tokens/${id}/disconnect`, { token });
			expect((await disconnect("remote", await idOf(other))).status).toBeLessThan(300);
			await vi.waitFor(() => expect(phone.types()).toContain("DISCONNECTED"));
			const refused = await disconnect("remote", PRIMARY_TOKEN_ID);
			expect(refused.status).toBe(403);
			expect(refused.body.error.code).toBe("NOT_ALLOWED_REMOTELY");
			expect(security).toContainEqual(
				expect.objectContaining({ event: "token.disconnect", outcome: "not_allowed" }),
			);
			await desktop.ping();

			expect((await disconnect("private", PRIMARY_TOKEN_ID)).status).toBeLessThan(300);
			await vi.waitFor(() => expect(desktop.types()).toContain("DISCONNECTED"));
		});
	});

	describe("what stays with this computer", () => {
		const onShutdown = vi.fn();
		const onQuit = vi.fn();
		beforeEach(async () => {
			onShutdown.mockReset();
			onQuit.mockReset().mockResolvedValue({ ok: true, message: "", stdout: "", stderr: "" });
			hub = await startTestHub({
				onShutdown,
				onQuit,
				onQuitDelivered: () => undefined,
			} as Partial<ServerOptions>);
		});

		it.each(["/api/quit", "/api/shutdown", "/%61pi/quit"])(
			"%s ends nothing remotely, with or without its token",
			async (path) => {
				for (const headers of [AS_OWNER, {}]) {
					const refused = await hub.ask("remote", "POST", path, { token: null, headers });
					expect(refused.status).toBe(403);
					expect(refused.body.error).toBe("NOT_ALLOWED_REMOTELY");
				}
				expect(onQuit).not.toHaveBeenCalled();
				expect(onShutdown).not.toHaveBeenCalled();
				expect((await hub.ask("private", "GET", "/api/health")).status).toBe(200);
			},
		);

		it("quits and shuts down from this computer", async () => {
			expect((await hub.ask("private", "POST", "/api/quit", { headers: AS_OWNER })).status).toBe(
				200,
			);
			expect(onQuit).toHaveBeenCalledOnce();
			const ended = await hub.ask("private", "POST", "/api/shutdown?force=1", {
				headers: AS_OWNER,
			});
			expect(ended.status).toBeLessThan(300);
			await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledOnce());
		});

		it("changes the access from this computer alone, a refusal being no use of the pairing", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const token = await hub.pair();
				const id = await idOf(token);
				const lastUse = () =>
					hub.dbs.meta
						.prepare("SELECT expires_at, last_used_at FROM auth_tokens WHERE id = ?")
						.get(id);
				const before = lastUse();
				const text = hub.configText();
				vi.setSystemTime(Date.now() + 3_600_000);
				for (const bearer of [token, null]) {
					const refused = await hub.ask("remote", "PUT", "/api/access", {
						token: bearer,
						body: { enabled: false },
					});
					expect(refused.status).toBe(403);
				}
				expect(lastUse()).toEqual(before);
				expect(hub.configText()).toBe(text);
				expect((await hub.ask("private", "GET", "/api/access")).body.state).toBe("open");

				const changed = await hub.ask("private", "PUT", "/api/access", {
					token,
					body: { enabled: false },
				});
				expect(changed.body).toMatchObject({ state: "off" });
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("a change of it", () => {
		it.each(["turned off", "its port changed", "its address alone changed"])(
			"ends every remote connection, without a word, and no private one: %s",
			async (change) => {
				hub = await startTestHub();
				const token = await hub.pair();
				const path = bigFile();
				const downloads = {
					remote: await stalledDownload("remote", hub.remotePort, path, { token }),
					private: await stalledDownload("private", hub.privatePort, path, { token }),
				};
				const remote = await hub.socket("remote");
				await remote.authenticate(token);
				const here = await hub.socket("private");
				await here.authenticate(token);

				const port = change === "its port changed" ? await freePort() : hub.remotePort;
				const saved = await hub.save(
					change === "turned off"
						? { enabled: false }
						: {
								enabled: true,
								address: change.includes("address") ? `${ADDRESS}:8443` : ADDRESS,
								port,
							},
				);
				expect(saved.body.state).toBe(change === "turned off" ? "off" : "open");
				await vi.waitFor(() => expect(remote.dropped).toBe(true));
				expect(await downloads.remote.finish()).toBe(false);
				expect(remote.types()).not.toContain("DISCONNECTED");
				await here.ping();
				expect(await downloads.private.finish()).toBe(true);

				if (change === "turned off") {
					// The port is anyone's again; then the same device comes back without a code.
					await (await holdPort(hub.remotePort)).free();
					await hub.save({ enabled: true, address: ADDRESS, port });
				}
				const back = await RawSocket.open(port, true);
				await back.authenticate(token);
				back.destroy();
			},
		);

		it("ends a remote download within a second of the hub's stop, which waits for no client", async () => {
			hub = await startTestHub();
			const download = await stalledDownload("remote", hub.remotePort, bigFile(), {
				token: await hub.pair(),
			});
			// The hub's second passes only when told: the client reads nothing more, and nothing else ends.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const closing = hub.server.close();
				for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
				await vi.advanceTimersByTimeAsync(1_000);
				await closing;
			} finally {
				vi.useRealTimers();
			}
			expect(await download.finish()).toBe(false);
		});
	});

	describe("its address, as an origin", () => {
		it("is read as a browser reads it, and accepted while the access is open", async () => {
			hub = await startTestHub({
				config: (port) =>
					`[access]\nenabled = true\naddress = "HTTPS://Desk.Example.com:443/"\nport = ${port}\n`,
			});
			expect((await hub.ask("private", "GET", "/api/access")).body.address).toBe(ADDRESS);
			expect(await takesOrigin(ADDRESS)).toBe(true);
			const token = await hub.pair();
			// The agent goes into this test's own cache.
			const cache = join(hub.configDir, "cache");
			onTestFinished(usePlatformDirs({ state: cache, cache }));
			const name = "lasterm-agent-aarch64-unknown-linux-gnu-0.4.2";
			const form = new FormData();
			for (const [field, value] of Object.entries({
				os: "linux",
				arch: "arm64",
				version: "0.4.2",
				attested: "true",
			})) {
				form.append(field, value);
			}
			form.append("binary", new Blob(["an agent"]), name);
			const sum = createHash("sha256").update("an agent").digest("hex");
			form.append("manifest", new Blob([`${sum}  ${name}\n`]), "SHA256SUMS.txt");
			const sent = new Response(form);
			const remotely = await hub.ask("remote", "POST", "/api/agents/import", {
				token,
				headers: { origin: ADDRESS, "content-type": sent.headers.get("content-type") as string },
				body: new Uint8Array(await sent.arrayBuffer()),
			});
			expect(remotely.status, remotely.text).toBe(200);
			expect(remotely.headers["access-control-allow-origin"]).toBe(ADDRESS);
			expect(remotely.body.path.startsWith(cache)).toBe(true);
			expect(readFileSync(remotely.body.path, "utf8")).toBe("an agent");

			const other = "https://other.example.com";
			await hub.save({ enabled: true, address: other, port: hub.remotePort });
			const former = await hub.ask("remote", "POST", "/api/agents/import", {
				token,
				headers: { origin: ADDRESS },
			});
			expect([former.status, former.body.error.code]).toEqual([403, "ORIGIN_FORBIDDEN"]);
			expect(former.headers["access-control-allow-origin"]).toBeUndefined();
			expect(await takesOrigin(other)).toBe(true);
			expect(await takesOrigin(ADDRESS)).toBe(false);
			await hub.save({ enabled: false });
			expect(await takesOrigin(other)).toBe(false);
		});

		it("stays accepted without the access when cors_origins gives it, or when it is the private listener's own", async () => {
			hub = await startTestHub({ corsOrigins: [ADDRESS] });
			const own = `https://localhost:${hub.privatePort}`;
			addStartupCorsOrigins(`https://127.0.0.1:${hub.privatePort}`);
			await hub.save({ enabled: true, address: own, port: hub.remotePort });
			expect(await takesOrigin(own)).toBe(true);
			await hub.save({ enabled: true, address: ADDRESS, port: hub.remotePort });
			expect(await takesOrigin(own)).toBe(true);
			await hub.save({ enabled: false });
			expect(await takesOrigin(ADDRESS)).toBe(true);
			expect(await takesOrigin(own)).toBe(true);
		});
	});

	it("refuses the 257th connection, before any has sent a word, and still signs a window in on this computer", async () => {
		hub = await startTestHub();
		const open = () =>
			new Promise<{ closed: boolean }>((resolve, reject) => {
				const state = { closed: false };
				const socket = netConnect({ host: "127.0.0.1", port: hub.remotePort });
				sockets.push(socket);
				socket.on("close", () => {
					state.closed = true;
				});
				socket.on("error", () => {});
				socket.once("connect", () => resolve(state));
				socket.once("error", reject);
			});
		const held: { closed: boolean }[] = [];
		// A few at a time: more would be refused by the system, before the hub sees them.
		while (held.length < 256) held.push(...(await Promise.all(Array.from({ length: 32 }, open))));
		const more = await open().catch(() => ({ closed: true }));
		await vi.waitFor(() => expect(more.closed).toBe(true));
		expect(held.filter(({ closed }) => closed)).toEqual([]);
		const window = await hub.socket("private");
		await window.authenticate(PRIMARY);
	});

	describe("a failure nobody foresaw", () => {
		const today = {
			statusCode: 500,
			error: "Internal Server Error",
			message: "cannot open /home/ada/x",
		};
		const withheld =
			'{"error":"INTERNAL_ERROR","message":"The hub could not complete this request."}';
		const onQuit = vi.fn().mockRejectedValue(new Error(today.message));
		beforeEach(async () => {
			const fail = async () => {
				throw new Error(today.message);
			};
			hub = await startTestHub({
				onQuit,
				onQuitDelivered: () => undefined,
				prepare: (server: FastifyInstance) => {
					// Fails past the check of what a request carries, before its route.
					server.addHook("preHandler", async (request) => {
						if (request.headers["x-probe-fail"] !== undefined) await fail();
					});
					server.get("/probe-open", fail);
					server.get("/api/probe-checked", fail);
					server.get("/public/wallpapers/probe/fail", fail);
					server.post(
						"/probe-body",
						{ schema: { body: { type: "object", required: ["a"] } } },
						async () => "ok",
					);
				},
			} as never);
		});

		it("tells whoever no check accepted nothing of it, a pairing in the header or not", async () => {
			const token = await hub.pair();
			for (const side of SIDES) {
				for (const bearer of [token, null]) {
					const answer = await hub.ask(side, "GET", "/probe-open", { token: bearer });
					expect([answer.status, answer.text]).toEqual([500, withheld]);
				}
			}
		});

		it("answers as before a pairing, the key of the resources and the owner token", async () => {
			const token = await hub.pair();
			const checked = await hub.ask("remote", "GET", "/api/probe-checked", { token });
			expect([checked.status, checked.body]).toEqual([500, today]);
			const { assetToken } = (await hub.ask("remote", "GET", "/api/assets/token", { token })).body;
			const asset = await hub.ask(
				"remote",
				"GET",
				`/public/wallpapers/probe/fail?asset_token=${assetToken}`,
				{ token: null },
			);
			expect(asset.body).toEqual(today);
			const quit = await hub.ask("private", "POST", "/api/quit", { headers: AS_OWNER });
			expect(quit.body).toEqual(today);
		});

		it("answers as before a download link", async () => {
			const token = await hub.pair();
			const [local] = new MetaDAL(hub.dbs.meta).listLocalHosts();
			const files = `/api/hosts/${local?.id}/files`;
			const path = join(hub.configDir, "report.txt");
			writeFileSync(path, "the report");
			const { ticket } = (
				await hub.ask("remote", "POST", `${files}/content-ticket`, { token, body: { path } })
			).body;
			const answer = await hub.ask("remote", "GET", `${files}/content?ticket=${ticket}`, {
				token: null,
				headers: { "x-probe-fail": "1" },
			});
			expect([answer.status, answer.body]).toEqual([500, today]);
		});

		it("keeps the 400 of an invalid request", async () => {
			const invalid = await hub.ask("remote", "POST", "/probe-body", { token: null, body: {} });
			expect(invalid.status).toBe(400);
			expect(invalid.body.message).toContain("required property 'a'");
		});
	});

	it("sends no Strict-Transport-Security from either listener", async () => {
		hub = await startTestHub();
		for (const side of SIDES) {
			const { headers } = await hub.ask(side, "GET", "/api/health");
			expect(headers["x-content-type-options"]).toBe("nosniff");
			expect(headers["strict-transport-security"]).toBeUndefined();
		}
	});
});
