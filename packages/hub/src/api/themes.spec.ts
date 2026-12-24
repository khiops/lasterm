import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LastermTheme } from "@lasterm/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../server.fixture.js";
import type { DatabaseManager } from "../storage/db.js";
import { openTestDatabases } from "../storage/db.js";
import { getTestTls } from "../test-tls.fixture.js";
import { ThemeManager } from "../theme-manager.js";
import { registerThemeRoutes } from "./themes.js";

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

const VALID_CUSTOM_THEME: LastermTheme = {
	name: "test-custom",
	type: "dark",
	colors: {
		foreground: "#f8f8f2",
		background: "#282a36",
		cursor: "#f8f8f2",
		selectionBackground: "#44475a",
		black: "#21222c",
		red: "#ff5555",
		green: "#50fa7b",
		yellow: "#f1fa8c",
		blue: "#bd93f9",
		magenta: "#ff79c6",
		cyan: "#8be9fd",
		white: "#f8f8f2",
		brightBlack: "#6272a4",
		brightRed: "#ff6e6e",
		brightGreen: "#69ff94",
		brightYellow: "#ffffa5",
		brightBlue: "#d6acff",
		brightMagenta: "#ff92df",
		brightCyan: "#a4ffff",
		brightWhite: "#ffffff",
	},
	ui: {
		tabBar: "#21222c",
		tabActive: "#282a36",
		tabInactive: "#21222c",
		tabHover: "#343746",
		sidebar: "#21222c",
		sidebarText: "#f8f8f2",
		sidebarActive: "#343746",
		hostRail: "#191a21",
		border: "#191a21",
		accent: "#bd93f9",
		badge: "#ff5555",
		scrollbarThumb: "#6272a4",
		scrollbarTrack: "#00000000",
		searchHighlight: "#f1fa8c40",
		searchHighlightActive: "#f1fa8caa",
	},
};

let dbs: DatabaseManager;
let server: FastifyInstance;
let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "lasterm-theme-api-test-"));
	dbs = openTestDatabases();
	server = await createServer({
		tls: getTestTls(),
		logger: false,
		dbManager: dbs,
		skipShellDiscovery: true,
		configDir: tempDir,
	});
});

afterEach(async () => {
	await server.close();
	dbs.close();
});

// ─── Theme Routes ────────────────────────────────────────────────────────────

describe("GET /api/themes", () => {
	it("returns list of themes including bundled", async () => {
		const res = await server.inject({ method: "GET", url: "/api/themes" });
		expect(res.statusCode).toBe(200);
		const body = res.json<LastermTheme[]>();
		expect(Array.isArray(body)).toBe(true);
		// Should have at least the bundled themes
		expect(body.length).toBeGreaterThanOrEqual(9);
		expect(body.find((t) => t.name === "dracula")).toBeTruthy();
	});
});

describe("GET /api/themes/:name", () => {
	it("returns specific theme", async () => {
		const res = await server.inject({ method: "GET", url: "/api/themes/dracula" });
		expect(res.statusCode).toBe(200);
		const body = res.json<LastermTheme>();
		expect(body.name).toBe("dracula");
		expect(body.type).toBe("dark");
		expect(body.colors).toBeTruthy();
		expect(body.ui).toBeTruthy();
	});

	it("returns 404 for missing theme", async () => {
		const res = await server.inject({ method: "GET", url: "/api/themes/nonexistent" });
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("THEME_NOT_FOUND");
	});

	it("returns 400 for path traversal name", async () => {
		const res = await server.inject({
			method: "GET",
			url: "/api/themes/..%2F..%2Fetc%2Fpasswd",
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("INVALID_NAME");
	});
});

describe("POST /api/themes", () => {
	it("creates new theme", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/themes",
			payload: VALID_CUSTOM_THEME,
		});
		expect(res.statusCode).toBe(201);
		const body = res.json<{ name: string }>();
		expect(body.name).toBe("test-custom");

		// Verify it can be retrieved
		const get = await server.inject({ method: "GET", url: "/api/themes/test-custom" });
		expect(get.statusCode).toBe(200);
		expect(get.json<LastermTheme>().name).toBe("test-custom");
	});

	it("rejects duplicate (409)", async () => {
		// Create first
		await server.inject({
			method: "POST",
			url: "/api/themes",
			payload: VALID_CUSTOM_THEME,
		});

		// Attempt duplicate
		const res = await server.inject({
			method: "POST",
			url: "/api/themes",
			payload: VALID_CUSTOM_THEME,
		});
		expect(res.statusCode).toBe(409);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("THEME_EXISTS");
	});

	it("rejects invalid theme (400)", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/themes",
			payload: { name: "bad", type: "dark" },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("INVALID_THEME");
	});
});

