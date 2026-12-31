import type { ChannelStatus, SessionStatus } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../server.fixture.js";
import type { DatabaseManager } from "../storage/db.js";
import { openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import {
	type ChunkSeed,
	countChunks,
	seedChunks,
	watchEventLoop,
} from "../storage/spool.fixture.js";
import { Statement } from "../storage/sqlite.js";
import { getTestTls } from "../test-tls.fixture.js";
import { validateCreateHost } from "./hosts.js";

// ─── Mock ssh-config-parser (controls readSshConfig in tests) ────────────────

vi.mock("../ssh/ssh-config-parser.js", () => ({
	readSshConfig: vi.fn(() => ({ entries: [], hasInclude: false })),
	parseSshConfig: vi.fn(() => ({ entries: [], hasInclude: false })),
}));

// Whether an agent is running is a fact about the machine the tests happen to
// run on. Held here so no case depends on it.
vi.mock("../session/ssh-agent-address.js", () => ({
	sshAgentAddress: vi.fn(() => null),
	windowsAgentPipeExists: vi.fn(() => false),
}));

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

let dbs: DatabaseManager;
let server: FastifyInstance;

beforeEach(async () => {
	dbs = openTestDatabases();
	server = await createServer({
		tls: getTestTls(),
		logger: false,
		dbManager: dbs,
		skipShellDiscovery: true,
	});
});

afterEach(async () => {
	await server.close();
	dbs.close();
});

describe("GET /api/release/latest", () => {
	it("reads the public release without forwarding local credentials", async () => {
		const upstream = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				Response.json({ tag_name: "v0.10.0", draft: false, prerelease: false }),
			);
		try {
			const reply = await server.inject({
				url: "/api/release/latest",
				headers: { authorization: "Bearer local-caller" },
			});
			expect(reply.json()).toEqual({ version: "0.10.0" });
			expect(upstream).toHaveBeenCalledExactlyOnceWith(
				"https://api.github.com/repos/khiops/lasterm/releases/latest",
				{
					headers: { Accept: "application/vnd.github+json", "User-Agent": "lasterm-release-check" },
					redirect: "error",
					signal: expect.any(AbortSignal),
				},
			);
		} finally {
			upstream.mockRestore();
		}
	});

	it.each([
		["offline", () => Promise.reject(new Error("network unavailable"))],
		["limited", () => new Response(null, { status: 429 })],
		["preview", () => Response.json({ tag_name: "v0.10.0", draft: false, prerelease: true })],
		["draft", () => Response.json({ tag_name: "v0.10.0", draft: true, prerelease: false })],
		["invalid tag", () => Response.json({ tag_name: "nightly", draft: false, prerelease: false })],
		[
			"oversized",
			() =>
				Response.json({
					tag_name: "v0.10.0",
					draft: false,
					prerelease: false,
					body: "x".repeat(256 * 1024),
				}),
		],
	])("returns no version with an unusable %s response", async (_label, response) => {
		const upstream = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => response());
		try {
			expect((await server.inject({ url: "/api/release/latest" })).json()).toEqual({
				version: null,
			});
		} finally {
			upstream.mockRestore();
		}
	});
});

// ─── Hosts ────────────────────────────────────────────────────────────────────

describe("GET /api/hosts", () => {
	it("returns at least the built-in local host", async () => {
		const res = await server.inject({ method: "GET", url: "/api/hosts" });
		expect(res.statusCode).toBe(200);
		const body = res.json<unknown[]>();
		expect(Array.isArray(body)).toBe(true);
		// ensureLocalHost creates a 'local' host on startup
		expect(body.length).toBeGreaterThanOrEqual(1);
	});

	it("keeps one local host, the renamed one, across a restart (#658)", async () => {
		const locals = async () =>
			(await server.inject({ method: "GET", url: "/api/hosts" }))
				.json<Array<{ id: string; type: string; label: string }>>()
				.filter((host) => host.type === "local")
				.map((host) => [host.id, host.label]);

		const before = await locals();
		expect(before).toHaveLength(1);
		const id = before[0]?.[0];
		const renamed = await server.inject({
			method: "PUT",
			url: `/api/hosts/${id}`,
			payload: { label: "workstation" },
		});
		expect(renamed.statusCode).toBe(200);

		// The hub stops and starts again on the same profile.
		await server.close();
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: dbs,
			skipShellDiscovery: true,
		});

		expect(await locals()).toEqual([[id, "workstation"]]);
	});
});

describe("POST /api/hosts", () => {
	it("creates a local host and returns 201", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "my-local" },
		});
		expect(res.statusCode).toBe(201);
		const body = res.json<Record<string, unknown>>();
		expect(body.type).toBe("local");
		expect(body.label).toBe("my-local");
		expect(body.id).toBeTruthy();
		expect(body.created_at).toBeTruthy();
	});

	it("creates an SSH host with all fields and returns 201", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: {
				type: "ssh",
				label: "prod-server",
				ssh_host: "192.168.1.100",
				ssh_port: 2222,
				ssh_auth: "key",
				ssh_key_path: "/home/user/.ssh/id_ed25519",
				color: "#ff0000",
				trust_remote_hints: "ask",
			},
		});
		expect(res.statusCode).toBe(201);
		const body = res.json<Record<string, unknown>>();
		expect(body.type).toBe("ssh");
		expect(body.label).toBe("prod-server");
		expect(body.ssh_host).toBe("192.168.1.100");
		expect(body.ssh_port).toBe(2222);
		expect(body.ssh_auth).toBe("key");
		expect(body.ssh_key_path).toBe("/home/user/.ssh/id_ed25519");
		expect(body.color).toBe("#ff0000");
		expect(body.trust_remote_hints).toBe("ask");
	});

	// POST stores a method for each SSH host it creates, sent or implied by its
	// key path, so connecting to it and going through it sign in the same way; a
	// local host gets only the one sent (#917).
	it("stores the method an SSH host left without one signs in with", async () => {
		async function stored(payload: Record<string, unknown>): Promise<unknown> {
			const res = await server.inject({ method: "POST", url: "/api/hosts", payload });
			expect(res.statusCode, res.body).toBe(201);
			return dbs.meta
				.prepare("SELECT ssh_auth, ssh_key_path FROM hosts WHERE id = ?")
				.get(res.json<{ id: string }>().id);
		}
		const ssh = { type: "ssh", ssh_host: "10.0.0.21" };

		expect(await stored({ ...ssh, label: "no-key" })).toEqual({
			ssh_auth: "agent",
			ssh_key_path: null,
		});
		expect(await stored({ ...ssh, label: "key-path", ssh_key_path: "~/.ssh/id_x" })).toEqual({
			ssh_auth: "key",
			ssh_key_path: "~/.ssh/id_x",
		});
		expect(
			await stored({ ...ssh, label: "sent-agent", ssh_auth: "agent", ssh_key_path: "~/.ssh/id_x" }),
		).toEqual({ ssh_auth: "agent", ssh_key_path: "~/.ssh/id_x" });
		expect(await stored({ ...ssh, label: "blank-path", ssh_key_path: " \t" })).toEqual({
			ssh_auth: "agent",
			ssh_key_path: " \t",
		});
		expect(await stored({ type: "local", label: "local-none" })).toEqual({
			ssh_auth: null,
			ssh_key_path: null,
		});
		expect(await stored({ type: "local", label: "local-sent", ssh_auth: "password" })).toEqual({
			ssh_auth: "password",
			ssh_key_path: null,
		});
	});

	it("refuses a null sign-in method and creates nothing", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "ssh", label: "null-auth", ssh_host: "10.0.0.22", ssh_auth: null },
		});
		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({
			error: {
				code: "VALIDATION_ERROR",
				message: "ssh_auth must be 'agent', 'key', or 'password'",
			},
		});
		expect(
			dbs.meta.prepare("SELECT COUNT(*) AS n FROM hosts WHERE label = 'null-auth'").get(),
		).toEqual({
			n: 0,
		});
	});

	// Each rule of validateCreateHost is unit-tested in hosts.spec.ts; this
	// proves the route consults it and answers with its message.
	it("refuses a host validateCreateHost rejects, with its message", async () => {
		const payload = { type: "local", label: "color-bad", color: "notacolor" } as const;
		const res = await server.inject({ method: "POST", url: "/api/hosts", payload });
		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({
			error: { code: "VALIDATION_ERROR", message: validateCreateHost(payload) },
		});
	});

	// A field JSON brings as another type went to its column: as text, or as a
	// 500 from SQLite (#795).
	it.each([
		[{ ssh_user: 5 }, "ssh_user must be a string or null"],
		[{ custom_command: 1 }, "custom_command must be a string or null"],
		[{ label: 7 }, "Label is required"],
		[{ ssh_auth: "token" }, "ssh_auth must be 'agent', 'key', or 'password'"],
		[{ icon_type: "svg" }, "icon_type must be 'auto', 'emoji', or 'image'"],
		[{ trust_remote_hints: "always" }, "trust_remote_hints must be 'apply', 'ask', or 'ignore'"],
		[{ ssh_remote_daemon: "no" }, "ssh_remote_daemon must be boolean or null"],
	])(
		"refuses a field of another type or value, and creates nothing: %j",
		async (field, message) => {
			const before = (await server.inject({ method: "GET", url: "/api/hosts" })).json();
			const res = await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: { type: "local", label: "typed", ...field },
			});
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ error: { code: "VALIDATION_ERROR", message } });
			expect((await server.inject({ method: "GET", url: "/api/hosts" })).json()).toEqual(before);
		},
	);

	it("returns 409 when label already exists", async () => {
		await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "duplicate-label" },
		});
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "duplicate-label" },
		});
		expect(res.statusCode).toBe(409);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("CONFLICT");
	});

	it("creates SSH host with os/arch and returns them in snake_case", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: {
				type: "ssh",
				label: "os-arch-host",
				ssh_host: "10.0.0.9",
				os: "linux",
				arch: "arm64",
			},
		});
		expect(res.statusCode).toBe(201);
		const body = res.json<Record<string, unknown>>();
		expect(body.os).toBe("linux");
		expect(body.arch).toBe("arm64");
	});

	it("GET /api/hosts returns os/arch fields in snake_case", async () => {
		await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: {
				type: "ssh",
				label: "list-os-host",
				ssh_host: "10.0.0.10",
				os: "darwin",
				arch: "x64",
			},
		});
		const res = await server.inject({ method: "GET", url: "/api/hosts" });
		const hosts = res.json<Array<Record<string, unknown>>>();
		const h = hosts.find((x) => x.label === "list-os-host");
		expect(h?.os).toBe("darwin");
		expect(h?.arch).toBe("x64");
	});
});

// What validateIconImage accepts is unit-tested in hosts.spec.ts; these prove
// both routes consult it.
describe("host image icons (#208)", () => {
	const PNG =
		"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

	it("stores an image icon given as a data URI", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "icon-ok", icon_type: "image", icon_value: PNG },
		});
		expect(res.statusCode).toBe(201);
		expect(res.json<Record<string, unknown>>().icon_value).toBe(PNG);
	});

	it("refuses a remote URL, which a page can never load", async () => {
		// Mutation caught: the URL was stored and the icon stayed empty in every client.
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: {
				type: "local",
				label: "icon-url",
				icon_type: "image",
				icon_value: "https://example.com/icon.png",
			},
		});
		expect(res.statusCode).toBe(400);
		expect(res.json<{ error: { message: string } }>().error.message).toContain("data:image");
	});

	it("checks an updated value against the host's current icon type", async () => {
		const created = (
			await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: { type: "local", label: "icon-update", icon_type: "image", icon_value: PNG },
			})
		).json<Record<string, unknown>>();
		const refused = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { icon_value: "http://example.com/other.png" },
		});
		expect(refused.statusCode).toBe(400);
		const emoji = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { icon_type: "emoji", icon_value: "🚀" },
		});
		expect(emoji.statusCode).toBe(200);
	});
});

