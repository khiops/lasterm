import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { decodeMessage, encodeMessage, type ProtocolMessage } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createToken, revokeToken } from "../auth.js";
import { type Answer, answering, FakeFilesAgent, sent } from "../files/agent-files.fixture.js";
import { denyListing } from "../files/denied-folder.fixture.js";
import { HostFilesService } from "../files/host-files-service.js";
import { normaliseHostPath } from "../files/host-paths.js";
import { createServer } from "../server.fixture.js";
import type { AgentConnection } from "../session/agent-connection.js";
import { SessionManager } from "../session/session-manager.js";
import { type DatabaseManager, openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { getTestTls } from "../test-tls.fixture.js";
import { MAX_PATH_LENGTH, readFilesQuery, readFolderBody } from "./files.js";

describe("readFilesQuery", () => {
	it("reads an optional path, an empty one being none, and hidden as a flag", () => {
		expect(readFilesQuery({})).toEqual({ hidden: false });
		expect(readFilesQuery({ path: "" })).toEqual({ hidden: false });
		expect(readFilesQuery({ path: "/x", hidden: "1" })).toEqual({ path: "/x", hidden: true });
		expect(readFilesQuery({ hidden: "true" })).toEqual({ hidden: true });
		expect(readFilesQuery({ hidden: "0" })).toEqual({ hidden: false });
		expect(readFilesQuery({ hidden: "false" })).toEqual({ hidden: false });
	});

	it("refuses a parameter given twice, a path too long, and any other hidden", () => {
		expect(readFilesQuery({ path: ["/a", "/b"] })).toEqual({
			error: "path must be given once, as text.",
		});
		expect(readFilesQuery({ path: `/${"a".repeat(MAX_PATH_LENGTH)}` })).toEqual({
			error: `path must be at most ${MAX_PATH_LENGTH} characters.`,
		});
		expect(readFilesQuery({ hidden: "yes" })).toEqual({
			error: "hidden must be 1, true, 0 or false.",
		});
	});
});

describe("readFolderBody", () => {
	it("takes { path }, and nothing without one", () => {
		expect(readFolderBody({ path: "/x/New folder" })).toEqual({ path: "/x/New folder" });
		expect(readFolderBody({})).toEqual({ error: "path is required." });
		expect(readFolderBody({ path: "" })).toEqual({ error: "path is required." });
		expect(readFolderBody({ path: 3 })).toEqual({ error: "path must be given once, as text." });
		expect(readFolderBody(null)).toEqual({ error: "The body must be a JSON object." });
		expect(readFolderBody(["/x"])).toEqual({ error: "The body must be a JSON object." });
	});
});

const PRIMARY_TOKEN = "3c".repeat(32);
const bearer = (token = PRIMARY_TOKEN) => ({ authorization: `Bearer ${token}` });

type InjectedSocket = Awaited<ReturnType<FastifyInstance["injectWS"]>>;

describe("the files of a terminal's host, over REST (#832)", () => {
	let dbs: DatabaseManager;
	let server: FastifyInstance;
	let root: string;
	let channelId: string;
	let sshChannelId: string;
	const sockets: InjectedSocket[] = [];

	beforeEach(async () => {
		dbs = openTestDatabases();
		root = makeTempDir("lasterm-files-route-");
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: dbs,
			skipShellDiscovery: true,
			authToken: PRIMARY_TOKEN,
			authConfig: { tokenTtlDays: 90 },
		});
		await server.ready();
		const dal = new MetaDAL(dbs.meta);
		const [local] = dal.listLocalHosts();
		if (!local) throw new Error("the hub made no local host");
		channelId = "01K832CHAN0000000000000001";
		dal.createSession({ id: "01K832SESS0000000000000001", hostId: local.id, status: "active" });
		dal.createChannel({ id: channelId, sessionId: "01K832SESS0000000000000001", status: "live" });
		const pi = dal.createHost({ type: "ssh", label: "pi", sshHost: "pi@pi.test" });
		sshChannelId = "01K832CHAN0000000000000002";
		dal.createSession({ id: "01K832SESS0000000000000002", hostId: pi.id, status: "closed" });
		dal.createChannel({
			id: sshChannelId,
			sessionId: "01K832SESS0000000000000002",
			status: "dead",
		});
	});

	afterEach(async () => {
		for (const socket of sockets.splice(0)) socket.terminate();
		await server.close();
		dbs.close();
		await removeTempDir(root);
	});

	/** A window: a socket authenticated with `token`, its id as AUTH_OK gave it. */
	async function window(
		token = PRIMARY_TOKEN,
	): Promise<{ id: string; socket: InjectedSocket; seen: ProtocolMessage[] }> {
		const socket = await server.injectWS("/ws", {
			socket: { remoteAddress: "127.0.0.1" },
		} as never);
		sockets.push(socket);
		const seen: ProtocolMessage[] = [];
		socket.on("message", (data: unknown) => {
			seen.push(decodeMessage(new Uint8Array(data as Buffer)));
		});
		socket.send(encodeMessage({ type: "AUTH", token }));
		await vi.waitFor(() => expect(seen.some((message) => message.type === "AUTH_OK")).toBe(true));
		const ok = seen.find((message) => message.type === "AUTH_OK") as { clientId: string };
		return { id: ok.clientId, socket, seen };
	}

	/**
	 * `writer` takes the terminal's free write lock, as a click on its pane does.
	 * Not attached, it hears no WRITE_LOCK; the PONG after its claim says the
	 * hub has handled it, since a socket's frames are handled in order.
	 */
	async function takeLock(writer: Awaited<ReturnType<typeof window>>): Promise<void> {
		writer.socket.send(encodeMessage({ type: "WRITE_CLAIM", channelId } as ProtocolMessage));
		writer.socket.send(encodeMessage({ type: "PING" }));
		await vi.waitFor(() =>
			expect(writer.seen.some((message) => message.type === "PONG")).toBe(true),
		);
	}

	const list = (path: string, extra = "") =>
		server.inject({
			method: "GET",
			url: `/api/channels/${channelId}/files?path=${encodeURIComponent(path)}${extra}`,
			headers: bearer(),
		});

	const newFolder = (path: string, clientId?: string, token = PRIMARY_TOKEN) =>
		server.inject({
			method: "POST",
			url: `/api/channels/${channelId}/folders`,
			headers: { ...bearer(token), ...(clientId ? { "x-lasterm-client-id": clientId } : {}) },
			payload: { path },
		});

	it("lists a folder of the local host in the wire's shape, for any client", async () => {
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "f.txt"), "abc");
		writeFileSync(join(root, ".hidden"), "");
		chmodSync(join(root, "sub"), 0o750);
		chmodSync(join(root, "f.txt"), 0o640);
		if (process.platform !== "win32") symlinkSync("sub", join(root, "link"));

		const res = await list(root);
		expect(res.statusCode).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
		const body = res.json<{
			path: string;
			entries: Record<string, unknown>[];
			truncated: number;
		}>();
		expect(body.truncated).toBe(0);
		const named = (name: string) => body.entries.find((entry) => entry.name === name);
		// A Windows hub gives no mode: Node's is made up from the read-only attribute alone.
		expect(named("sub")).toEqual({
			name: "sub",
			kind: "directory",
			size: null,
			mtime: expect.any(String),
			mode: process.platform === "win32" ? null : 16872,
			attributes: null,
			owner: null,
			group: null,
		});
		expect(named("f.txt")).toMatchObject({
			mode: process.platform === "win32" ? null : 33184,
			attributes: null,
			owner: null,
			group: null,
		});
		expect(body.entries.map((entry) => entry.name)).toEqual(
			process.platform === "win32" ? ["sub", "f.txt"] : ["link", "sub", "f.txt"],
		);
		if (process.platform !== "win32") {
			expect(named("link")).toMatchObject({
				kind: "symlink",
				link_target: "sub",
				link_kind: "directory",
			});
		}
		const hidden = await list(root, "&hidden=1");
		expect(hidden.json<{ entries: unknown[] }>().entries).toHaveLength(
			process.platform === "win32" ? 3 : 4,
		);
	});

	it.skipIf(process.platform === "win32")(
		"sends each entry's mode whole, special bits and special files included",
		async () => {
			mkdirSync(join(root, "shared"));
			chmodSync(join(root, "shared"), 0o2750);
			const socketServer = createNetServer();
			await new Promise<void>((resolve) => socketServer.listen(join(root, "s.sock"), resolve));
			try {
				chmodSync(join(root, "s.sock"), 0o750);
				const entries = (await list(root)).json<{ entries: Record<string, unknown>[] }>().entries;
				const named = (name: string) => entries.find((entry) => entry.name === name);
				expect(named("shared")).toMatchObject({ kind: "directory", mode: 17896 });
				expect(named("s.sock")).toMatchObject({ kind: "other", mode: 49640 });
			} finally {
				await new Promise<void>((resolve) => socketServer.close(() => resolve()));
			}
		},
	);

	it("opens without a path at the fallback folder its host's settings name, else at the home (#836)", async () => {
		const dal = new MetaDAL(dbs.meta);
		const [local] = dal.listLocalHosts();
		if (!local) throw new Error("the hub made no local host");
		mkdirSync(join(root, "drop"));
		writeFileSync(join(root, "drop", "in.txt"), "");
		const style = process.platform === "win32" ? "windows" : "posix";
		const spelt = (path: string) => {
			const normalised = normaliseHostPath(path, style);
			if (!normalised.ok) throw new Error(normalised.reason);
			return normalised.path;
		};
		const opening = () =>
			server.inject({ method: "GET", url: `/api/channels/${channelId}/files`, headers: bearer() });

		// Its variable from the host's own: the agent expands a cwd from those first.
		const variable = "LASTERM_SPEC_ROUTE_836";
		dal.updateHostProfile(
			local.id,
			JSON.stringify({ transferFallbackDir: `\${${variable}}/drop`, env: { [variable]: root } }),
		);
		const opened = await opening();
		expect(opened.statusCode).toBe(200);
		const body = opened.json<Record<string, unknown>>();
		expect(body).toMatchObject({
			path: spelt(join(root, "drop")),
			start: "fallback",
			entries: [{ name: "in.txt", kind: "file" }],
		});
		expect(body).not.toHaveProperty("fallback_problem");

		const missing = spelt(join(root, "missing"));
		dal.updateHostProfile(local.id, JSON.stringify({ transferFallbackDir: missing }));
		const home = await opening();
		expect(home.statusCode).toBe(200);
		expect(home.json()).toMatchObject({
			start: "home",
			fallback_problem: `The fallback folder ${missing} cannot be opened: it does not exist`,
			fallback_error: { path: missing, code: "NOT_FOUND" },
		});

		// A folder asked for by its path is only that folder.
		const byPath = (await list(root)).json<Record<string, unknown>>();
		expect(byPath).not.toHaveProperty("start");
		expect(byPath).not.toHaveProperty("fallback_problem");
	});

	it("says what a path is, and the free space where it is", async () => {
		writeFileSync(join(root, "f.txt"), "abc");
		chmodSync(join(root, "f.txt"), 0o640);
		const stat = await server.inject({
			method: "GET",
			url: `/api/channels/${channelId}/files/stat?path=${encodeURIComponent(join(root, "f.txt"))}`,
			headers: bearer(),
		});
		expect(stat.statusCode).toBe(200);
		expect(stat.json()).toMatchObject({
			name: "f.txt",
			kind: "file",
			size: 3,
			mode: process.platform === "win32" ? null : 33184,
			attributes: null,
			owner: null,
			group: null,
		});
		const space = await server.inject({
			method: "GET",
			url: `/api/channels/${channelId}/files/free-space?path=${encodeURIComponent(root)}`,
			headers: bearer(),
		});
		expect(space.statusCode).toBe(200);
		expect(space.json<{ total: number }>().total).toBeGreaterThan(0);
	});

	/** The local host's agent, saying `files` and answering with `answer` (#1201). */
	function localAgent(answer: Answer): { agent: FakeFilesAgent; hostId: string } {
		const [local] = new MetaDAL(dbs.meta).listLocalHosts();
		if (!local) throw new Error("the hub made no local host");
		const agent = new FakeFilesAgent(answer);
		vi.spyOn(SessionManager.prototype, "connectedAgent").mockImplementation((hostId) =>
			hostId === local.id ? (agent as unknown as AgentConnection) : null,
		);
		return { agent, hostId: local.id };
	}

	const hostSpelt = (path: string) => {
		const normalised = normaliseHostPath(path, process.platform === "win32" ? "windows" : "posix");
		if (!normalised.ok) throw new Error(normalised.reason);
		return normalised.path;
	};

	it("lists a folder through the host's agent, with owner, group and attributes", async () => {
		const { agent } = localAgent(
			answering({
				type: "FILES_ENTRIES",
				entries: [
					sent("f.txt", {
						size: 3,
						mode: null,
						attributes: 33,
						owner: "O2CSI\\olivier",
						group: null,
					}),
					sent("zl", {
						kind: "symlink",
						size: 3,
						mode: 0o120777,
						linkTarget: "sub",
						linkKind: "directory",
					}),
					sent("sub", {
						kind: "directory",
						size: null,
						mode: 16872,
						owner: "olivier",
						group: "staff",
						mtimeMs: 1_700_000_000_000,
					}),
				],
				done: true,
			}),
		);
		try {
			const res = await list(root);
			expect(res.statusCode).toBe(200);
			const body = res.json<{ entries: Record<string, unknown>[] }>();
			expect(body.entries.map((entry) => entry.name)).toEqual(["sub", "zl", "f.txt"]);
			expect(body.entries[0]).toEqual({
				name: "sub",
				kind: "directory",
				size: null,
				mtime: "2023-11-14T22:13:20.000Z",
				mode: 16872,
				attributes: null,
				owner: "olivier",
				group: "staff",
			});
			expect(body.entries[1]).toMatchObject({ link_target: "sub", link_kind: "directory" });
			expect(body.entries[2]).toMatchObject({
				attributes: 33,
				mode: null,
				owner: "O2CSI\\olivier",
				group: null,
			});
			expect(agent.asked).toEqual([
				{ type: "FILES_LIST", path: hostSpelt(root), hidden: false, requestId: expect.any(String) },
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("opens at the home through the host's agent", async () => {
		const { agent } = localAgent(
			answering({ type: "FILES_ENTRIES", entries: [sent("at-home")], done: true }),
		);
		try {
			const res = await server.inject({
				method: "GET",
				url: `/api/channels/${channelId}/files`,
				headers: bearer(),
			});
			expect(res.statusCode).toBe(200);
			expect(res.json()).toMatchObject({
				path: hostSpelt(homedir()),
				start: "home",
				entries: [{ name: "at-home", owner: "alice", group: "staff" }],
			});
			expect(agent.asked.map((message) => (message as { path?: string }).path)).toEqual([
				hostSpelt(homedir()),
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("opens at the fallback folder through the host's agent", async () => {
		const { agent, hostId } = localAgent(
			answering({ type: "FILES_ENTRIES", entries: [sent("in-fallback")], done: true }),
		);
		new MetaDAL(dbs.meta).updateHostProfile(hostId, JSON.stringify({ transferFallbackDir: root }));
		try {
			const res = await server.inject({
				method: "GET",
				url: `/api/channels/${channelId}/files`,
				headers: bearer(),
			});
			expect(res.json()).toMatchObject({
				path: hostSpelt(root),
				start: "fallback",
				entries: [{ name: "in-fallback" }],
			});
			expect(agent.asked.map((message) => (message as { path?: string }).path)).toEqual([
				hostSpelt(root),
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("says what a path is through the host's agent", async () => {
		const { agent } = localAgent(
			answering({
				type: "FILES_ENTRIES",
				entries: [sent("named-by-agent", { owner: "o", group: "g", attributes: 32, mode: null })],
				done: true,
			}),
		);
		try {
			const path = join(root, "f.txt");
			const res = await server.inject({
				method: "GET",
				url: `/api/channels/${channelId}/files/stat?path=${encodeURIComponent(path)}`,
				headers: bearer(),
			});
			expect(res.statusCode).toBe(200);
			expect(res.json()).toMatchObject({
				path: hostSpelt(path),
				name: "f.txt",
				owner: "o",
				group: "g",
				attributes: 32,
			});
			expect(agent.asked.map((message) => message.type)).toEqual(["FILES_STAT"]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("answers each error by its code", async () => {
		expect((await list(join(root, "missing"))).json()).toEqual({
			error: { code: "NOT_FOUND", message: "The folder could not be listed: it does not exist" },
		});
		expect((await list(join(root, "missing"))).statusCode).toBe(404);
		const relative = await list("relative/path");
		expect(relative.statusCode).toBe(400);
		expect(relative.json<{ error: { code: string } }>().error.code).toBe("UNSUPPORTED_PATH");
		const badHidden = await list(root, "&hidden=yes");
		expect(badHidden.statusCode).toBe(400);
		expect(badHidden.json<{ error: { code: string } }>().error.code).toBe("VALIDATION_ERROR");
		const unknown = await server.inject({
			method: "GET",
			url: "/api/channels/01K832CHAN000000000000000Z/files",
			headers: bearer(),
		});
		expect(unknown.statusCode).toBe(404);
		expect(unknown.json<{ error: { code: string } }>().error.code).toBe("CHANNEL_NOT_FOUND");
		const away = await server.inject({
			method: "GET",
			url: `/api/channels/${sshChannelId}/files`,
			headers: bearer(),
		});
		expect(away.statusCode).toBe(409);
		expect(away.json<{ error: { code: string } }>().error.code).toBe("HOST_NOT_CONNECTED");
	});

	it("lets a reader list, refuses a reader's new folder, and creates the writer's", async () => {
		const writer = await window();
		const reader = await window();
		await takeLock(writer);

		expect((await list(root)).statusCode).toBe(200);

		const refused = await newFolder(join(root, "by reader"), reader.id);
		expect(refused.statusCode).toBe(403);
		expect(refused.json()).toEqual({
			error: {
				code: "WRITE_LOCK_DENIED",
				message: "This window does not hold the write lock for this terminal",
			},
		});
		const unnamed = await newFolder(join(root, "by nobody"));
		expect(unnamed.statusCode).toBe(403);
		expect(unnamed.json<{ error: { code: string } }>().error.code).toBe("WRITE_LOCK_DENIED");

		const made = await newFolder(join(root, "by writer"), writer.id);
		expect(made.statusCode).toBe(201);
		expect(statSync(join(root, "by writer")).isDirectory()).toBe(true);
		expect(() => statSync(join(root, "by reader"))).toThrow();
		expect(() => statSync(join(root, "by nobody"))).toThrow();

		const again = await newFolder(join(root, "by writer"), writer.id);
		expect(again.statusCode).toBe(409);
		expect(again.json<{ error: { code: string } }>().error.code).toBe("ALREADY_EXISTS");
	});

	it("refuses to act as the writer's window for a request with another credential", async () => {
		const writer = await window();
		await takeLock(writer);
		const other = createToken(dbs.meta, { label: "browser", expiresAt: null });

		const res = await newFolder(join(root, "borrowed"), writer.id, other.token);
		expect(res.statusCode).toBe(403);
		expect(res.json<{ error: { message: string } }>().error.message).toContain("names no window");
		expect(() => statSync(join(root, "borrowed"))).toThrow();
	});

	it("refuses a window that is gone, though it held the lock", async () => {
		const writer = await window();
		await takeLock(writer);
		writer.socket.terminate();
		await vi.waitFor(async () => {
			expect((await newFolder(join(root, "late"), writer.id)).statusCode).toBe(403);
		});
	});
});

describe("downloads from a terminal's host, over REST (#840)", () => {
	const CHANNEL = "01K840CHAN0000000000000001";
	let dbs: DatabaseManager;
	let server: FastifyInstance;
	let root: string;
	let dir: string;
	let localHostId: string;
	const style = process.platform === "win32" ? "windows" : "posix";

	async function start(corsOrigins?: string[]): Promise<void> {
		dbs = openTestDatabases();
		root = makeTempDir("lasterm-download-route-");
		mkdirSync(join(root, "config"));
		mkdirSync(join(root, "files"));
		server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: dbs,
			skipShellDiscovery: true,
			authToken: PRIMARY_TOKEN,
			authConfig: { tokenTtlDays: 90 },
			configDir: join(root, "config"),
			...(corsOrigins !== undefined ? { corsOrigins } : {}),
		});
		await server.ready();
		const dal = new MetaDAL(dbs.meta);
		const [local] = dal.listLocalHosts();
		if (!local) throw new Error("the hub made no local host");
		localHostId = local.id;
		dal.createSession({ id: "01K840SESS0000000000000001", hostId: local.id, status: "active" });
		dal.createChannel({ id: CHANNEL, sessionId: "01K840SESS0000000000000001", status: "live" });
		const normalised = normaliseHostPath(join(root, "files"), style);
		if (!normalised.ok) throw new Error(normalised.reason);
		dir = normalised.path;
	}

	afterEach(async () => {
		await server?.close();
		dbs?.close();
		if (root) await removeTempDir(root);
	});

	const at = (name: string) => `${dir}${style === "windows" ? "\\" : "/"}${name}`;
	const download = (path: string, headers: Record<string, string> = bearer()) =>
		server.inject({
			method: "GET",
			url: `/api/channels/${CHANNEL}/files/content?path=${encodeURIComponent(path)}`,
			headers,
		});
	const ticketFor = async (path: string, url = `/api/channels/${CHANNEL}/files/content-ticket`) => {
		const response = await server.inject({
			method: "POST",
			url,
			headers: bearer(),
			payload: { path },
		});
		expect(response.statusCode).toBe(200);
		return response.json().ticket as string;
	};

	it("a reader downloads", async () => {
		await start();
		writeFileSync(join(root, "files", "report.txt"), "the report");
		// No window, no write lock, no client id: only the bearer.
		const response = await download(at("report.txt"));
		expect(response.statusCode).toBe(200);
		expect(response.body).toBe("the report");
	});

	it("content refuses unsupported paths", async () => {
		await start();
		const refused =
			style === "windows"
				? ["relative\\x", "C:\\a\\..\\b", "C:\\%USERPROFILE%\\x"]
				: ["relative/x", "/a/../b", "~/x"];
		for (const path of refused) {
			const response = await download(path);
			expect(response.statusCode, path).toBe(400);
			expect(response.json().error.code, path).toBe("UNSUPPORTED_PATH");
		}
		const long = await download(`/${"a".repeat(MAX_PATH_LENGTH)}`);
		expect(long.statusCode).toBe(400);
		expect(long.json().error.code).toBe("VALIDATION_ERROR");
		// Literal characters a name may hold are not refused: the file is simply looked for.
		const literal = await download(at("$HOME x"));
		expect(literal.statusCode).toBe(404);
	});

	it("content on an unknown channel or host", async () => {
		await start();
		const channel = await server.inject({
			method: "GET",
			url: `/api/channels/01K840CHAN0000000000000099/files/content?path=${encodeURIComponent(at("x"))}`,
			headers: bearer(),
		});
		expect(channel.statusCode).toBe(404);
		expect(channel.json().error.code).toBe("CHANNEL_NOT_FOUND");
		const host = await server.inject({
			method: "GET",
			url: `/api/hosts/01K840HOST0000000000000099/files/content?path=${encodeURIComponent(at("x"))}`,
			headers: bearer(),
		});
		expect(host.statusCode).toBe(404);
		expect(host.json().error.code).toBe("HOST_NOT_FOUND");
		// A remote host with no agent connected to this hub.
		const dal = new MetaDAL(dbs.meta);
		const pi = dal.createHost({ type: "ssh", label: "pi", sshHost: "pi@pi.test" });
		dal.createSession({ id: "01K840SESS0000000000000002", hostId: pi.id, status: "closed" });
		dal.createChannel({
			id: "01K840CHAN0000000000000002",
			sessionId: "01K840SESS0000000000000002",
			status: "dead",
		});
		const offline = await server.inject({
			method: "GET",
			url: "/api/channels/01K840CHAN0000000000000002/files/content?path=%2Fhome%2Fpi%2Fx",
			headers: bearer(),
		});
		expect(offline.statusCode).toBe(409);
		expect(offline.json().error.code).toBe("HOST_NOT_CONNECTED");
	});

	it("content disposition of unusual names", async () => {
		await start();
		const names: Array<[string, string, string]> = [
			[
				"rapport été.pdf",
				'filename="rapport _t_.pdf"',
				"filename*=UTF-8''rapport%20%C3%A9t%C3%A9.pdf",
			],
			[
				'say "hi" 100%.txt',
				'filename="say _hi_ 100_.txt"',
				"filename*=UTF-8''say%20%22hi%22%20100%25.txt",
			],
		];
		names.push(["100% sure.txt", 'filename="100_ sure.txt"', "filename*=UTF-8''100%25%20sure.txt"]);
		if (style === "posix") {
			names.push(["new\nline.txt", 'filename="new_line.txt"', "filename*=UTF-8''new%0Aline.txt"]);
		}
		for (const [name, fallback, encoded] of names) {
			if (style === "windows" && name.includes('"')) continue; // Windows refuses `"` in a name
			writeFileSync(join(root, "files", name), "x");
			const response = await download(at(name));
			expect(response.statusCode, name).toBe(200);
			expect(response.headers["content-disposition"], name).toBe(
				`attachment; ${fallback}; ${encoded}`,
			);
		}
	});

	it("download tickets", async () => {
		await start();
		writeFileSync(join(root, "files", "p.txt"), "P");
		writeFileSync(join(root, "files", "q.txt"), "Q");
		const plain = (url: string) => server.inject({ method: "GET", url });
		const contentUrl = (query: string) => `/api/channels/${CHANNEL}/files/content?${query}`;

		// A ticket for something that is not there is refused when it is asked for,
		// so the browser's own download never meets the hub's refusal.
		const gone = await server.inject({
			method: "POST",
			url: `/api/channels/${CHANNEL}/files/content-ticket`,
			headers: bearer(),
			payload: { path: at("nothing.txt") },
		});
		expect(gone.statusCode).toBe(404);
		expect(gone.json().error.code).toBe("NOT_FOUND");

		// No bearer and no ticket.
		expect((await plain(contentUrl(`path=${encodeURIComponent(at("p.txt"))}`))).statusCode).toBe(
			401,
		);

		// Used once; the path is the ticket's, whatever the query says.
		const ticket = await ticketFor(at("p.txt"));
		const first = await plain(
			contentUrl(`ticket=${ticket}&path=${encodeURIComponent(at("q.txt"))}`),
		);
		expect(first.statusCode).toBe(200);
		expect(first.body).toBe("P");
		expect((await plain(contentUrl(`ticket=${ticket}`))).statusCode).toBe(401);

		// Expired.
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const old = await ticketFor(at("p.txt"));
			vi.setSystemTime(Date.now() + 61_000);
			expect((await plain(contentUrl(`ticket=${old}`))).statusCode).toBe(401);
		} finally {
			vi.useRealTimers();
		}

		// Another host, a listing, a trailing slash.
		const pi = new MetaDAL(dbs.meta).createHost({
			type: "ssh",
			label: "pi",
			sshHost: "pi@pi.test",
		});
		const forLocal = await ticketFor(at("p.txt"));
		expect((await plain(`/api/hosts/${pi.id}/files/content?ticket=${forLocal}`)).statusCode).toBe(
			401,
		);
		const forListing = await ticketFor(at("p.txt"));
		expect(
			(
				await plain(
					`/api/channels/${CHANNEL}/files?ticket=${forListing}&path=${encodeURIComponent(dir)}`,
				)
			).statusCode,
		).toBe(401);
		const slash = await ticketFor(at("p.txt"));
		expect(
			(await plain(`/api/channels/${CHANNEL}/files/content/?ticket=${slash}`)).statusCode,
		).toBe(401);
		// Refused before the ticket was taken: it still opens the exact route.
		expect((await plain(contentUrl(`ticket=${slash}`))).statusCode).toBe(200);

		// The host form takes a ticket made for its host.
		const hostTicket = await ticketFor(
			at("p.txt"),
			`/api/hosts/${localHostId}/files/content-ticket`,
		);
		const byHost = await plain(`/api/hosts/${localHostId}/files/content?ticket=${hostTicket}`);
		expect(byHost.statusCode).toBe(200);

		// A request with a bearer leaves a ticket usable.
		const kept = await ticketFor(at("p.txt"));
		const withBearer = await server.inject({
			method: "GET",
			url: contentUrl(`ticket=${kept}&path=${encodeURIComponent(at("q.txt"))}`),
			headers: bearer(),
		});
		expect(withBearer.body).toBe("Q");
		expect((await plain(contentUrl(`ticket=${kept}`))).statusCode).toBe(200);

		// The 33rd ticket of a token drops the first.
		const tickets: string[] = [];
		for (let i = 0; i < 33; i++) tickets.push(await ticketFor(at("p.txt")));
		expect((await plain(contentUrl(`ticket=${tickets[0]}`))).statusCode).toBe(401);
		expect((await plain(contentUrl(`ticket=${tickets[32]}`))).statusCode).toBe(200);
	});

	it("an open download holds its host in the session manager", async () => {
		await start();
		writeFileSync(join(root, "files", "big.bin"), Buffer.alloc(1024 * 1024, 1));
		const released: string[] = [];
		const opened = vi
			.spyOn(SessionManager.prototype, "downloadOpened")
			.mockImplementation((hostId: string) => () => {
				released.push(hostId);
			});
		try {
			await server.listen({ port: 0, host: "127.0.0.1" });
			const port = (server.server.address() as AddressInfo).port;
			const whileOpen = await new Promise<unknown[][]>((resolve, reject) => {
				const giveUp = setTimeout(() => reject(new Error("no answer")), 10_000);
				const request = httpsGet(
					`https://127.0.0.1:${port}/api/channels/${CHANNEL}/files/content?path=${encodeURIComponent(at("big.bin"))}`,
					{ headers: bearer(), rejectUnauthorized: false },
					(response) => {
						response.once("data", () => {
							clearTimeout(giveUp);
							resolve([...opened.mock.calls]);
							request.destroy();
						});
					},
				);
				request.on("error", () => {});
			});
			expect(whileOpen).toEqual([[localHostId, undefined]]);
			await vi.waitFor(() => expect(released).toEqual([localHostId]));
		} finally {
			opened.mockRestore();
		}
	});

	it("names a download by its token and its X-Lasterm-Download, and holds its host while a file is opened", async () => {
		await start();
		writeFileSync(join(root, "files", "f.txt"), "f");
		const calls: string[] = [];
		const named: (string | undefined)[] = [];
		vi.spyOn(SessionManager.prototype, "downloadOpening").mockImplementation((hostId) => {
			calls.push(`opening ${hostId}`);
			return () => calls.push("opening over");
		});
		vi.spyOn(SessionManager.prototype, "downloadOpened").mockImplementation((hostId, id) => {
			calls.push(`open ${hostId}`);
			named.push(id);
			return () => calls.push("closed");
		});
		try {
			const other = createToken(dbs.meta, { label: "phone", expiresAt: null }).token;
			const longest = "aZ09_-".padEnd(64, "x");
			for (const [token, id] of [
				[PRIMARY_TOKEN, longest],
				[PRIMARY_TOKEN, longest],
				[PRIMARY_TOKEN, "second"],
				[other, longest],
			] as const) {
				const response = await download(at("f.txt"), {
					...bearer(token),
					"x-lasterm-download": id,
				});
				expect(response.statusCode).toBe(200);
			}
			// A ticket's request counts for the token that asked for it.
			const byTicket = await server.inject({
				method: "GET",
				url: `/api/channels/${CHANNEL}/files/content?ticket=${await ticketFor(at("f.txt"))}`,
				headers: { "x-lasterm-download": longest },
			});
			expect(byTicket.statusCode).toBe(200);
			expect(named.pop()).toBe(named[0]);
			expect(calls.slice(0, 4)).toEqual([
				`opening ${localHostId}`,
				`open ${localHostId}`,
				"opening over",
				"closed",
			]);
			expect(named[0]).toEqual(expect.stringContaining(longest));
			expect(named[1]).toBe(named[0]);
			expect(new Set(named).size).toBe(3);
			// One that is refused lets go of the host too.
			calls.length = 0;
			expect((await download(at("missing.txt"))).statusCode).toBe(404);
			expect(calls).toEqual([`opening ${localHostId}`, "opening over"]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("download id refusals", async () => {
		await start();
		writeFileSync(join(root, "files", "f.txt"), "f");
		for (const id of ["", "x".repeat(65), "a b"]) {
			const response = await download(at("f.txt"), { ...bearer(), "x-lasterm-download": id });
			expect(response.statusCode, JSON.stringify(id)).toBe(400);
			expect(response.json().error.code, JSON.stringify(id)).toBe("VALIDATION_ERROR");
		}
	});

	it("tree refusals", async () => {
		await start();
		const tree = (path: string, headers: Record<string, string> = bearer(), host = localHostId) =>
			server.inject({
				method: "GET",
				url: `/api/hosts/${host}/files/tree?path=${encodeURIComponent(path)}`,
				headers,
			});
		const refusal = async (response: ReturnType<typeof tree>) => {
			const { statusCode, body } = await response;
			return [statusCode, JSON.parse(body).error?.code];
		};
		writeFileSync(join(root, "files", "f.txt"), "f");
		expect((await tree(dir)).json()).toMatchObject({
			path: dir,
			entries: [{ rel_path: "f.txt", kind: "file", size: 1 }],
		});

		expect((await tree(dir, {})).statusCode).toBe(401);
		symlinkSync(
			join(root, "files"),
			join(root, "link"),
			process.platform === "win32" ? "junction" : "dir",
		);
		const link = normaliseHostPath(join(root, "link"), style);
		if (!link.ok) throw new Error(link.reason);
		expect(await refusal(tree(link.path))).toEqual([409, "LINK_NOT_FOLLOWED"]);
		expect(await refusal(tree(at("f.txt")))).toEqual([409, "NOT_A_DIRECTORY"]);
		expect(await refusal(tree(at("missing")))).toEqual([404, "NOT_FOUND"]);
		expect(await refusal(tree("relative"))).toEqual([400, "UNSUPPORTED_PATH"]);
		expect(await refusal(tree(""))).toEqual([400, "VALIDATION_ERROR"]);
		expect(await refusal(tree(`/${"a".repeat(MAX_PATH_LENGTH)}`))).toEqual([
			400,
			"VALIDATION_ERROR",
		]);
		if (style === "windows") {
			expect(await refusal(tree("/"))).toEqual([400, "UNSUPPORTED_PATH"]);
		}
		expect(await refusal(tree(dir, bearer(), "01K840HOST0000000000000099"))).toEqual([
			404,
			"HOST_NOT_FOUND",
		]);
		const pi = new MetaDAL(dbs.meta).createHost({
			type: "ssh",
			label: "pi",
			sshHost: "pi@pi.test",
		});
		expect(await refusal(tree("/home/pi", bearer(), pi.id))).toEqual([409, "HOST_NOT_CONNECTED"]);

		// A folder its reader cannot list: that error, and an agent that could is not asked.
		mkdirSync(join(root, "files", "closed"));
		const allow = denyListing(join(root, "files", "closed"));
		const agent = new FakeFilesAgent();
		vi.spyOn(SessionManager.prototype, "connectedAgent").mockReturnValue(
			agent as unknown as AgentConnection,
		);
		try {
			expect(await refusal(tree(at("closed")))).toEqual([403, "PERMISSION_DENIED"]);
			expect(agent.asked).toEqual([]);
		} finally {
			vi.restoreAllMocks();
			allow();
		}
	});

	describe("archive ticket refusals", () => {
		type Plan = { name?: unknown; entries?: unknown; skipped?: unknown };
		const plain = (url: string, headers: Record<string, string> = {}) =>
			server.inject({ method: "GET", url, headers });
		const askArchive = (plan: Plan = {}, headers: Record<string, string> = bearer()) =>
			server.inject({
				method: "POST",
				url: `/api/hosts/${localHostId}/files/archive-ticket`,
				headers,
				payload: { name: "www.zip", entries: [], skipped: [], ...plan },
			});
		const archiveUrl = async (plan?: Plan, headers?: Record<string, string>) => {
			const response = await askArchive(plan, headers);
			expect(response.statusCode, response.body).toBe(200);
			return `/api/hosts/${localHostId}/files/archive?ticket=${response.json().ticket}`;
		};
		const refusal = async (response: ReturnType<typeof askArchive>) => {
			const { statusCode, body } = await response;
			return [statusCode, JSON.parse(body).error?.code];
		};
		const status = async (url: string, headers?: Record<string, string>) =>
			(await plain(url, headers)).statusCode;
		const invalid = { statusCode: 401, error: "TICKET_INVALID" };
		const answer = async (url: string, headers?: Record<string, string>) => {
			const response = await plain(url, headers);
			return { statusCode: response.statusCode, error: response.json().error };
		};
		const item = (dest: string, kind = "file") => ({ source: at("p.txt"), dest, kind });

		it("without a bearer, and an archive asked for with one", async () => {
			await start();
			expect((await askArchive({}, {})).statusCode).toBe(401);
			const url = await archiveUrl();
			const route = url.slice(0, url.indexOf("?"));
			expect(await answer(route)).toEqual(invalid);
			expect(await answer(route, bearer())).toEqual(invalid);
			expect(await answer(url, bearer())).toEqual(invalid);
			const head = await server.inject({ method: "HEAD", url, headers: bearer() });
			expect(head.statusCode).toBe(404);
			expect(await status(url)).toBe(200);
		});

		it("used twice, late, on another host, or on the content route", async () => {
			await start();
			const twice = await archiveUrl();
			expect([await status(twice), await status(twice)]).toEqual([200, 401]);

			const pi = new MetaDAL(dbs.meta).createHost({
				type: "ssh",
				label: "pi",
				sshHost: "pi@pi.test",
			});
			writeFileSync(join(root, "files", "p.txt"), "P");
			const ofFile = await ticketFor(at("p.txt"));
			expect(await status(`/api/hosts/${localHostId}/files/archive?ticket=${ofFile}`)).toBe(401);
			expect(await status(`/api/hosts/${localHostId}/files/content?ticket=${ofFile}`)).toBe(200);
			const elsewhere = await archiveUrl();
			expect(await status(elsewhere.replace(localHostId, pi.id))).toBe(401);
			expect(await status(elsewhere.replace("/archive", "/content"))).toBe(401);
			const [, query] = elsewhere.split("?");
			expect(await status(`/api/channels/${CHANNEL}/files/content?${query}`)).toBe(401);
			expect(await status(elsewhere)).toBe(200);

			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const [inTime, late] = [await archiveUrl(), await archiveUrl()];
				const now = Date.now();
				vi.setSystemTime(now + 59_000);
				expect(await status(inTime)).toBe(200);
				vi.setSystemTime(now + 60_000);
				expect(await status(late)).toBe(401);
			} finally {
				vi.useRealTimers();
			}
		});

		it("a file ticket through a terminal that is gone stays good through the host", async () => {
			await start();
			writeFileSync(join(root, "files", "p.txt"), "P");
			const ticket = await ticketFor(at("p.txt"));
			new MetaDAL(dbs.meta).deleteChannel(CHANNEL);
			expect(await status(`/api/channels/${CHANNEL}/files/content?ticket=${ticket}`)).toBe(401);
			expect(await status(`/api/hosts/${localHostId}/files/content?ticket=${ticket}`)).toBe(200);
		});

		it.each([
			["a parent", ["a/../b"]],
			["a folder's own", ["./b"]],
			["a NUL", ["a\0b"]],
			["an empty segment", ["d/", "d//b"]],
			["empty", [""]],
			["absolute", ["/b", "C:/b", "C:", "z:"]],
			["a backslash", ["a\\b"]],
			["a line break", ["a\nb"]],
			["half a surrogate pair", ["a\ud800"]],
			["4,097 characters", ["b".repeat(4_097)]],
			["repeated", ["d"]],
			["under a file", ["f/b"]],
			["under a folder the plan does not have", ["e/b"]],
		])("a dest: %s", async (_what, dests) => {
			await start();
			const around = [item("d", "directory"), item("f")];
			expect((await askArchive({ entries: [...around, item("d/b")] })).statusCode).toBe(200);
			for (const dest of dests) {
				const kind = dest.endsWith(":") ? "directory" : "file";
				expect(await refusal(askArchive({ entries: [...around, item(dest, kind)] })), dest).toEqual(
					[400, "INVALID_PLAN"],
				);
			}
		});

		it("an archive's name", async () => {
			await start();
			const longest = `${"n".repeat(251)}.zip`;
			for (const [name, plainName, encoded] of [
				[longest, longest, longest],
				["été (1).zip", "_t_ (1).zip", "%C3%A9t%C3%A9%20%281%29.zip"],
				["...", "...", "..."],
			]) {
				expect((await plain(await archiveUrl({ name }))).headers["content-disposition"]).toBe(
					`attachment; filename="${plainName}"; filename*=UTF-8''${encoded}`,
				);
			}
			for (const name of [
				"",
				".",
				"..",
				"a/b",
				"a\\b",
				"a\0",
				"a\nb",
				`${longest}x`,
				"\ud800",
				7,
			]) {
				expect(await refusal(askArchive({ name })), String(name)).toEqual([400, "INVALID_PLAN"]);
			}
		});

		it("a plan of another shape", async () => {
			await start();
			for (const plan of [
				{ entries: {} },
				{ skipped: null },
				{ entries: [null] },
				{ entries: [item("l", "link")] },
				{ entries: [{ dest: "a", kind: "file" }] },
				{ entries: [{ ...item("a"), source: `/${"a".repeat(MAX_PATH_LENGTH)}` }] },
				{ skipped: [{ source: "/a" }] },
			]) {
				expect(await refusal(askArchive(plan)), JSON.stringify(plan).slice(0, 80)).toEqual([
					400,
					"INVALID_PLAN",
				]);
			}
			const send = (payload: string) =>
				server.inject({
					method: "POST",
					url: `/api/hosts/${localHostId}/files/archive-ticket`,
					headers: { ...bearer(), "content-type": "application/json" },
					payload,
				});
			expect(await refusal(send('{"name":"secret'))).toEqual([400, "INVALID_PLAN"]);
			expect(await refusal(send("null"))).toEqual([400, "INVALID_PLAN"]);
		});

		it("too large, or over the limits, what was left out counted", async () => {
			await start();
			const url = `/api/hosts/${localHostId}/files/archive-ticket`;
			const large = " ".repeat(64 * 1024 * 1024 + 1);
			const headers = { ...bearer(), "content-type": "application/json" };
			expect(
				await refusal(server.inject({ method: "POST", url, headers, payload: large })),
			).toEqual([413, "PLAN_TOO_LARGE"]);
			// Its length not said beforehand.
			const payload = Readable.from([large.slice(1), " "]);
			expect(await refusal(server.inject({ method: "POST", url, headers, payload }))).toEqual([
				413,
				"PLAN_TOO_LARGE",
			]);
			const files = Array.from({ length: 100_001 }, (_, index) => item(`${index}`));
			expect(await refusal(askArchive({ entries: files }))).toEqual([413, "TOO_MANY_ITEMS"]);
			const skipped = Array.from({ length: 100_001 }, () => ({ source: "/a", reason: "a link" }));
			const most = { entries: files.slice(1), skipped: skipped.slice(1) };
			expect(await refusal(askArchive(most))).toEqual([200, undefined]);
			expect(await refusal(askArchive({ entries: files.slice(1), skipped }))).toEqual([
				413,
				"TOO_MANY_ITEMS",
			]);
		});

		it("a host that is not there, or not connected", async () => {
			await start();
			const pi = new MetaDAL(dbs.meta).createHost({
				type: "ssh",
				label: "pi",
				sshHost: "pi@pi.test",
			});
			const on = (hostId: string) =>
				server.inject({
					method: "POST",
					url: `/api/hosts/${hostId}/files/archive-ticket`,
					headers: bearer(),
					payload: { name: "a.zip", entries: [], skipped: [] },
				});
			expect(await refusal(on("01K840HOST0000000000000099"))).toEqual([404, "HOST_NOT_FOUND"]);
			expect(await refusal(on(pi.id))).toEqual([409, "HOST_NOT_CONNECTED"]);
		});

		it("a fifth archive, the others waiting, opening or being sent", async () => {
			await start();
			writeFileSync(join(root, "files", "p.txt"), "P");
			writeFileSync(join(root, "files", "big.bin"), Buffer.alloc(32 * 1024 * 1024));
			const fifth = async () => refusal(askArchive());
			const fileTicket = await ticketFor(at("p.txt"));

			await server.listen({ port: 0, host: "127.0.0.1" });
			const port = (server.server.address() as AddressInfo).port;
			const sending = await archiveUrl({ entries: [{ ...item("big"), source: at("big.bin") }] });
			const request = httpsGet(`https://127.0.0.1:${port}${sending}`, {
				rejectUnauthorized: false,
			});
			request.on("error", () => {});
			onTestFinished(() => {
				request.destroy();
			});
			await new Promise<void>((resolve) => {
				request.once("response", (response) => {
					response.on("error", () => {});
					response.once("data", () => {
						response.pause();
						resolve();
					});
				});
			});
			const toOpen = await archiveUrl();
			let open = (): void => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			const reader = vi.spyOn(HostFilesService.prototype, "archiveReader");
			onTestFinished(() => {
				open();
				reader.mockRestore();
			});
			reader.mockImplementationOnce(async () => {
				await gate;
				throw new Error("not opened");
			});
			const opening = plain(toOpen);
			await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
			const small = { entries: [{ ...item("p"), source: at("p.txt") }] };
			const waiting = [await archiveUrl(small), await archiveUrl(small)];
			expect(await fifth()).toEqual([429, "TOO_MANY_ARCHIVES"]);
			// Another token has places of its own.
			const other = createToken(dbs.meta, { label: "phone", expiresAt: null }).token;
			await archiveUrl({}, bearer(other));

			// The request that was opening is refused: its place is free, once.
			open();
			expect((await opening).statusCode).toBe(500);
			reader.mockRestore();
			await archiveUrl();
			expect((await fifth())[0]).toBe(429);
			// A client that leaves frees the one being sent.
			request.destroy();
			await vi.waitFor(async () => expect((await askArchive()).statusCode).toBe(200));
			expect((await fifth())[0]).toBe(429);
			// None was taken from another, and one that ended frees its place.
			for (const url of waiting) {
				expect(await status(url)).toBe(200);
				expect((await askArchive()).statusCode).toBe(200);
				expect((await fifth())[0]).toBe(429);
			}
			expect(await status(`/api/hosts/${localHostId}/files/content?ticket=${fileTicket}`)).toBe(
				200,
			);
		});

		it("a ticket that expired frees its place", async () => {
			await start();
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				for (let i = 0; i < 4; i++) await archiveUrl();
				expect((await askArchive()).statusCode).toBe(429);
				vi.setSystemTime(Date.now() + 60_000);
				expect((await askArchive()).statusCode).toBe(200);
			} finally {
				vi.useRealTimers();
			}
		});

		it("a ticket whose token cannot be checked frees its place", async () => {
			await start();
			const { token } = createToken(dbs.meta, { label: "phone", expiresAt: null });
			const [url = ""] = await Promise.all([1, 2, 3, 4].map(() => archiveUrl({}, bearer(token))));
			expect((await askArchive({}, bearer(token))).statusCode).toBe(429);
			const prepare = dbs.meta.prepare.bind(dbs.meta);
			const outage = vi.spyOn(dbs.meta, "prepare").mockImplementation(((sql: string) => {
				if (sql.includes("FROM auth_tokens")) throw new Error("database is locked");
				return prepare(sql);
			}) as typeof dbs.meta.prepare);
			onTestFinished(() => {
				outage.mockRestore();
			});
			expect(await answer(url)).toEqual({ statusCode: 503, error: "AUTH_UNAVAILABLE" });
			outage.mockRestore();
			expect((await askArchive({}, bearer(token))).statusCode).toBe(200);
			expect((await askArchive({}, bearer(token))).statusCode).toBe(429);
		});

		it("tickets of files and of archives never take each other's place", async () => {
			await start();
			writeFileSync(join(root, "files", "p.txt"), "P");
			const contentUrl = (ticket: string) =>
				`/api/hosts/${localHostId}/files/content?ticket=${ticket}`;
			const first = await archiveUrl();
			const tickets: string[] = [];
			for (let i = 0; i < 33; i++) tickets.push(await ticketFor(at("p.txt")));
			expect(await status(first)).toBe(200);
			// 32 are left, the second the oldest of them.
			await archiveUrl();
			expect(await status(contentUrl(tickets[1] as string))).toBe(200);
		});

		it("a token revoked or expired since, before the ticket is used and after", async () => {
			await start();
			writeFileSync(join(root, "files", "p.txt"), "P");
			writeFileSync(join(root, "files", "big.bin"), Buffer.alloc(32 * 1024 * 1024));
			const fileUrl = async (token: string) => {
				const response = await server.inject({
					method: "POST",
					url: `/api/hosts/${localHostId}/files/content-ticket`,
					headers: bearer(token),
					payload: { path: at("p.txt") },
				});
				return `/api/hosts/${localHostId}/files/content?ticket=${response.json().ticket}`;
			};
			const phone = createToken(dbs.meta, { label: "phone", expiresAt: null });
			const plan = { entries: [{ ...item("big"), source: at("big.bin") }] };
			await server.listen({ port: 0, host: "127.0.0.1" });
			const port = (server.server.address() as AddressInfo).port;
			const url = await archiveUrl(plan, bearer(phone.token));
			const before = [await archiveUrl({}, bearer(phone.token)), await fileUrl(phone.token)];
			const received = await new Promise<{ whole: boolean; length: number; end: Buffer }>(
				(resolve, reject) => {
					const options = { rejectUnauthorized: false };
					httpsGet(`https://127.0.0.1:${port}${url}`, options, (response) => {
						let length = 0;
						response.once("data", () => {
							revokeToken(dbs.meta, phone.id);
						});
						let end = Buffer.alloc(0);
						response.on("data", (chunk: Buffer) => {
							length += chunk.length;
							end = Buffer.concat([end, chunk]).subarray(-22);
						});
						response.on("close", () => resolve({ whole: response.complete, length, end }));
					}).on("error", reject);
				},
			);
			expect(received.whole).toBe(true);
			// The record that makes a ZIP whole, with its one file.
			expect(received.end.toString("hex", 0, 12)).toBe("504b05060000000001000100");
			expect(received.length).toBeGreaterThan(32 * 1024 * 1024);
			for (const ticket of before) expect(await answer(ticket)).toEqual(invalid);

			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const expiresAt = new Date(Date.now() + 30_000).toISOString();
				const tablet = createToken(dbs.meta, { label: "tablet", expiresAt }).token;
				const tickets = [await archiveUrl({}, bearer(tablet)), await fileUrl(tablet)];
				// The use of a token puts its end off: put it back.
				dbs.meta
					.prepare("UPDATE auth_tokens SET expires_at = ? WHERE label = 'tablet'")
					.run(expiresAt);
				vi.setSystemTime(Date.now() + 40_000);
				for (const ticket of tickets) expect(await answer(ticket)).toEqual(invalid);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	it("an archive being sent holds its host in the session manager", async () => {
		await start();
		const calls: string[] = [];
		vi.spyOn(SessionManager.prototype, "downloadOpening").mockImplementation((hostId) => {
			calls.push(`opening ${hostId}`);
			return () => calls.push("opening over");
		});
		vi.spyOn(SessionManager.prototype, "downloadOpened").mockImplementation((hostId, id) => {
			calls.push(`open ${hostId} ${id}`);
			return () => calls.push("closed");
		});
		try {
			const url = `/api/hosts/${localHostId}/files/archive`;
			const asked = await server.inject({
				method: "POST",
				url: `${url}-ticket`,
				headers: bearer(),
				payload: { name: "a.zip", entries: [], skipped: [] },
			});
			expect(calls).toEqual([]);
			await server.inject({ method: "GET", url: `${url}?ticket=${asked.json().ticket}` });
			expect(calls).toEqual([
				`opening ${localHostId}`,
				`open ${localHostId} undefined`,
				"opening over",
				"closed",
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("content cors", async () => {
		await start(["https://other.example"]);
		const preflight = await server.inject({
			method: "OPTIONS",
			url: `/api/channels/${CHANNEL}/files/content?path=x`,
			headers: {
				origin: "https://other.example",
				"access-control-request-method": "GET",
				"access-control-request-headers": "authorization,range,if-range,x-lasterm-download",
			},
		});
		expect(preflight.statusCode).toBeLessThan(300);
		const members = (value: unknown) =>
			new Set(
				String(value)
					.split(",")
					.map((name) => name.trim().toLowerCase()),
			);
		const allowed = members(preflight.headers["access-control-allow-headers"]);
		for (const header of ["range", "if-range", "x-lasterm-download"]) {
			expect(allowed.has(header), header).toBe(true);
		}
		writeFileSync(join(root, "files", "c.txt"), "c");
		const response = await download(at("c.txt"), { ...bearer(), origin: "https://other.example" });
		const exposed = members(response.headers["access-control-expose-headers"]);
		for (const header of ["etag", "content-range", "content-length", "content-disposition"]) {
			expect(exposed.has(header), header).toBe(true);
		}
	});
});