describe("PUT /api/themes/:name", () => {
	it("updates theme", async () => {
		// Create theme first
		await server.inject({
			method: "POST",
			url: "/api/themes",
			payload: VALID_CUSTOM_THEME,
		});

		// Update it with a modified author
		const updated = { ...VALID_CUSTOM_THEME, author: "Updated Author" };
		const res = await server.inject({
			method: "PUT",
			url: "/api/themes/test-custom",
			payload: updated,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ name: string }>();
		expect(body.name).toBe("test-custom");

		// Verify the update
		const get = await server.inject({ method: "GET", url: "/api/themes/test-custom" });
		expect(get.json<LastermTheme>().author).toBe("Updated Author");
	});

	it("creates a theme under a free name", async () => {
		const res = await server.inject({
			method: "PUT",
			url: "/api/themes/brand-new",
			payload: VALID_CUSTOM_THEME,
		});
		expect(res.statusCode).toBe(200);

		const get = await server.inject({ method: "GET", url: "/api/themes/brand-new" });
		expect(get.json<LastermTheme>()).toEqual({ ...VALID_CUSTOM_THEME, name: "brand-new" });
	});
});

describe("DELETE /api/themes/:name", () => {
	it("removes custom theme", async () => {
		// Create first
		await server.inject({
			method: "POST",
			url: "/api/themes",
			payload: VALID_CUSTOM_THEME,
		});

		const res = await server.inject({
			method: "DELETE",
			url: "/api/themes/test-custom",
		});
		expect(res.statusCode).toBe(204);

		// Verify it's gone
		const get = await server.inject({ method: "GET", url: "/api/themes/test-custom" });
		expect(get.statusCode).toBe(404);
	});

	it("rejects bundled theme (409)", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/themes/dracula",
		});
		expect(res.statusCode).toBe(409);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("BUNDLED_THEME");
	});
});

// Appearance config routes have been moved to config.ts (PUT /api/config/appearance)

// ─── Every client hears that the themes changed (#479) ───────────────────────
//
// A theme edited or removed in one window may be the theme another is showing.

describe("theme writes — CONFIG_CHANGED", () => {
	let mini: FastifyInstance;
	let announced: unknown[];
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "lasterm-theme-announce-"));
		const manager = new ThemeManager(dir);
		await manager.init();
		mini = Fastify({ logger: false });
		announced = [];
		registerThemeRoutes(mini, manager, (msg) => announced.push(msg));
	});

	afterEach(async () => {
		await mini.close();
	});

	it("announces a theme created, changed, and removed", async () => {
		expect(
			(await mini.inject({ method: "POST", url: "/api/themes", payload: VALID_CUSTOM_THEME }))
				.statusCode,
		).toBe(201);
		expect(
			(
				await mini.inject({
					method: "PUT",
					url: `/api/themes/${VALID_CUSTOM_THEME.name}`,
					payload: VALID_CUSTOM_THEME,
				})
			).statusCode,
		).toBe(200);
		expect(
			(await mini.inject({ method: "DELETE", url: `/api/themes/${VALID_CUSTOM_THEME.name}` }))
				.statusCode,
		).toBe(204);

		expect(announced).toEqual([
			{ type: "CONFIG_CHANGED", scope: "appearance" },
			{ type: "CONFIG_CHANGED", scope: "appearance" },
			{ type: "CONFIG_CHANGED", scope: "appearance" },
		]);
	});

	it.each([
		["PUT", "a theme of its own", JSON.stringify({ ...VALID_CUSTOM_THEME, name: "dracula" })],
		["PUT", "what no theme is", "{}"],
		["PUT", "nothing", null],
		["POST", "what no theme is", "{}"],
		["POST", "nothing", null],
	] as const)(
		"refuses a %s under a bundled theme's name whose file holds %s",
		async (method, _what, held) => {
			const file = join(dir, "themes", "dracula.json");
			if (held === null) await rm(file);
			else await writeFile(file, held);

			const res = await mini.inject({
				method,
				url: method === "PUT" ? "/api/themes/dracula" : "/api/themes",
				payload: method === "PUT" ? VALID_CUSTOM_THEME : { ...VALID_CUSTOM_THEME, name: "dracula" },
			});

			expect(res.statusCode).toBe(409);
			expect(res.json<{ error: { code: string } }>().error.code).toBe("BUNDLED_THEME");
			expect(await readFile(file, "utf-8").catch(() => null)).toBe(held);
			expect(announced).toEqual([]);
		},
	);

	it("announces nothing for a write it refused", async () => {
		await mini.inject({
			method: "POST",
			url: "/api/themes",
			payload: { name: "Not A Valid Name" },
		});
		await mini.inject({ method: "DELETE", url: "/api/themes/catppuccin-mocha" });

		expect(announced).toEqual([]);
	});
});