describe("GET /api/hosts/:id", () => {
	it("returns the host", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "get-test" },
		});
		const created = createRes.json<Record<string, unknown>>();

		const res = await server.inject({
			method: "GET",
			url: `/api/hosts/${created.id}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<Record<string, unknown>>();
		expect(body.id).toBe(created.id);
		expect(body.label).toBe("get-test");
	});

	it("returns 404 for unknown id", async () => {
		const res = await server.inject({ method: "GET", url: "/api/hosts/nonexistent" });
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});
});

describe("PUT /api/hosts/:id", () => {
	it.each([{ ssh_host: "new" }, { label: "renamed" }])(
		"returns the route's pin after update %j",
		async (payload) => {
			const created = (
				await server.inject({
					method: "POST",
					url: "/api/hosts",
					payload: { type: "ssh", label: "pinned", ssh_host: "old" },
				})
			).json<{ id: string }>();
			dbs.meta
				.prepare("UPDATE hosts SET ssh_fingerprint = ? WHERE id = ?")
				.run("SHA256:pinned", created.id);
			const result = await server.inject({
				method: "PUT",
				url: `/api/hosts/${created.id}`,
				payload,
			});
			expect(result.statusCode).toBe(200);
			expect(result.json().ssh_fingerprint).toBe("ssh_host" in payload ? null : "SHA256:pinned");
		},
	);

	it("updates host fields", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "update-me" },
		});
		const created = createRes.json<Record<string, unknown>>();

		const res = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { label: "updated-label", color: "#00ff00" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<Record<string, unknown>>();
		expect(body.label).toBe("updated-label");
		expect(body.color).toBe("#00ff00");
	});

	// validateHostColor is unit-tested in hosts.spec.ts; this proves the route
	// consults it, and stores the clears the host dialog sends (#659).
	it("stores a colour and an icon given as null, and refuses a colour that is not one", async () => {
		const created = (
			await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: {
					type: "local",
					label: "clear-me",
					color: "#00ff00",
					icon_type: "emoji",
					icon_value: "🚀",
				},
			})
		).json<Record<string, unknown>>();

		const refused = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { color: "notacolor" },
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json()).toEqual({
			error: { code: "VALIDATION_ERROR", message: "color must be in hex format #rrggbb" },
		});

		const cleared = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { color: null, icon_type: "auto", icon_value: null },
		});
		expect(cleared.statusCode).toBe(200);
		const reread = await server.inject({ method: "GET", url: `/api/hosts/${created.id}` });
		const stored = reread.json<Record<string, unknown>>();
		expect(stored).not.toHaveProperty("color");
		expect(stored).not.toHaveProperty("icon_value");
		expect(stored.icon_type).toBe("auto");
	});

	// Edit Host sends an emptied field as null (#792).
	it("clears an SSH user given as null", async () => {
		const created = (
			await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: { type: "ssh", label: "clear-user", ssh_host: "10.0.0.12", ssh_user: "pi" },
			})
		).json<Record<string, unknown>>();

		const cleared = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { ssh_user: null },
		});
		expect(cleared.statusCode).toBe(200);
		const row = dbs.meta.prepare("SELECT ssh_user FROM hosts WHERE id = ?").get(created.id);
		expect(row).toEqual({ ssh_user: null });
	});

	// A host's default is a launch profile (#802): default_shell is a field the
	// routes no longer know, ignored as any other, never stored nor answered.
	it("ignores a default_shell, on a new host and on an edit", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "ssh", label: "no-shell", ssh_host: "10.0.0.16", default_shell: "/bin/zsh" },
		});
		expect(res.statusCode).toBe(201);
		const created = res.json<Record<string, unknown>>();
		expect(created).not.toHaveProperty("default_shell");

		const edited = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { default_shell: "/usr/bin/fish" },
		});
		expect(edited.statusCode).toBe(200);
		expect(edited.json()).not.toHaveProperty("default_shell");
		const read = await server.inject({ method: "GET", url: `/api/hosts/${created.id}` });
		expect(read.json()).not.toHaveProperty("default_shell");
		expect(
			dbs.meta.prepare("SELECT default_shell FROM hosts WHERE id = ?").get(created.id),
		).toEqual({ default_shell: null });
	});

	// validateSshPort is unit-tested in hosts.spec.ts; this proves the route
	// consults it, and stores no port for a null one: 22, as a new host has (#792).
	it("clears a port given as null, and refuses one that is not a port", async () => {
		const created = (
			await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: { type: "ssh", label: "clear-port", ssh_host: "10.0.0.13", ssh_port: 2222 },
			})
		).json<Record<string, unknown>>();

		const refused = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { ssh_port: "" },
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json()).toEqual({
			error: {
				code: "VALIDATION_ERROR",
				message: "ssh_port must be an integer between 1 and 65535",
			},
		});

		const cleared = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { ssh_port: null },
		});
		expect(cleared.statusCode).toBe(200);
		const row = dbs.meta.prepare("SELECT ssh_port FROM hosts WHERE id = ?").get(created.id);
		expect(row).toEqual({ ssh_port: null });
	});

	// The validator is unit-tested in hosts.spec.ts; these prove the routes
	// store the value and consult the rule (#1034).
	it("stores, keeps and clears a host's connection timeout (#1034)", async () => {
		const created = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: {
				type: "ssh",
				label: "slow-link",
				ssh_host: "10.0.0.15",
				connect_timeout_seconds: 30,
			},
		});
		expect(created.statusCode).toBe(201);
		const id = created.json<{ id: string }>().id;
		const read = async (): Promise<unknown> =>
			(await server.inject({ method: "GET", url: `/api/hosts/${id}` })).json<
				Record<string, unknown>
			>().connect_timeout_seconds;
		expect(await read()).toBe(30);

		const put = (payload: Record<string, unknown>) =>
			server.inject({ method: "PUT", url: `/api/hosts/${id}`, payload });
		expect((await put({ connect_timeout_seconds: 60 })).statusCode).toBe(200);
		expect(await read()).toBe(60);
		expect((await put({ label: "slow-link-2" })).statusCode).toBe(200);
		expect(await read()).toBe(60);
		expect((await put({ connect_timeout_seconds: null })).statusCode).toBe(200);
		expect(await read()).toBeNull();
	});

	it("refuses a connection timeout outside 20-120 whole seconds (#1034)", async () => {
		const created = (
			await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: {
					type: "ssh",
					label: "slow-refused",
					ssh_host: "10.0.0.16",
					connect_timeout_seconds: 45,
				},
			})
		).json<{ id: string }>();
		const refused = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { connect_timeout_seconds: 19 },
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json()).toEqual({
			error: {
				code: "VALIDATION_ERROR",
				message: "connect_timeout_seconds must be an integer between 20 and 120",
			},
		});
		const row = dbs.meta
			.prepare("SELECT connect_timeout_seconds FROM hosts WHERE id = ?")
			.get(created.id);
		expect(row).toEqual({ connect_timeout_seconds: 45 });
	});

	// An edit is checked on the host as it will be once saved, the stored
	// values under the body's, with the rules a new host keeps (#795).
	describe("the sign-in, as the edit leaves it (#795)", () => {
		const KEY_REQUIRED = {
			error: {
				code: "VALIDATION_ERROR",
				message: "ssh_key_path is required when ssh_auth is 'key'",
			},
		};

		async function sshHost(auth: Record<string, unknown>): Promise<string> {
			const res = await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: { type: "ssh", label: "signs-in", ssh_host: "10.0.0.14", ...auth },
			});
			expect(res.statusCode).toBe(201);
			return res.json<{ id: string }>().id;
		}

		function signIn(id: string): unknown {
			return dbs.meta.prepare("SELECT ssh_auth, ssh_key_path FROM hosts WHERE id = ?").get(id);
		}

		it.each([
			{ ssh_auth: "key" },
			{ ssh_auth: "key", ssh_key_path: "" },
			{ ssh_auth: "key", ssh_key_path: null },
		])("refuses key auth with no key path, given or stored: %j", async (payload) => {
			const id = await sshHost({ ssh_auth: "agent" });
			const res = await server.inject({ method: "PUT", url: `/api/hosts/${id}`, payload });
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual(KEY_REQUIRED);
			expect(signIn(id)).toEqual({ ssh_auth: "agent", ssh_key_path: null });
		});

		it.each([
			{ ssh_key_path: null },
			{ ssh_key_path: "  " },
			{ ssh_auth: "key", ssh_key_path: "" },
		])("refuses clearing the key path of a host that stays on key auth: %j", async (payload) => {
			const id = await sshHost({ ssh_auth: "key", ssh_key_path: "/home/pi/.ssh/id_ed25519" });
			const res = await server.inject({ method: "PUT", url: `/api/hosts/${id}`, payload });
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual(KEY_REQUIRED);
			expect(signIn(id)).toEqual({
				ssh_auth: "key",
				ssh_key_path: "/home/pi/.ssh/id_ed25519",
			});
		});

		// What Edit Host sends once the key gives way to the agent (#793).
		it("switches a host from its key to the agent, the key path cleared", async () => {
			const id = await sshHost({ ssh_auth: "key", ssh_key_path: "/home/pi/.ssh/id_ed25519" });
			const res = await server.inject({
				method: "PUT",
				url: `/api/hosts/${id}`,
				payload: { ssh_auth: "agent", ssh_key_path: null },
			});
			expect(res.statusCode).toBe(200);
			expect(signIn(id)).toEqual({ ssh_auth: "agent", ssh_key_path: null });
		});

		it("takes key auth back with the key path it is given, or the one it keeps", async () => {
			const id = await sshHost({ ssh_auth: "agent" });
			const given = await server.inject({
				method: "PUT",
				url: `/api/hosts/${id}`,
				payload: { ssh_auth: "key", ssh_key_path: "/home/pi/.ssh/id_rsa" },
			});
			expect(given.statusCode).toBe(200);
			const kept = await server.inject({
				method: "PUT",
				url: `/api/hosts/${id}`,
				payload: { ssh_auth: "key" },
			});
			expect(kept.statusCode).toBe(200);
			expect(signIn(id)).toEqual({ ssh_auth: "key", ssh_key_path: "/home/pi/.ssh/id_rsa" });
		});

		it("refuses an SSH address cleared, or a local host made SSH with none", async () => {
			const id = await sshHost({ ssh_auth: "agent" });
			const cleared = await server.inject({
				method: "PUT",
				url: `/api/hosts/${id}`,
				payload: { ssh_host: null },
			});
			expect(cleared.statusCode).toBe(400);
			const local = (
				await server.inject({
					method: "POST",
					url: "/api/hosts",
					payload: { type: "local", label: "stays-local" },
				})
			).json<{ id: string }>();
			const made = await server.inject({
				method: "PUT",
				url: `/api/hosts/${local.id}`,
				payload: { type: "ssh" },
			});
			expect(made.statusCode).toBe(400);
			for (const res of [cleared, made]) {
				expect(res.json()).toEqual({
					error: {
						code: "VALIDATION_ERROR",
						message: "ssh_host is required for SSH hosts and must not contain null bytes",
					},
				});
			}
			const rows = dbs.meta
				.prepare("SELECT type, ssh_host FROM hosts WHERE id IN (?, ?) ORDER BY label")
				.all(id, local.id);
			expect(rows).toEqual([
				{ type: "ssh", ssh_host: "10.0.0.14" },
				{ type: "local", ssh_host: null },
			]);
		});

		// A host stored before these checks, here with key auth and no key: an
		// edit that leaves its sign-in alone, such as a move, still goes through.
		it("does not refuse an edit that leaves the sign-in alone", async () => {
			const id = await sshHost({ ssh_auth: "agent" });
			dbs.meta.prepare("UPDATE hosts SET ssh_auth = 'key' WHERE id = ?").run(id);
			const res = await server.inject({
				method: "PUT",
				url: `/api/hosts/${id}`,
				payload: { label: "moved", host_group_id: null },
			});
			expect(res.statusCode).toBe(200);
		});

		// A local host with no method, turned into an SSH one without `ssh_auth`,
		// gets `key` on the key path sent or stored, else `agent`; any other edit
		// changes the stored method only when it sends one (#917).
		it("an edit to SSH stores the method a host left without one signs in with", async () => {
			async function local(label: string, fields: Record<string, unknown> = {}): Promise<string> {
				const res = await server.inject({
					method: "POST",
					url: "/api/hosts",
					payload: { type: "local", label, ...fields },
				});
				expect(res.statusCode, res.body).toBe(201);
				return res.json<{ id: string }>().id;
			}
			async function put(id: string, payload: Record<string, unknown>): Promise<unknown> {
				const res = await server.inject({ method: "PUT", url: `/api/hosts/${id}`, payload });
				expect(res.statusCode, res.body).toBe(200);
				return signIn(id);
			}
			const toSsh = { type: "ssh", ssh_host: "10.0.0.31" };

			expect(await put(await local("to-ssh-none"), toSsh)).toEqual({
				ssh_auth: "agent",
				ssh_key_path: null,
			});
			expect(await put(await local("to-ssh-sent"), { ...toSsh, ssh_key_path: "~/.ssh/k" })).toEqual(
				{ ssh_auth: "key", ssh_key_path: "~/.ssh/k" },
			);
			expect(await put(await local("to-ssh-stored", { ssh_key_path: "~/.ssh/k" }), toSsh)).toEqual({
				ssh_auth: "key",
				ssh_key_path: "~/.ssh/k",
			});
			expect(
				await put(await local("to-ssh-cleared", { ssh_key_path: "~/.ssh/k" }), {
					...toSsh,
					ssh_key_path: null,
				}),
			).toEqual({ ssh_auth: "agent", ssh_key_path: null });
			expect(
				await put(await local("to-ssh-sent-method"), { ...toSsh, ssh_auth: "password" }),
			).toEqual({ ssh_auth: "password", ssh_key_path: null });
			expect(
				await put(await local("to-ssh-stored-method", { ssh_auth: "password" }), toSsh),
			).toEqual({ ssh_auth: "password", ssh_key_path: null });

			// A stored method changes only when one is sent.
			const password = await sshHost({ ssh_auth: "password" });
			expect(await put(password, { label: "renamed" })).toEqual({
				ssh_auth: "password",
				ssh_key_path: null,
			});
			expect(await put(password, { ssh_key_path: "~/.ssh/k" })).toEqual({
				ssh_auth: "password",
				ssh_key_path: "~/.ssh/k",
			});
			const agent = (
				await server.inject({
					method: "POST",
					url: "/api/hosts",
					payload: { type: "ssh", label: "stays-agent", ssh_host: "10.0.0.32", ssh_auth: "agent" },
				})
			).json<{ id: string }>().id;
			expect(await put(agent, { ssh_key_path: "~/.ssh/k" })).toEqual({
				ssh_auth: "agent",
				ssh_key_path: "~/.ssh/k",
			});

			// An SSH row an internal writer left without a method is not given one by
			// an edit that sends none: the readers refuse it instead.
			const bare = new MetaDAL(dbs.meta).createHost({
				type: "ssh",
				label: "bare",
				sshHost: "10.0.0.33",
			}).id;
			expect(await put(bare, { label: "bare-renamed" })).toEqual({
				ssh_auth: null,
				ssh_key_path: null,
			});
		});
	});

	// A field JSON brings as another type went to its column: as text, or as a
	// 500 from SQLite (#795).
	it.each([
		[{ ssh_user: 5 }, "ssh_user must be a string or null"],
		[{ ssh_user: {} }, "ssh_user must be a string or null"],
		[{ ssh_key_path: 22 }, "ssh_key_path must be a string or null"],
		[{ custom_command: 1 }, "custom_command must be a string or null"],
		[{ label: 7 }, "Label is required"],
		[{ type: "vm" }, "type must be 'local' or 'ssh'"],
		[{ ssh_auth: "token" }, "ssh_auth must be 'agent', 'key', or 'password'"],
		[{ ssh_auth: null }, "ssh_auth must be 'agent', 'key', or 'password'"],
		[{ icon_type: "svg" }, "icon_type must be 'auto', 'emoji', or 'image'"],
		[{ trust_remote_hints: "always" }, "trust_remote_hints must be 'apply', 'ask', or 'ignore'"],
		[{ ssh_host: "two words" }, "ssh_host must contain only valid hostname characters"],
	])("refuses a field of another type or value, and stores nothing: %j", async (field, message) => {
		const created = (
			await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: {
					type: "ssh",
					label: "typed",
					ssh_host: "10.0.0.15",
					ssh_auth: "agent",
					ssh_user: "pi",
				},
			})
		).json<{ id: string }>();
		const before = dbs.meta.prepare("SELECT * FROM hosts WHERE id = ?").get(created.id);

		const res = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: field,
		});
		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({ error: { code: "VALIDATION_ERROR", message } });
		expect(dbs.meta.prepare("SELECT * FROM hosts WHERE id = ?").get(created.id)).toEqual(before);
	});

	// The dialog's Appearance tab, for the host the hub creates itself (#656).
	it("stores the colour and icon given to the built-in local host, which stays local", async () => {
		const hosts = (await server.inject({ method: "GET", url: "/api/hosts" })).json<
			Array<Record<string, unknown>>
		>();
		const local = hosts.find((h) => h.type === "local");
		if (!local) throw new Error("no built-in local host");

		const res = await server.inject({
			method: "PUT",
			url: `/api/hosts/${local.id}`,
			payload: {
				label: local.label,
				type: "local",
				icon_type: "emoji",
				icon_value: "🚀",
				color: "#ff8800",
				host_group_id: null,
				trust_remote_hints: "apply",
				elevation_method: null,
				custom_command: null,
				os: local.os,
				arch: local.arch,
			},
		});
		expect(res.statusCode).toBe(200);

		const stored = (await server.inject({ method: "GET", url: `/api/hosts/${local.id}` })).json<
			Record<string, unknown>
		>();
		expect(stored).toMatchObject({
			type: "local",
			label: local.label,
			icon_type: "emoji",
			icon_value: "🚀",
			color: "#ff8800",
		});
		expect(stored).not.toHaveProperty("ssh_host");
	});

	it("returns 404 for unknown id", async () => {
		const res = await server.inject({
			method: "PUT",
			url: "/api/hosts/nonexistent",
			payload: { label: "x" },
		});
		expect(res.statusCode).toBe(404);
	});

	it("updates arch field and returns 200", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "ssh", label: "arch-update", ssh_host: "10.0.0.11" },
		});
		const created = createRes.json<Record<string, unknown>>();
		const res = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { arch: "arm64" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<Record<string, unknown>>();
		expect(body.arch).toBe("arm64");
	});

	it("returns 400 for invalid os on PUT", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "put-bad-os" },
		});
		const created = createRes.json<Record<string, unknown>>();
		const res = await server.inject({
			method: "PUT",
			url: `/api/hosts/${created.id}`,
			payload: { os: "bsd" },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});
});

describe("DELETE /api/hosts/:id", () => {
	it("deletes a host and returns 204", async () => {
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "delete-me" },
		});
		const created = createRes.json<Record<string, unknown>>();

		const res = await server.inject({
			method: "DELETE",
			url: `/api/hosts/${created.id}`,
		});
		expect(res.statusCode).toBe(204);

		const getRes = await server.inject({
			method: "GET",
			url: `/api/hosts/${created.id}`,
		});
		expect(getRes.statusCode).toBe(404);
	});

	it("returns 404 for unknown id", async () => {
		const res = await server.inject({ method: "DELETE", url: "/api/hosts/nonexistent" });
		expect(res.statusCode).toBe(404);
	});
});

describe("POST /api/hosts/:id/duplicate", () => {
	it("puts the copy in the original's group, right after it (#746)", async () => {
		const group = (
			await server.inject({ method: "POST", url: "/api/host-groups", payload: { name: "prod" } })
		).json<{ id: string }>();
		const ids: string[] = [];
		for (const label of ["a", "b", "c"]) {
			const res = await server.inject({
				method: "POST",
				url: "/api/hosts",
				payload: { type: "ssh", label, ssh_host: `${label}.example.test`, host_group_id: group.id },
			});
			ids.push(res.json<{ id: string }>().id);
		}

		const res = await server.inject({ method: "POST", url: `/api/hosts/${ids[1]}/duplicate` });

		expect(res.statusCode).toBe(201);
		expect(res.json()).toMatchObject({
			label: "b-copy",
			ssh_host: "b.example.test",
			host_group_id: group.id,
			sort_order: 2,
		});
		const hosts = (await server.inject({ method: "GET", url: "/api/hosts" })).json<
			Array<{ label: string; host_group_id?: string; sort_order: number }>
		>();
		expect(
			hosts
				.filter((host) => host.host_group_id === group.id)
				.map((host) => [host.label, host.sort_order]),
		).toEqual([
			["a", 0],
			["b", 1],
			["b-copy", 2],
			["c", 3],
		]);
	});

	it("refuses the local host and an unknown id", async () => {
		const hosts = (await server.inject({ method: "GET", url: "/api/hosts" })).json<
			Array<{ id: string; type: string }>
		>();
		const local = hosts.find((host) => host.type === "local");
		expect(local).toBeDefined();

		for (const id of [local?.id, "nonexistent"]) {
			const res = await server.inject({ method: "POST", url: `/api/hosts/${id}/duplicate` });
			expect(res.statusCode).toBe(400);
			expect(res.json<{ error: { code: string } }>().error.code).toBe("VALIDATION_ERROR");
		}
	});
});

// ─── Sessions ─────────────────────────────────────────────────────────────────

describe("POST /api/hosts/:id/agent/replace", () => {
	it("refuses a host it has never heard of", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts/01HZZZZZZZZZZZZZZZZZZZZZZZ/agent/replace",
		});
		expect(res.statusCode).toBe(404);
	});

	it("refuses a host with no agent to replace, and says why", async () => {
		const hostsRes = await server.inject({ method: "GET", url: "/api/hosts" });
		const hosts = hostsRes.json<Array<{ id: string }>>();
		const localHost = hosts[0];

		const res = await server.inject({
			method: "POST",
			url: `/api/hosts/${localHost?.id ?? "x"}/agent/replace`,
		});

		// Nothing was replaced, and the answer says so rather than pretending.
		expect(res.statusCode).toBe(409);
		const body = res.json<{ error: { code: string; message: string } }>();
		expect(body.error.code).toBe("AGENT_NOT_REPLACED");
		expect(body.error.message.length).toBeGreaterThan(0);
	});
});

describe("GET /api/sessions", () => {
	it("returns an array (initially only sessions from ensureLocalHost flow)", async () => {
		const res = await server.inject({ method: "GET", url: "/api/sessions" });
		expect(res.statusCode).toBe(200);
		expect(Array.isArray(res.json())).toBe(true);
	});

	it("filters by host_id", async () => {
		const hostsRes = await server.inject({ method: "GET", url: "/api/hosts" });
		const hosts = hostsRes.json<Array<{ id: string }>>();
		const localHost = hosts[0];

		const res = await server.inject({
			method: "GET",
			url: `/api/sessions?host_id=${localHost?.id ?? "x"}`,
		});
		expect(res.statusCode).toBe(200);
		const sessions = res.json<Array<{ host_id: string }>>();
		for (const s of sessions) {
			expect(s.host_id).toBe(localHost?.id);
		}
	});
});

describe("GET /api/sessions/:id", () => {
	it("returns 404 for unknown session id", async () => {
		const res = await server.inject({ method: "GET", url: "/api/sessions/nonexistent" });
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});

	it("returns session with embedded channels array", async () => {
		// Create a host so we can seed a session via metaDal directly
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "session-get-test" },
		});
		const host = createRes.json<{ id: string }>();

		// Inject a session via the list endpoint path — use MetaDAL directly
		// via the server's sessionManager (accessible via the test db)
		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		const sessionId = "01TESTSESSION0000000000001";
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });

		const res = await server.inject({ method: "GET", url: `/api/sessions/${sessionId}` });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ id: string; status: string; channels: unknown[] }>();
		expect(body.id).toBe(sessionId);
		expect(body.status).toBe("active");
		expect(Array.isArray(body.channels)).toBe(true);
	});
});

describe("DELETE /api/sessions/:id", () => {
	it("returns 404 for unknown session id", async () => {
		const res = await server.inject({ method: "DELETE", url: "/api/sessions/nonexistent" });
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});

	it("closes an existing session and returns 204", async () => {
		// Create a host and seed a session
		const createRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "session-delete-test" },
		});
		const host = createRes.json<{ id: string }>();

		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		const sessionId = "01TESTSESSION0000000000002";
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });

		const res = await server.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` });
		expect(res.statusCode).toBe(204);

		// Session should now be closed in DB
		const session = dal.getSession(sessionId);
		expect(session?.status).toBe("closed");
	});
});

// ─── Channels ─────────────────────────────────────────────────────────────────

describe("GET /api/channels", () => {
	it("returns an array", async () => {
		const res = await server.inject({ method: "GET", url: "/api/channels" });
		expect(res.statusCode).toBe(200);
		expect(Array.isArray(res.json())).toBe(true);
	});

	it("filters by host_id without error", async () => {
		const res = await server.inject({
			method: "GET",
			url: "/api/channels?host_id=nonexistent",
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual([]);
	});
});

describe("GET /api/channels/:id", () => {
	it("returns 404 for unknown id", async () => {
		const res = await server.inject({ method: "GET", url: "/api/channels/nonexistent" });
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});
});

describe("PATCH /api/channels/:id", () => {
	let patchCounter = 0;

	async function createTestChannel(label: string): Promise<{ channelId: string }> {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		const host = hostRes.json<{ id: string }>();

		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		patchCounter++;
		const n = String(patchCounter).padStart(3, "0");
		const sessionId = `01TSTPATCHSES0000000000${n}`;
		const channelId = `01TSTPATCHCHN0000000000${n}`;
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });
		dal.createChannel({ id: channelId, sessionId, status: "live", cols: 80, rows: 24 });

		return { channelId };
	}

	it("renames a channel", async () => {
		const { channelId } = await createTestChannel("patch-rename");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "My Shell" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ title: string }>();
		expect(body.title).toBe("My Shell");
	});

	it("trims whitespace from title before saving", async () => {
		const { channelId } = await createTestChannel("patch-trim");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "  Trimmed  " },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ title: string }>();
		expect(body.title).toBe("Trimmed");
	});

	it("resets title to null", async () => {
		const { channelId } = await createTestChannel("patch-null");

		// First give it a title
		await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "Temporary" },
		});

		// Now reset to null
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: null },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ title: unknown }>();
		expect(body.title).toBeUndefined();
	});

	it("rejects empty string", async () => {
		const { channelId } = await createTestChannel("patch-empty");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "" },
		});
		expect(res.statusCode).toBe(400);
		// Fastify schema validation: minLength: 1 rejects empty string
		const body = res.json<{ statusCode: number; message: string }>();
		expect(body.statusCode).toBe(400);
	});

	it("rejects whitespace-only string", async () => {
		const { channelId } = await createTestChannel("patch-ws");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "   " },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("rejects title longer than 128 characters", async () => {
		const { channelId } = await createTestChannel("patch-toolong");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "x".repeat(129) },
		});
		expect(res.statusCode).toBe(400);
		// Fastify schema validation: maxLength: 128 rejects > 128 chars
		const body = res.json<{ statusCode: number; message: string }>();
		expect(body.statusCode).toBe(400);
	});

	it("rejects empty body (missing title field)", async () => {
		const { channelId } = await createTestChannel("patch-nobody");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: {},
		});
		expect(res.statusCode).toBe(400);
	});

	it("coerces non-string title (number) to string via Fastify schema coercion", async () => {
		// Fastify's default ajv config coerces numbers to strings before validation.
		// This documents the behavior: { title: 123 } becomes { title: "123" } and succeeds.
		const { channelId } = await createTestChannel("patch-numtitle");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: 123 },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ title: string }>();
		expect(body.title).toBe("123");
	});

	it("strips additional properties via Fastify removeAdditional (additionalProperties: false)", async () => {
		// Fastify's default ajv config with removeAdditional strips unknown fields
		// rather than rejecting them. This documents that behavior.
		const { channelId } = await createTestChannel("patch-extra");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: "valid", extra: "field" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ title: string }>();
		expect(body.title).toBe("valid");
	});

	it("coerces boolean title to string via Fastify/ajv coerceTypes", async () => {
		// Fastify's default ajv config (coerceTypes: true) coerces true → "true".
		// Same behavior as number coercion above.
		const { channelId } = await createTestChannel("patch-bool");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: true },
		});
		expect(res.statusCode).toBe(200); // Fastify/ajv coerces true to "true"
		const body = res.json<{ title: string }>();
		expect(body.title).toBe("true");
	});

	it("accepts null title (resets to default)", async () => {
		const { channelId } = await createTestChannel("patch-nullok");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { title: null },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ title: unknown }>();
		// title null → stored as null → serialized without the key (or as null/undefined)
		expect(body.title === null || body.title === undefined).toBe(true);
	});

	it("returns 404 for non-existent channel", async () => {
		const res = await server.inject({
			method: "PATCH",
			url: "/api/channels/01ARZ3NDEKTSV4RRFFQ69G5FAV",
			payload: { title: "Ghost" },
		});
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});

	it("returns 400 for invalid channel ID", async () => {
		const res = await server.inject({
			method: "PATCH",
			url: "/api/channels/not-a-ulid",
			payload: { title: "Ghost" },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});
});

describe("DELETE /api/channels/:id", () => {
	let delCounter = 0;

	async function createTestChannel(label: string): Promise<{ channelId: string }> {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		const host = hostRes.json<{ id: string }>();

		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		delCounter++;
		const n = String(delCounter).padStart(3, "0");
		const sessionId = `01TSTRMVSESS00000000000${n}`;
		const channelId = `01TSTRMVCHAN00000000000${n}`;
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });
		dal.createChannel({ id: channelId, sessionId, status: "live", cols: 80, rows: 24 });

		return { channelId };
	}

	it("returns 404 for unknown channel", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/channels/01ARZ3NDEKTSV4RRFFQ69G5FAV",
		});
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});

	it("returns 400 for invalid channel ID", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/channels/not-a-ulid",
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("marks a live channel as dead", async () => {
		const { channelId } = await createTestChannel("del-live");

		const res = await server.inject({
			method: "DELETE",
			url: `/api/channels/${channelId}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ ok: boolean }>();
		expect(body.ok).toBe(true);

		// Verify the channel is now dead in DB
		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		const channel = dal.getChannel(channelId);
		expect(channel?.status).toBe("dead");
		// Killed on purpose, though no terminal of this run held it: a pane that
		// finds it ended does not bring it back (#592).
		expect(channel?.endReason).toBe("killed");
	});

	// The list is what a pane reads when it finds its terminal ended at a reload
	// or the next launch, whichever host it is on (#592).
	it("is listed afterwards with why it ended, and a terminal that exited without", async () => {
		const { channelId } = await createTestChannel("del-listed");
		const { channelId: exitedId } = await createTestChannel("del-exited");
		const { MetaDAL } = await import("../storage/meta.js");
		new MetaDAL(dbs.meta).updateChannelStatus(exitedId, "dead", 0);

		await server.inject({ method: "DELETE", url: `/api/channels/${channelId}` });

		const rows = (await server.inject({ method: "GET", url: "/api/channels" })).json<
			Array<Record<string, unknown>>
		>();
		expect(rows.find((row) => row.id === channelId)).toMatchObject({
			status: "dead",
			end_reason: "killed",
		});
		const exited = rows.find((row) => row.id === exitedId);
		expect(exited).toMatchObject({ status: "dead", exit_code: 0 });
		expect(exited).not.toHaveProperty("end_reason");
	});

	it("returns 200 for already-dead channel (idempotent)", async () => {
		const { channelId } = await createTestChannel("del-dead");

		// First delete
		await server.inject({ method: "DELETE", url: `/api/channels/${channelId}` });
		// Second delete — channel is now dead
		const res = await server.inject({
			method: "DELETE",
			url: `/api/channels/${channelId}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ ok: boolean }>();
		expect(body.ok).toBe(true);
	});
});

// A purge answers once the channel's row is gone, and its output follows in the
// spool GC's bounded batches: one statement over a channel's whole history froze
// the hub the way #726 did, on a spool grown before #785 (#786).
describe("purging a dead channel's output (#786)", () => {
	let purgeCounter = 0;

	async function createChannels(
		label: string,
		statuses: Array<"live" | "dead">,
	): Promise<{ hostId: string; channelIds: string[] }> {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		const hostId = hostRes.json<{ id: string }>().id;
		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		purgeCounter++;
		const n = String(purgeCounter).padStart(3, "0");
		const sessionId = `01TSTPRGSESS00000000000${n}`;
		dal.createSession({ id: sessionId, hostId, status: "active" });
		const channelIds = statuses.map((status, i) => {
			const id = `01TSTPRGCHAN0000000000${i}${n}`;
			dal.createChannel({ id, sessionId, status: "live", cols: 80, rows: 24 });
			if (status === "dead") dal.updateChannelStatus(id, "dead", 0);
			return id;
		});
		return { hostId, channelIds };
	}

	it("answers as before, and deletes a big channel's output without holding the event loop", async () => {
		const { channelIds } = await createChannels("purge-big", ["dead"]);
		const id = channelIds[0] as string;
		const rows = 100_000;
		seedChunks(
			dbs.spool,
			id,
			Array.from(
				{ length: rows },
				(_, i): ChunkSeed => ({
					kind: i % 2 ? "output" : "snapshot",
					bytes: 256,
				}),
			),
		);

		const watch = watchEventLoop(dbs.spool);
		const res = await server.inject({ method: "DELETE", url: `/api/channels/${id}` });
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ ok: true, purged: true });
		// The row is gone with the answer: the channel is listed nowhere any more.
		expect((await server.inject({ method: "GET", url: `/api/channels/${id}` })).statusCode).toBe(
			404,
		);
		await vi.waitFor(() => expect(countChunks(dbs.spool, id)).toBe(0), {
			timeout: 60_000,
			interval: 10,
		});
		const loop = watch.stop();

		// One statement deleted all 100,000 rows in a single stretch of about
		// 300 ms before the fix; a stretch now deletes what fits in 25 ms.
		expect(loop.mostRows).toBeLessThan(rows / 4);
		// The GC's slice budget is 25 ms, which a stretch can pass by one step;
		// the rest is room for a slow machine. Processor time, so not for a busy one.
		expect(loop.longestMs).toBeLessThan(150);
	});

	it("purges a host's dead channels, and leaves its live one's output alone", async () => {
		const { hostId, channelIds } = await createChannels("purge-bulk", ["dead", "dead", "live"]);
		const [deadA, deadB, live] = channelIds as [string, string, string];
		for (const id of channelIds) {
			seedChunks(
				dbs.spool,
				id,
				Array.from({ length: 600 }, (): ChunkSeed => ({ kind: "output", bytes: 64 })),
			);
		}

		const res = await server.inject({
			method: "DELETE",
			url: "/api/channels/dead",
			payload: { host_id: hostId },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ purged_ids: string[] }>();
		expect({ ...body, purged_ids: [...body.purged_ids].sort() }).toEqual({
			ok: true,
			purged: 2,
			purged_ids: [deadA, deadB].sort(),
		});

		await vi.waitFor(
			() => {
				expect(countChunks(dbs.spool, deadA)).toBe(0);
				expect(countChunks(dbs.spool, deadB)).toBe(0);
			},
			{ timeout: 10_000, interval: 10 },
		);
		expect(countChunks(dbs.spool, live)).toBe(600);
		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		expect(dal.getChannel(deadA)).toBeUndefined();
		expect(dal.getChannel(live)?.status).toBe("live");
	});
});

// ─── Groups ───────────────────────────────────────────────────────────────────

describe("GET /api/groups", () => {
	it("returns 400 without host_id query", async () => {
		const res = await server.inject({ method: "GET", url: "/api/groups" });
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 400 with invalid ULID host_id", async () => {
		const res = await server.inject({
			method: "GET",
			url: "/api/groups?host_id=not-a-ulid",
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns empty array for host with no groups", async () => {
		const res = await server.inject({
			method: "GET",
			url: "/api/groups?host_id=01ARZ3NDEKTSV4RRFFQ69G5FAV",
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual([]);
	});

	it("returns groups after creating one", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "grp-list-host" },
		});
		const host = hostRes.json<{ id: string }>();

		await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "My Group" },
		});

		const res = await server.inject({
			method: "GET",
			url: `/api/groups?host_id=${host.id}`,
		});
		expect(res.statusCode).toBe(200);
		const groups = res.json<Array<{ name: string; host_id: string }>>();
		expect(groups.length).toBe(1);
		expect(groups[0]?.name).toBe("My Group");
		expect(groups[0]?.host_id).toBe(host.id);
	});
});

describe("POST /api/groups", () => {
	it("returns 400 with missing name", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
		});
		expect(res.statusCode).toBe(400);
	});

	it("returns 400 with whitespace-only name", async () => {
		const res = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", name: "   " },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 201 with valid body and correct snake_case response", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "grp-create-host" },
		});
		const host = hostRes.json<{ id: string }>();

		const res = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Dev Servers" },
		});
		expect(res.statusCode).toBe(201);
		const body = res.json<Record<string, unknown>>();
		expect(body.id).toBeTruthy();
		expect(body.host_id).toBe(host.id);
		expect(body.name).toBe("Dev Servers");
		expect(body.sort_order).toBe(0);
		expect(body.created_at).toBeTruthy();
	});

	it("auto-increments sort_order", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "grp-sort-host" },
		});
		const host = hostRes.json<{ id: string }>();

		const res1 = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "First" },
		});
		const res2 = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Second" },
		});

		expect(res1.json<Record<string, unknown>>().sort_order).toBe(0);
		expect(res2.json<Record<string, unknown>>().sort_order).toBe(1);
	});
});

describe("PATCH /api/groups/:id", () => {
	it("returns 404 for non-existent group", async () => {
		const res = await server.inject({
			method: "PATCH",
			url: "/api/groups/01ARZ3NDEKTSV4RRFFQ69G5FAV",
			payload: { name: "Renamed" },
		});
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});

	it("returns 400 with whitespace-only name", async () => {
		const res = await server.inject({
			method: "PATCH",
			url: "/api/groups/01ARZ3NDEKTSV4RRFFQ69G5FAV",
			payload: { name: "   " },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 400 for invalid ULID group ID", async () => {
		const res = await server.inject({
			method: "PATCH",
			url: "/api/groups/not-a-ulid",
			payload: { name: "Renamed" },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 200 with valid rename", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "grp-rename-host" },
		});
		const host = hostRes.json<{ id: string }>();

		const createRes = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Original" },
		});
		const group = createRes.json<{ id: string }>();

		const res = await server.inject({
			method: "PATCH",
			url: `/api/groups/${group.id}`,
			payload: { name: "Renamed" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ ok: boolean }>();
		expect(body.ok).toBe(true);
	});
});

describe("DELETE /api/groups/:id", () => {
	it("returns 404 for non-existent group", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/groups/01ARZ3NDEKTSV4RRFFQ69G5FAV",
		});
		expect(res.statusCode).toBe(404);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("NOT_FOUND");
	});

	it("returns 400 for invalid ULID group ID", async () => {
		const res = await server.inject({
			method: "DELETE",
			url: "/api/groups/not-a-ulid",
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 200 for successful delete", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "grp-del-host" },
		});
		const host = hostRes.json<{ id: string }>();

		const createRes = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "ToDelete" },
		});
		const group = createRes.json<{ id: string }>();

		const res = await server.inject({
			method: "DELETE",
			url: `/api/groups/${group.id}`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ ok: boolean }>();
		expect(body.ok).toBe(true);
	});

	it("clears group_id on channels after delete", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "grp-del-chan-host" },
		});
		const host = hostRes.json<{ id: string }>();

		// Create group
		const groupRes = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Ephemeral" },
		});
		const group = groupRes.json<{ id: string }>();

		// Create a channel and assign it to the group
		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		const sessionId = "01TESTGRPDELSESS000000001";
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });
		const channelId = "01TESTGRPDELCHAN000000001";
		dal.createChannel({ id: channelId, sessionId, status: "live", cols: 80, rows: 24 });
		dal.updateChannelGroupId(channelId, group.id);

		// Verify group_id is set
		const before = dal.getChannel(channelId);
		expect(before?.groupId).toBe(group.id);

		// Delete the group
		await server.inject({ method: "DELETE", url: `/api/groups/${group.id}` });

		// Verify group_id is now cleared
		const after = dal.getChannel(channelId);
		expect(after?.groupId).toBeUndefined();
	});
});

describe("PUT /api/groups/order", () => {
	it("returns 400 with invalid host_id ULID", async () => {
		const res = await server.inject({
			method: "PUT",
			url: "/api/groups/order",
			payload: { host_id: "not-a-ulid", group_ids: [] },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 400 when a group_id is not a valid ULID", async () => {
		const res = await server.inject({
			method: "PUT",
			url: "/api/groups/order",
			payload: { host_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", group_ids: ["not-a-ulid"] },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 400 when a group does not belong to the given host", async () => {
		// Create two hosts, create a group under host A, try to reorder it under host B
		const hostARes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "reorder-host-a" },
		});
		const hostA = hostARes.json<{ id: string }>();

		const hostBRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "reorder-host-b" },
		});
		const hostB = hostBRes.json<{ id: string }>();

		const grpRes = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: hostA.id, name: "Group A" },
		});
		const grp = grpRes.json<{ id: string }>();

		const res = await server.inject({
			method: "PUT",
			url: "/api/groups/order",
			payload: { host_id: hostB.id, group_ids: [grp.id] },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});

	it("returns 200 and persists new sort_order for reordered groups", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "reorder-sort-host" },
		});
		const host = hostRes.json<{ id: string }>();

		const g1Res = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Alpha" },
		});
		const g2Res = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Beta" },
		});
		const g3Res = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: host.id, name: "Gamma" },
		});
		const g1 = g1Res.json<{ id: string }>();
		const g2 = g2Res.json<{ id: string }>();
		const g3 = g3Res.json<{ id: string }>();

		// Reorder: Gamma, Alpha, Beta
		const reorderRes = await server.inject({
			method: "PUT",
			url: "/api/groups/order",
			payload: { host_id: host.id, group_ids: [g3.id, g1.id, g2.id] },
		});
		expect(reorderRes.statusCode).toBe(200);
		expect(reorderRes.json<{ ok: boolean }>().ok).toBe(true);

		// Verify order via GET /api/groups
		const listRes = await server.inject({
			method: "GET",
			url: `/api/groups?host_id=${host.id}`,
		});
		expect(listRes.statusCode).toBe(200);
		const groups = listRes.json<Array<{ id: string; name: string }>>();
		expect(groups.map((g) => g.name)).toEqual(["Gamma", "Alpha", "Beta"]);
	});

	it("returns 200 for empty group_ids array (no-op)", async () => {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label: "reorder-noop-host" },
		});
		const host = hostRes.json<{ id: string }>();

		const res = await server.inject({
			method: "PUT",
			url: "/api/groups/order",
			payload: { host_id: host.id, group_ids: [] },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json<{ ok: boolean }>().ok).toBe(true);
	});
});

describe("PATCH /api/channels/:id — group_id", () => {
	let grpCounter = 0;

	async function createTestChannelForGroup(label: string): Promise<{ channelId: string }> {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		const host = hostRes.json<{ id: string }>();

		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		grpCounter++;
		const n = String(grpCounter).padStart(3, "0");
		const sessionId = `01TSTGRPSESS00000000000${n}`;
		const channelId = `01TSTGRPCHAN00000000000${n}`;
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });
		dal.createChannel({ id: channelId, sessionId, status: "live", cols: 80, rows: 24 });

		return { channelId };
	}

	it("returns 200 when setting group_id on a channel", async () => {
		const { channelId } = await createTestChannelForGroup("grp-set");

		// Create a group to assign
		const hostRes = await server.inject({ method: "GET", url: "/api/hosts" });
		const hosts = hostRes.json<Array<{ id: string }>>();
		expect(hosts[0]).toBeDefined();
		const groupRes = await server.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: hosts[0]?.id, name: "AssignGroup" },
		});
		const group = groupRes.json<{ id: string }>();

		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { group_id: group.id },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<{ group_id: string }>();
		expect(body.group_id).toBe(group.id);
	});

	it("returns 200 when clearing group_id to null", async () => {
		const { channelId } = await createTestChannelForGroup("grp-clear");

		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { group_id: null },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json<Record<string, unknown>>();
		// group_id should be absent or null (cleared)
		expect(body.group_id === null || body.group_id === undefined).toBe(true);
	});

	it("returns 400 for invalid ULID group_id", async () => {
		const { channelId } = await createTestChannelForGroup("grp-bad-id");

		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}`,
			payload: { group_id: "not-a-ulid" },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});
});

// ─── Auth enforcement ─────────────────────────────────────────────────────────

describe("Auth enforcement", () => {
	const TEST_TOKEN = "a".repeat(64); // 32 bytes hex
	let authServer: FastifyInstance;
	let authDbs: DatabaseManager;

	beforeEach(async () => {
		authDbs = openTestDatabases();
		authServer = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: authDbs,
			skipShellDiscovery: true,
			authToken: TEST_TOKEN,
		});
	});

	afterEach(async () => {
		await authServer.close();
		authDbs.close();
	});

	it("rejects protected route without Authorization header", async () => {
		const res = await authServer.inject({ method: "GET", url: "/api/hosts" });
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("protects saved SSH port routes with the bearer check", async () => {
		const hosts = new MetaDAL(authDbs.meta);
		const remote = hosts.createHost({ type: "ssh", label: "Remote", sshHost: "example.com" });
		const url = `/api/hosts/${remote.id}/ssh-ports`;
		const anonymous = await authServer.inject({ method: "GET", url });
		expect(anonymous.statusCode).toBe(401);
		const authorized = await authServer.inject({
			method: "GET",
			url,
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		expect(authorized.statusCode, authorized.body).toBe(200);
		expect(authorized.json()).toEqual([]);
	});

	it("rejects GET /api/config/ui without auth", async () => {
		const res = await authServer.inject({ method: "GET", url: "/api/config/ui" });
		expect(res.statusCode).toBe(401);
	});

	it("rejects protected route with wrong token", async () => {
		const res = await authServer.inject({
			method: "GET",
			url: "/api/hosts",
			headers: { authorization: "Bearer wrong-token" },
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_INVALID");
	});

	it("accepts protected route with valid token", async () => {
		const res = await authServer.inject({
			method: "GET",
			url: "/api/hosts",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		expect(res.statusCode).toBe(200);
	});

	it("bypasses auth for /api/health", async () => {
		const res = await authServer.inject({ method: "GET", url: "/api/health" });
		expect(res.statusCode).toBe(200);
		const body = res.json<{ status: string }>();
		expect(body.status).toBe("ok");
	});

	it("bypasses auth for /api/pair/verify", async () => {
		// POST with empty body → should get a validation/bad-request error, NOT 401
		const res = await authServer.inject({
			method: "POST",
			url: "/api/pair/verify",
			payload: {},
		});
		expect(res.statusCode).not.toBe(401);
	});

	it("rejects GET /api/fonts without auth", async () => {
		const res = await authServer.inject({ method: "GET", url: "/api/fonts" });
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects GET /api/wallpapers without auth", async () => {
		const res = await authServer.inject({ method: "GET", url: "/api/wallpapers" });
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects GET /api/assets/token without auth", async () => {
		const res = await authServer.inject({ method: "GET", url: "/api/assets/token" });
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects GET /api/groups without auth", async () => {
		const res = await authServer.inject({
			method: "GET",
			url: "/api/groups?host_id=01ARZ3NDEKTSV4RRFFQ69G5FAV",
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects POST /api/groups without auth", async () => {
		const res = await authServer.inject({
			method: "POST",
			url: "/api/groups",
			payload: { host_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", name: "NoAuth" },
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects PATCH /api/groups/:id without auth", async () => {
		const res = await authServer.inject({
			method: "PATCH",
			url: "/api/groups/01ARZ3NDEKTSV4RRFFQ69G5FAV",
			payload: { name: "NoAuth" },
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects DELETE /api/groups/:id without auth", async () => {
		const res = await authServer.inject({
			method: "DELETE",
			url: "/api/groups/01ARZ3NDEKTSV4RRFFQ69G5FAV",
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects PATCH /api/channels/:id without auth", async () => {
		const res = await authServer.inject({
			method: "PATCH",
			url: "/api/channels/some-id",
			payload: { title: "No Auth" },
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});

	it("rejects DELETE /api/channels/:id without auth", async () => {
		const res = await authServer.inject({
			method: "DELETE",
			url: "/api/channels/01ARZ3NDEKTSV4RRFFQ69G5FAV",
		});
		expect(res.statusCode).toBe(401);
		const body = res.json<{ error: string }>();
		expect(body.error).toBe("AUTH_REQUIRED");
	});
});

// ─── Profile PATCH — merge behaviour ─────────────────────────────────────────

describe("PATCH /api/hosts/:id/profile — merge", () => {
	async function createHost(label: string): Promise<string> {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		return res.json<{ id: string }>().id;
	}

	it("merges new keys with existing profile instead of replacing", async () => {
		const hostId = await createHost("prof-host-merge");

		// Set initial profile
		await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { fontSize: 20 } },
		});

		// Patch a different key
		const res = await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { theme: "solarized" } },
		});
		expect(res.statusCode).toBe(200);

		const getRes = await server.inject({ method: "GET", url: `/api/hosts/${hostId}/profile` });
		const { profile } = getRes.json<{ profile: Record<string, unknown> }>();
		expect(profile.fontSize).toBe(20);
		expect(profile.theme).toBe("solarized");
	});

	it("removes a key when its value is null (reset to inherited)", async () => {
		const hostId = await createHost("prof-host-null");

		// Set both keys
		await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { theme: "solarized", fontSize: 20 } },
		});

		// Reset theme to null
		const res = await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { theme: null } },
		});
		expect(res.statusCode).toBe(200);

		const getRes = await server.inject({ method: "GET", url: `/api/hosts/${hostId}/profile` });
		const { profile } = getRes.json<{ profile: Record<string, unknown> }>();
		expect(profile.fontSize).toBe(20);
		expect("theme" in profile).toBe(false);
	});
});

describe("PATCH /api/channels/:id/profile — merge", () => {
	let profChanCounter = 0;

	async function createTestChannel(label: string): Promise<string> {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		const host = hostRes.json<{ id: string }>();

		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		profChanCounter++;
		const n = String(profChanCounter).padStart(3, "0");
		const sessionId = `01TSTPROFSES0000000000${n}`;
		const channelId = `01TSTPROFCHN0000000000${n}`;
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });
		dal.createChannel({ id: channelId, sessionId, status: "live", cols: 80, rows: 24 });
		return channelId;
	}

	it("merges new keys with existing profile instead of replacing", async () => {
		const channelId = await createTestChannel("prof-chan-merge");

		// Set initial profile
		await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}/profile`,
			payload: { profile: { fontSize: 16 } },
		});

		// Patch a different key
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}/profile`,
			payload: { profile: { cursorStyle: "bar" } },
		});
		expect(res.statusCode).toBe(200);

		const getRes = await server.inject({
			method: "GET",
			url: `/api/channels/${channelId}/profile`,
		});
		const { profile } = getRes.json<{ profile: Record<string, unknown> }>();
		expect(profile.fontSize).toBe(16);
		expect(profile.cursorStyle).toBe("bar");
	});

	it("removes a key when its value is null (reset to inherited)", async () => {
		const channelId = await createTestChannel("prof-chan-null");

		// Set both keys
		await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}/profile`,
			payload: { profile: { cursorStyle: "bar", fontSize: 16 } },
		});

		// Reset cursorStyle to null
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}/profile`,
			payload: { profile: { cursorStyle: null } },
		});
		expect(res.statusCode).toBe(200);

		const getRes = await server.inject({
			method: "GET",
			url: `/api/channels/${channelId}/profile`,
		});
		const { profile } = getRes.json<{ profile: Record<string, unknown> }>();
		expect(profile.fontSize).toBe(16);
		expect("cursorStyle" in profile).toBe(false);
	});
});

// ─── PATCH /api/hosts/:id/profile — TERMINAL_PROFILE_KEYS validation ──────────

describe("PATCH /api/hosts/:id/profile — key validation", () => {
	async function createHost(label: string): Promise<string> {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		return res.json<{ id: string }>().id;
	}

	it("accepts known terminal profile keys", async () => {
		const hostId = await createHost("prof-key-valid");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { fontSize: 14, fontFamily: "Fira Code", cursorStyle: "bar" } },
		});
		expect(res.statusCode).toBe(200);
	});

	it("accepts and persists background mode and window effect keys", async () => {
		const hostId = await createHost("prof-key-bg-valid");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { backgroundMode: "transparent", windowEffect: "mica" } },
		});
		expect(res.statusCode).toBe(200);

		const getRes = await server.inject({
			method: "GET",
			url: `/api/hosts/${hostId}/profile`,
		});
		expect(getRes.statusCode).toBe(200);
		const { profile } = getRes.json<{ profile: Record<string, unknown> }>();
		expect(profile.backgroundMode).toBe("transparent");
		expect(profile.windowEffect).toBe("mica");
	});

	it("rejects unknown profile keys with 400", async () => {
		const hostId = await createHost("prof-key-invalid");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { unknownKey: "value" } },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string; message: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
		expect(body.error.message).toContain("unknownKey");
	});

	it("rejects a mix of known and unknown keys", async () => {
		const hostId = await createHost("prof-key-mixed");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/hosts/${hostId}/profile`,
			payload: { profile: { fontSize: 12, injected: "evil" } },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
	});
});

// ─── PATCH /api/channels/:id/profile — TERMINAL_PROFILE_KEYS validation ───────

describe("PATCH /api/channels/:id/profile — key validation", () => {
	let profChanCounter = 0;

	async function createTestChannelForProfKey(label: string): Promise<string> {
		const hostRes = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "local", label },
		});
		const host = hostRes.json<{ id: string }>();
		const { MetaDAL } = await import("../storage/meta.js");
		const dal = new MetaDAL(dbs.meta);
		profChanCounter++;
		const n = String(profChanCounter).padStart(3, "0");
		const sessionId = `01TSTPKVSESS00000000000${n}`;
		const channelId = `01TSTPKVCHAN00000000000${n}`;
		dal.createSession({ id: sessionId, hostId: host.id, status: "active" });
		dal.createChannel({ id: channelId, sessionId, status: "live", cols: 80, rows: 24 });
		return channelId;
	}

	it("accepts known terminal profile keys for channel", async () => {
		const channelId = await createTestChannelForProfKey("chan-prof-key-valid");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}/profile`,
			payload: { profile: { scrollback: 5000, theme: "dracula" } },
		});
		expect(res.statusCode).toBe(200);
	});

	it("rejects unknown profile keys for channel with 400", async () => {
		const channelId = await createTestChannelForProfKey("chan-prof-key-invalid");
		const res = await server.inject({
			method: "PATCH",
			url: `/api/channels/${channelId}/profile`,
			payload: { profile: { bogusKey: 42 } },
		});
		expect(res.statusCode).toBe(400);
		const body = res.json<{ error: { code: string; message: string } }>();
		expect(body.error.code).toBe("VALIDATION_ERROR");
		expect(body.error.message).toContain("bogusKey");
	});
});

// ─── POST /api/hosts/import — the auth an entry is imported with ────────────

describe("POST /api/hosts/import — label validation and conflicts", () => {
	function configEntry(name: string) {
		return {
			entries: [
				{
					name,
					hostname: "example.test",
					port: 22,
					user: null,
					identityFile: null,
					proxyJump: null,
					isGitHost: false,
				},
			],
			hasInclude: false,
		};
	}

	it("refuses a whitespace-only label before creating a host", async () => {
		const before = await server.inject({ method: "GET", url: "/api/hosts" });
		const response = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: { entries: [{ name: "app", label: "   " }] },
		});
		expect(response.statusCode).toBe(400);
		expect(response.json()).toEqual({
			error: { code: "VALIDATION_ERROR", message: "Label is required" },
		});
		const after = await server.inject({ method: "GET", url: "/api/hosts" });
		expect(after.json()).toEqual(before.json());
	});

	it("reports trimmed duplicate labels before creating either host", async () => {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValueOnce({
			entries: [
				{
					name: "first",
					hostname: "first.example.test",
					port: 22,
					user: null,
					identityFile: null,
					proxyJump: null,
					isGitHost: false,
				},
				{
					name: "second",
					hostname: "second.example.test",
					port: 22,
					user: null,
					identityFile: null,
					proxyJump: null,
					isGitHost: false,
				},
			],
			hasInclude: false,
		});
		const before = await server.inject({ method: "GET", url: "/api/hosts" });
		const response = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: {
				entries: [
					{ name: "first", label: "shared" },
					{ name: "second", label: " shared " },
				],
			},
		});
		expect(response.statusCode).toBe(409);
		expect(response.json()).toEqual({
			error: {
				code: "CONFLICT",
				message: "Labels already in use: shared",
				conflicting_labels: ["shared"],
			},
		});
		const after = await server.inject({ method: "GET", url: "/api/hosts" });
		expect(after.json()).toEqual(before.json());
	});

	it("stores a 64-character label after trimming its surrounding whitespace", async () => {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValueOnce(configEntry("long-label"));
		const response = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: { entries: [{ name: "long-label", label: ` ${"a".repeat(64)} ` }] },
		});
		expect(response.statusCode).toBe(201);
		const [host] = response.json<Array<{ label: string }>>();
		expect(host?.label).toBe("a".repeat(64));
	});
});

describe("POST /api/hosts/import — the auth an entry is imported with", () => {
	it("sets sshAuth to 'key' when identityFile is present in SSH config entry", async () => {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValueOnce({
			entries: [
				{
					name: "myserver",
					hostname: "10.0.0.1",
					port: 22,
					user: "deploy",
					identityFile: "/home/user/.ssh/id_ed25519",
					proxyJump: null,
					isGitHost: false,
				},
			],
			hasInclude: false,
		});

		const res = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: {
				entries: [{ name: "myserver", label: "my-server" }],
			},
		});

		expect(res.statusCode).toBe(201);
		const hosts = res.json<Array<{ ssh_auth: string; ssh_key_path: string }>>();
		expect(hosts[0]?.ssh_auth).toBe("key");
		expect(hosts[0]?.ssh_key_path).toBe("/home/user/.ssh/id_ed25519");
	});

	// A bastion is usually a host of its own, imported in the same breath.
	// Linking to it is what lets it carry its own key and its own sign-in.
	it("links an imported ProxyJump to the host it names", async () => {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValue({
			entries: [
				{
					name: "bastion",
					hostname: "bastion.example.com",
					port: 22,
					user: "jump",
					identityFile: null,
					proxyJump: null,
					isGitHost: false,
				},
				{
					name: "behind",
					hostname: "10.0.0.9",
					port: 22,
					user: "deploy",
					identityFile: null,
					proxyJump: "bastion",
					isGitHost: false,
				},
			],
			hasInclude: false,
		});

		const res = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: {
				entries: [
					{ name: "bastion", label: "bastion-host" },
					{ name: "behind", label: "behind-host" },
				],
			},
		});

		expect(res.statusCode).toBe(201);
		const hosts =
			res.json<
				Array<{ id: string; label: string; ssh_proxy_host_id?: string; ssh_proxy_spec?: string }>
			>();
		const bastion = hosts.find((host) => host.label === "bastion-host");
		const behind = hosts.find((host) => host.label === "behind-host");
		expect(behind?.ssh_proxy_host_id).toBe(bastion?.id);
		expect(behind?.ssh_proxy_spec).toBeUndefined();
	});

	// No agent running at import time does not change how the entry signs in:
	// connecting then says no agent answers, as for any agent host (#917).
	it("imports an entry with no identityFile as agent auth even when no agent is running", async () => {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		const { sshAgentAddress } = await import("../session/ssh-agent-address.js");
		vi.mocked(sshAgentAddress).mockReturnValue(null);
		vi.mocked(readSshConfig).mockReturnValueOnce({
			entries: [
				{
					name: "nokey",
					hostname: "10.0.0.2",
					port: 22,
					user: "admin",
					identityFile: null,
					proxyJump: null,
					isGitHost: false,
				},
			],
			hasInclude: false,
		});

		const res = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: {
				entries: [{ name: "nokey", label: "no-key-host" }],
			},
		});

		expect(res.statusCode).toBe(201);
		const hosts = res.json<Array<{ ssh_auth: string | null; ssh_key_path?: string }>>();
		expect(hosts[0]?.ssh_auth).toBe("agent");
		expect(hosts[0]?.ssh_key_path).toBeUndefined();
	});
});

// A ProxyJump is linked to the saved bastion it names only when the link
// reaches what `ssh` would: through the bastion's alias, and with any user or
// port it writes being the bastion's. Otherwise it is kept as written (#1040).
describe("POST /api/hosts/import — linking a ProxyJump to a saved bastion (#1040)", () => {
	type Entry = {
		name: string;
		hostname: string | null;
		port: number;
		user: string | null;
		identityFile: null;
		proxyJump: string | null;
		isGitHost: false;
	};
	function entry(name: string, values: Partial<Entry> = {}): Entry {
		return {
			name,
			hostname: null,
			port: 22,
			user: null,
			identityFile: null,
			proxyJump: null,
			isGitHost: false,
			...values,
		};
	}
	type Imported = {
		id: string;
		label: string;
		ssh_proxy_host_id?: string;
		ssh_proxy_spec?: string;
		ssh_proxy_user?: string;
		ssh_proxy_port?: number;
	};

	async function importEntries(entries: Entry[], names = entries.map((e) => e.name)) {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValue({ entries, hasInclude: false });
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: { entries: names.map((name) => ({ name, label: `${name}-host` })) },
		});
		expect(res.statusCode, res.body).toBe(201);
		return res.json<Imported[]>();
	}

	async function saveHost(body: Record<string, unknown>): Promise<string> {
		const res = await server.inject({
			method: "POST",
			url: "/api/hosts",
			payload: { type: "ssh", ssh_auth: "agent", ...body },
		});
		expect(res.statusCode, res.body).toBe(201);
		return res.json<{ id: string }>().id;
	}

	/** The bastion `gw`, imported with the target: gateway.example as base on 2222. */
	async function importWithGw(proxyJump: string, gw: Partial<Entry> = {}) {
		const hosts = await importEntries([
			entry("gw", { hostname: "gateway.example", user: "base", port: 2222, ...gw }),
			entry("target", { hostname: "target.example", proxyJump }),
		]);
		const bastion = hosts.find((host) => host.label === "gw-host");
		const target = hosts.find((host) => host.label === "target-host");
		if (!bastion || !target) throw new Error("the import did not answer both hosts");
		return { gw: bastion, target };
	}

	// `relay@gw:2200` is `ssh -l relay -p 2200 gw`: the saved host's address and
	// sign-in apply, the jump's user and port win (#1047).
	it.each([
		{ variant: "user", proxyJump: "relay@gw", gw: {}, user: "relay", port: undefined },
		{ variant: "port", proxyJump: "gw:2200", gw: {}, user: undefined, port: 2200 },
		{
			variant: "user-and-port",
			proxyJump: "relay@gw:2200",
			gw: {},
			user: "relay",
			port: 2200,
		},
		{
			variant: "no-bastion-user",
			proxyJump: "relay@gw",
			gw: { user: null },
			user: "relay",
			port: undefined,
		},
	])(
		"links an imported ProxyJump to the saved bastion with the user and port it writes ($variant)",
		async ({ proxyJump, gw, user, port }) => {
			const { gw: bastion, target } = await importWithGw(proxyJump, gw);
			expect(target?.ssh_proxy_host_id).toBe(bastion?.id);
			expect(target?.ssh_proxy_spec).toBeUndefined();
			expect(target?.ssh_proxy_user).toBe(user);
			expect(target?.ssh_proxy_port).toBe(port);
		},
	);

	it("links an imported ProxyJump naming a user other than the one in the bastion's address (sshhost-user)", async () => {
		const gwId = await saveHost({
			label: "gw-saved",
			ssh_host: "base@gateway.example",
			ssh_config_host: "gw",
			ssh_port: 2222,
		});
		const [target] = await importEntries([
			entry("target", { hostname: "target.example", proxyJump: "relay@gw" }),
		]);
		expect(target?.ssh_proxy_host_id).toBe(gwId);
		expect(target?.ssh_proxy_user).toBe("relay");
	});

	// `ssh` matches `Host` names case-sensitively: `GW` is not the block of `Host gw`.
	it("keeps an imported ProxyJump whose alias differs only in case as written", async () => {
		await saveHost({ label: "gw-saved", ssh_host: "gateway.example", ssh_config_host: "gw" });
		const [target] = await importEntries([
			entry("target", { hostname: "target.example", proxyJump: "GW" }),
		]);
		expect(target?.ssh_proxy_spec).toBe("GW");
		expect(target?.ssh_proxy_host_id).toBeUndefined();
	});

	it("keeps no user or port on a link that agrees with its bastion", async () => {
		const { target } = await importWithGw("base@gw:2222");
		expect(target?.ssh_proxy_user).toBeUndefined();
		expect(target?.ssh_proxy_port).toBeUndefined();
	});

	it.each([
		{ variant: "same", proxyJump: "base@gw:2222" },
		{ variant: "port-default", proxyJump: "gw" },
	])(
		"links an imported ProxyJump that agrees with the bastion's user and port ($variant)",
		async ({ proxyJump }) => {
			const { gw, target } = await importWithGw(proxyJump);
			expect(target?.ssh_proxy_host_id).toBe(gw?.id);
			expect(target?.ssh_proxy_spec).toBeUndefined();
		},
	);

	it.each([
		{ variant: "sshhost-user", sshHost: "base@gateway.example", sshUser: undefined },
		{ variant: "sshuser-first", sshHost: "old@gateway.example", sshUser: "base" },
	])(
		"links an imported ProxyJump that agrees with the bastion's user and port ($variant)",
		async ({ sshHost, sshUser }) => {
			const gwId = await saveHost({
				label: "gw-saved",
				ssh_host: sshHost,
				ssh_config_host: "gw",
				ssh_port: 2222,
				...(sshUser !== undefined && { ssh_user: sshUser }),
			});
			const [target] = await importEntries([
				entry("target", { hostname: "target.example", proxyJump: "base@gw" }),
			]);
			expect(target?.ssh_proxy_host_id).toBe(gwId);
			expect(target?.ssh_proxy_spec).toBeUndefined();
		},
	);

	it.each([
		{ variant: "both-compatible", users: ["base", "base"], proxyJump: "gw" },
		{ variant: "one-compatible", users: ["base", "relay"], proxyJump: "base@gw" },
	])(
		"keeps an imported ProxyJump that names two saved hosts as written ($variant)",
		async ({ users, proxyJump }) => {
			for (const [index, user] of users.entries()) {
				await saveHost({
					label: `gw-${index}`,
					ssh_host: `gateway-${index}.example`,
					ssh_config_host: "gw",
					ssh_user: user,
				});
			}
			const [target] = await importEntries([
				entry("target", { hostname: "target.example", proxyJump }),
			]);
			expect(target?.ssh_proxy_spec).toBe(proxyJump);
			expect(target?.ssh_proxy_host_id).toBeUndefined();
		},
	);

	it("keeps an imported ProxyJump naming the bastion's address as written", async () => {
		await saveHost({ label: "gw-saved", ssh_host: "gateway.example", ssh_config_host: "gw" });
		const [target] = await importEntries([
			entry("target", { hostname: "target.example", proxyJump: "gateway.example" }),
		]);
		expect(target?.ssh_proxy_spec).toBe("gateway.example");
		expect(target?.ssh_proxy_host_id).toBeUndefined();
	});

	it("links an imported ProxyJump only to another host carrying its alias (no-name)", async () => {
		await saveHost({
			label: "other-saved",
			ssh_host: "gateway.example",
			ssh_config_host: "other",
			ssh_user: "base",
			ssh_port: 2222,
		});
		const [target] = await importEntries([
			entry("target", { hostname: "target.example", proxyJump: "gw" }),
		]);
		expect(target?.ssh_proxy_spec).toBe("gw");
		expect(target?.ssh_proxy_host_id).toBeUndefined();
	});

	it("links an imported ProxyJump only to another host carrying its alias (self)", async () => {
		const gwId = await saveHost({
			label: "gw-saved",
			ssh_host: "gateway.example",
			ssh_config_host: "gw",
		});
		const [target] = await importEntries([
			entry("gw", { hostname: "target.example", proxyJump: "gw" }),
		]);
		expect(target?.ssh_proxy_host_id).toBe(gwId);
		expect(target?.ssh_proxy_spec).toBeUndefined();
	});

	it("keeps an imported ProxyJump chain as written", async () => {
		await saveHost({ label: "gw-saved", ssh_host: "gateway.example", ssh_config_host: "gw" });
		const [target] = await importEntries([
			entry("target", { hostname: "target.example", proxyJump: "gw,other" }),
		]);
		expect(target?.ssh_proxy_spec).toBe("gw,other");
		expect(target?.ssh_proxy_host_id).toBeUndefined();
	});

	it("reads no hosts to link an import with no ProxyJump", async () => {
		const listHosts = vi.spyOn(MetaDAL.prototype, "listHosts");
		try {
			await importEntries([entry("a", { hostname: "a.example" })]);
			expect(listHosts).not.toHaveBeenCalled();
		} finally {
			listHosts.mockRestore();
		}
	});

	it("reads the hosts once to link an import's ProxyJumps", async () => {
		await saveHost({ label: "gw-saved", ssh_host: "gateway.example", ssh_config_host: "gw" });
		const listHosts = vi.spyOn(MetaDAL.prototype, "listHosts");
		try {
			const hosts = await importEntries([
				entry("a", { hostname: "a.example", proxyJump: "gw" }),
				entry("b", { hostname: "b.example", proxyJump: "gw" }),
				entry("c", { hostname: "c.example", proxyJump: "gw" }),
			]);
			expect(hosts.map((host) => host.ssh_proxy_host_id).every(Boolean)).toBe(true);
			expect(listHosts).toHaveBeenCalledTimes(1);
		} finally {
			listHosts.mockRestore();
		}
	});
});

describe("POST /api/hosts/import — remote daemon choice", () => {
	function configEntry() {
		return {
			entries: [
				{
					name: "daemon-host",
					hostname: "10.0.0.9",
					port: 22,
					user: "deploy",
					identityFile: null,
					proxyJump: null,
					isGitHost: false,
				},
			],
			hasInclude: false,
		};
	}

	async function importedDaemonChoice(label: string, sshRemoteDaemon: boolean | null | undefined) {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValueOnce(configEntry());
		const entry = {
			name: "daemon-host",
			label,
			...(sshRemoteDaemon !== undefined && { sshRemoteDaemon }),
		};
		const created = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: { entries: [entry] },
		});
		expect(created.statusCode).toBe(201);
		const [host] = created.json<Array<{ id: string }>>();
		expect(host).toBeDefined();
		if (host === undefined) throw new Error("Import returned no host");
		return server.inject({ method: "GET", url: `/api/hosts/${host.id}` });
	}

	it("stores true and reads it back", async () => {
		const response = await importedDaemonChoice("daemon-true", true);
		expect(response.json<{ ssh_remote_daemon?: boolean }>().ssh_remote_daemon).toBe(true);
	});

	it("stores false and reads it back", async () => {
		const response = await importedDaemonChoice("daemon-false", false);
		expect(response.json<{ ssh_remote_daemon?: boolean }>().ssh_remote_daemon).toBe(false);
	});

	it("keeps an explicit null as the inherited setting", async () => {
		const response = await importedDaemonChoice("daemon-null", null);
		expect(
			response.json<{ ssh_remote_daemon?: boolean | null }>().ssh_remote_daemon ?? null,
		).toBeNull();
	});

	it("keeps an absent choice as the inherited setting for older clients", async () => {
		const response = await importedDaemonChoice("daemon-absent", undefined);
		expect(
			response.json<{ ssh_remote_daemon?: boolean | null }>().ssh_remote_daemon ?? null,
		).toBeNull();
	});

	it("refuses an invalid value before it creates any host", async () => {
		const { readSshConfig } = await import("../ssh/ssh-config-parser.js");
		vi.mocked(readSshConfig).mockReturnValueOnce(configEntry());
		const before = await server.inject({ method: "GET", url: "/api/hosts" });
		const response = await server.inject({
			method: "POST",
			url: "/api/hosts/import",
			payload: {
				entries: [{ name: "daemon-host", label: "daemon-invalid", sshRemoteDaemon: "yes" }],
			},
		});
		expect(response.statusCode).toBe(400);
		expect(response.json<{ error: { code: string; message: string } }>().error).toEqual({
			code: "VALIDATION_ERROR",
			message: "sshRemoteDaemon must be a boolean or null when provided",
		});
		const after = await server.inject({ method: "GET", url: "/api/hosts" });
		expect(after.json()).toEqual(before.json());
	});
});

// ─── A host's terminals across its sessions (#911) ───────────────────────────

describe("a host's terminals across its sessions (#911)", () => {
	let dal: MetaDAL;

	beforeEach(() => {
		dal = new MetaDAL(dbs.meta);
	});

	function host(label: string): string {
		return dal.createHost({ type: "ssh", label, sshHost: `pi@${label}.local` }).id;
	}

	function session(id: string, hostId: string, status: SessionStatus, createdAt?: string): void {
		dal.createSession({ id, hostId, status });
		if (createdAt !== undefined) {
			dbs.meta.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(createdAt, id);
		}
	}

	function channel(id: string, sessionId: string, status: ChannelStatus, createdAt?: string): void {
		dal.createChannel({ id, sessionId, status, shell: "bash" });
		if (createdAt !== undefined) {
			dbs.meta.prepare("UPDATE channels SET created_at = ? WHERE id = ?").run(createdAt, id);
		}
	}

	const S1 = "01K911SESSION0000000000S01";
	const S2 = "01K911SESSION0000000000S02";
	const S3 = "01K911SESSION0000000000S03";
	const C0 = "01K911CHANNEL00000000000C0";
	const C1 = "01K911CHANNEL00000000000C1";
	const C2 = "01K911CHANNEL00000000000C2";
	const C3 = "01K911CHANNEL00000000000C3";

	/**
	 * Host H: S1 closed, created first, holding C1; S2 active holding C0, older
	 * than C1 and restarted onto S2, and C2. Host K: S3 holding C3.
	 */
	function twoHosts(statuses: { c0: ChannelStatus; c1: ChannelStatus; c2: ChannelStatus }) {
		const h = host("h");
		const k = host("k");
		session(S1, h, "closed", "2026-11-13T10:00:01.000Z");
		channel(C1, S1, statuses.c1, "2026-11-13T10:00:02.000Z");
		session(S2, h, "active", "2026-11-13T10:00:03.000Z");
		channel(C0, S2, statuses.c0, "2026-11-13T10:00:00.000Z");
		channel(C2, S2, statuses.c2, "2026-11-13T10:00:04.000Z");
		session(S3, k, "active", "2026-11-13T10:00:05.000Z");
		channel(C3, S3, "dead", "2026-11-13T10:00:06.000Z");
		return { h, k };
	}

	// Mutations: order by the channels' creation alone ([C0, C1, C2]); join
	// without the host filter (C3 listed).
	it("GET /api/channels?host_id lists the host's terminals in session order, then their own (#911)", async () => {
		const { h } = twoHosts({ c0: "live", c1: "dead", c2: "live" });

		const res = await server.inject({ method: "GET", url: `/api/channels?host_id=${h}` });

		expect(res.statusCode).toBe(200);
		expect(
			res.json<Array<{ id: string; host_id: string }>>().map((c) => [c.id, c.host_id]),
		).toEqual([
			[C1, h],
			[C0, h],
			[C2, h],
		]);
	});

	// Mutations: join without the host filter (C3 deleted, purged 3); list the
	// current session only (C1 kept, purged 1); delete a closed session when its
	// last channel goes (S1 missing from the listing).
	it("DELETE /api/channels/dead with a host_id deletes that host's dead terminals across its sessions (#911)", async () => {
		const { h } = twoHosts({ c0: "dead", c1: "dead", c2: "live" });

		const res = await server.inject({
			method: "DELETE",
			url: "/api/channels/dead",
			payload: { host_id: h },
		});

		expect(res.statusCode).toBe(200);
		// Exactly the channels the hub deleted (#1108).
		const body = res.json<{ purged_ids: string[] }>();
		expect({ ...body, purged_ids: [...body.purged_ids].sort() }).toEqual({
			ok: true,
			purged: 2,
			purged_ids: [C0, C1],
		});
		expect([C0, C1, C2, C3].map((id) => dal.getChannel(id)?.status ?? "gone")).toEqual([
			"gone",
			"gone",
			"live",
			"dead",
		]);
		const kept = await server.inject({ method: "GET", url: `/api/sessions?host_id=${h}&all=true` });
		expect(kept.json<Array<{ id: string; status: string }>>().map((s) => [s.id, s.status])).toEqual(
			[
				[S1, "closed"],
				[S2, "active"],
			],
		);
	});

	// Wrong implementation: the all-hosts branch answers no ids, or another host's (#1108).
	it("DELETE /api/channels/dead without a host_id names every host's dead terminals (#1108)", async () => {
		twoHosts({ c0: "dead", c1: "dead", c2: "live" });

		const res = await server.inject({ method: "DELETE", url: "/api/channels/dead" });

		expect(res.statusCode).toBe(200);
		const body = res.json<{ purged_ids: string[] }>();
		expect({ ...body, purged_ids: [...body.purged_ids].sort() }).toEqual({
			ok: true,
			purged: 3,
			purged_ids: [C0, C1, C3],
		});
		expect(dal.getChannel(C2)?.status).toBe("live");
	});

	const statusesNow = () => [C0, C1, C2, C3].map((id) => dal.getChannel(id)?.status ?? "gone");

	// A window clears the ended terminals it names (#1394). Wrong implementations: the
	// names unread (C1 deleted too); each named one deleted as DELETE /:id does (C2, running
	// again, ended).
	it("DELETE /api/channels/dead/named deletes those named that are dead, and ends none (#1394)", async () => {
		twoHosts({ c0: "dead", c1: "dead", c2: "live" });

		const res = await server.inject({
			method: "DELETE",
			url: "/api/channels/dead/named",
			payload: { channels: [{ id: C0 }, { id: C2 }, { id: "01K911CHANNEL0000000000GONE" }] },
		});

		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ ok: true, purged: 1, purged_ids: [C0] });
		expect(statusesNow()).toEqual(["gone", "dead", "live", "dead"]);
	});

	// A window that missed a restart and the end after it names the end before (#1394). Wrong
	// implementation: the end unread (C0's new history deleted).
	it("DELETE /api/channels/dead/named keeps a channel that ended again since the end named (#1394)", async () => {
		twoHosts({ c0: "live", c1: "live", c2: "live" });
		dal.updateChannelStatus(C0, "dead");
		dal.updateChannelStatus(C1, "dead");
		const [end0, end1] = [C0, C1].map((id) => dal.getChannel(id)?.endId);
		expect(end0).toEqual(expect.any(String));
		dal.updateChannelStatus(C0, "live");
		dal.updateChannelStatus(C0, "dead");

		const res = await server.inject({
			method: "DELETE",
			url: "/api/channels/dead/named",
			payload: {
				channels: [
					{ id: C0, end_id: end0 },
					{ id: C1, end_id: end1 },
				],
			},
		});

		expect(res.json()).toEqual({ ok: true, purged: 1, purged_ids: [C1] });
		expect(statusesNow()).toEqual(["dead", "gone", "live", "dead"]);
	});

	// Wrong implementation: a list that names nothing, or that cannot be read, taken for none
	// given (every dead terminal deleted).
	it.each([
		["an empty list", { channels: [] }, 200],
		["no list", {}, 400],
		["a list that is not one", { channels: C0 }, 400],
		["a null", { channels: [null] }, 400],
		["ids without their object", { channels: [C0] }, 400],
		["an end that is not a text", { channels: [{ id: C0, end_id: 7 }] }, 400],
	])(
		"DELETE /api/channels/dead/named with %s deletes nothing (#1394)",
		async (_, payload, status) => {
			twoHosts({ c0: "dead", c1: "dead", c2: "live" });

			const res = await server.inject({
				method: "DELETE",
				url: "/api/channels/dead/named",
				payload,
			});

			expect(res.statusCode).toBe(status);
			expect(statusesNow()).toEqual(["dead", "dead", "live", "dead"]);
		},
	);

	// Wrong implementation: either branch reads every channel and keeps the
	// dead ones itself (41 rows read, not 1) (#1119).
	it.each([
		["with a host_id", true],
		["without one", false],
	])(
		"DELETE /api/channels/dead %s reads only the dead terminals' rows (#1119)",
		async (_, scoped) => {
			const h = host("h");
			session(S1, h, "active");
			channel(C1, S1, "dead");
			for (let n = 10; n < 50; n++) channel(`01K1119CHANNEL000000000L${n}`, S1, "live");
			const all = vi.spyOn(Statement.prototype, "all");
			try {
				const res = await server.inject({
					method: "DELETE",
					url: "/api/channels/dead",
					...(scoped && { payload: { host_id: h } }),
				});
				expect(res.json()).toEqual({ ok: true, purged: 1, purged_ids: [C1] });
				const read = all.mock.results.reduce((sum, r) => sum + (r.value as unknown[]).length, 0);
				expect(read).toBe(1);
			} finally {
				all.mockRestore();
			}
		},
	);

	// Mutations: either route left on one channel query per session (H2's count
	// 22 higher); a channel statement prepared once and run per session (22
	// higher); the sessions that hold a channel, then one query each (2 higher).
	it("a host's terminals are listed and purged at a cost its past sessions do not change (#911)", async () => {
		const h1 = host("h1");
		session("01K911SESSION000000000H1S1", h1, "active");
		for (const n of [1, 2, 3])
			channel(`01K911CHANNEL0000000000H1C${n}`, "01K911SESSION000000000H1S1", "live");
		const h2 = host("h2");
		for (const [n, status] of [
			[1, "disconnected"],
			[2, "disconnected"],
			[3, "active"],
		] as const) {
			session(`01K911SESSION000000000H2S${n}`, h2, status);
			channel(`01K911CHANNEL0000000000H2C${n}`, `01K911SESSION000000000H2S${n}`, "live");
		}
		for (let n = 10; n < 30; n++) session(`01K911SESSION00000000H2X${n}`, h2, "closed");

		/** Statements executed while `request` runs, through the wrapper every hub query uses. */
		async function executions(request: () => Promise<unknown>): Promise<number> {
			const spies = [
				vi.spyOn(Statement.prototype, "run"),
				vi.spyOn(Statement.prototype, "get"),
				vi.spyOn(Statement.prototype, "all"),
			];
			try {
				await request();
				return spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		}
		const list = (h: string) => () =>
			server.inject({ method: "GET", url: `/api/channels?host_id=${h}` });
		const purge = (h: string) => async () => {
			const res = await server.inject({
				method: "DELETE",
				url: "/api/channels/dead",
				payload: { host_id: h },
			});
			expect(res.json()).toEqual({ ok: true, purged: 0, purged_ids: [] });
		};

		expect(await executions(list(h2))).toBe(await executions(list(h1)));
		expect(await executions(purge(h2))).toBe(await executions(purge(h1)));
	});
});
