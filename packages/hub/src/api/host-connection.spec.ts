import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnectionOutcome, SessionManager } from "../session/session-manager.js";
import { type DatabaseManager, openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import {
	readDaemonOnly,
	readHostConnectionBody,
	readStopKeepingBody,
	registerHostConnectionRoutes,
} from "./host-connection.js";

const WINDOW_ID = "01K6480000000000000000WNDW";

// ─── The body ────────────────────────────────────────────────────────────────

describe("readHostConnectionBody (#648)", () => {
	it("reads no body as nothing asked", () => {
		expect(readHostConnectionBody(undefined)).toEqual({ force: false });
		expect(readHostConnectionBody(null)).toEqual({ force: false });
		expect(readHostConnectionBody({})).toEqual({ force: false });
	});

	it("refuses a body that is not an object", () => {
		for (const body of ["force", 1, [], [true]]) {
			expect(readHostConnectionBody(body)).toEqual({ error: "The body must be a JSON object." });
		}
	});

	it("takes force as a boolean only: nothing else says to end someone's terminals", () => {
		expect(readHostConnectionBody({ force: true })).toEqual({ force: true });
		expect(readHostConnectionBody({ force: false })).toEqual({ force: false });
		for (const force of ["true", 1, "yes", null]) {
			expect(readHostConnectionBody({ force })).toEqual({ error: "force must be true or false." });
		}
	});

	it("takes client_id as a window's id only", () => {
		expect(readHostConnectionBody({ client_id: WINDOW_ID })).toEqual({
			force: false,
			clientId: WINDOW_ID,
		});
		for (const clientId of ["c-window", 7, "", null]) {
			expect(readHostConnectionBody({ client_id: clientId })).toEqual({
				error: "client_id must be the id AUTH_OK gave this window.",
			});
		}
	});

	it("ignores what it does not know", () => {
		expect(readHostConnectionBody({ mode: "gently", force: true })).toEqual({ force: true });
	});
});

// ─── The routes ──────────────────────────────────────────────────────────────

let dbs: DatabaseManager;
let server: FastifyInstance;
let sshHostId: string;
let localHostId: string;
const manager = {
	stopKeepingAgent: vi.fn<SessionManager["stopKeepingAgent"]>(),
	connectHost: vi.fn<(hostId: string, options?: object) => HostConnectionOutcome>(),
	reconnectHost: vi.fn<(hostId: string, options?: object) => HostConnectionOutcome>(),
	disconnectHost: vi.fn<(hostId: string, options?: object) => HostConnectionOutcome>(),
};

beforeEach(async () => {
	dbs = openTestDatabases();
	const metaDal = new MetaDAL(dbs.meta);
	sshHostId = metaDal.createHost({ type: "ssh", label: "pi", sshHost: "pi@pi.local" }).id;
	localHostId = metaDal.createHost({ type: "local", label: "local" }).id;
	for (const fn of Object.values(manager)) fn.mockReset();
	server = Fastify({ logger: false });
	registerHostConnectionRoutes(server, metaDal, manager);
	await server.ready();
});

afterEach(async () => {
	await server.close();
	dbs.close();
});

function post(action: string, hostId: string, payload?: unknown) {
	return server.inject({
		method: "POST",
		url: `/api/hosts/${hostId}/${action}`,
		...(payload !== undefined && { payload: payload as object }),
	});
}

describe("readStopKeepingBody", () => {
	it("reads each consent on its own: this hub's terminals, other hubs', the uploads (#833)", () => {
		const none = { endTerminals: false, force: false, stopTransfers: false };
		expect(readStopKeepingBody(undefined)).toEqual(none);
		expect(readStopKeepingBody({})).toEqual(none);
		expect(readStopKeepingBody({ stop_transfers: true })).toEqual({ ...none, stopTransfers: true });
		expect(readStopKeepingBody({ end_terminals: true, force: true })).toEqual({
			endTerminals: true,
			force: true,
			stopTransfers: false,
		});
		for (const body of [{ stop_transfers: "yes" }, { force: 1 }, [], "x"]) {
			expect(readStopKeepingBody(body)).toHaveProperty("error");
		}
	});
});

describe("POST /api/hosts/:id/connect|reconnect|disconnect (#648)", () => {
	it.each(["connect", "reconnect", "disconnect"])(
		"%s reads its body through readHostConnectionBody: refused, 400; accepted, it reaches the hub",
		async (action) => {
			const refused = await post(action, sshHostId, { force: "yes" });
			expect(refused.statusCode).toBe(400);
			expect(refused.json()).toEqual({
				error: { code: "VALIDATION_ERROR", message: "force must be true or false." },
			});
			expect(Object.values(manager).some((fn) => fn.mock.calls.length > 0)).toBe(false);

			for (const fn of [manager.connectHost, manager.reconnectHost, manager.disconnectHost]) {
				fn.mockReturnValue({ kind: "disconnected", ended: 0 });
			}
			const accepted = await post(action, sshHostId, { force: true, client_id: WINDOW_ID });
			expect(accepted.statusCode).toBe(200);
			const called = {
				connect: manager.connectHost,
				reconnect: manager.reconnectHost,
				disconnect: manager.disconnectHost,
			}[action];
			expect(called?.mock.calls).toEqual([
				[
					sshHostId,
					{
						connect: { clientId: WINDOW_ID, recoverDaemon: true },
						reconnect: { force: true, clientId: WINDOW_ID, recoverDaemon: true },
						disconnect: { force: true },
					}[action],
				],
			]);
		},
	);

	it.each(["connect", "reconnect", "disconnect"])(
		"%s refuses a host it has never heard of",
		async (action) => {
			const res = await post(action, "01HZZZZZZZZZZZZZZZZZZZZZZZ");
			expect(res.statusCode).toBe(404);
			expect(res.json()).toEqual({ error: { code: "NOT_FOUND", message: "Host not found" } });
		},
	);

	it("answers 202 while connecting, the terminals a reconnect ended with it", async () => {
		manager.reconnectHost.mockReturnValue({
			kind: "connecting",
			ended: 2,
			done: Promise.resolve(true),
		});
		const res = await post("reconnect", sshHostId, { force: true });
		expect(res.statusCode).toBe(202);
		expect(res.json()).toEqual({ status: "connecting", ended: 2 });
	});

	it("answers 200 for a host connected already", async () => {
		manager.connectHost.mockReturnValue({ kind: "connected" });
		const res = await post("connect", sshHostId);
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ status: "connected" });
	});

	it("answers 409 with how many terminals would end, when not told to end them", async () => {
		manager.disconnectHost.mockReturnValue({ kind: "terminals-would-end", terminals: 3 });
		const res = await post("disconnect", sshHostId);
		expect(res.statusCode).toBe(409);
		expect(res.json()).toEqual({
			error: {
				code: "TERMINALS_WOULD_END",
				message: "3 terminals on this host would end. Send force: true to end them.",
				terminals: 3,
			},
		});
	});

	it("answers 409 with how many uploads would stop, alone or beside the terminals (#833)", async () => {
		manager.disconnectHost.mockReturnValue({ kind: "transfers-would-stop", transfers: 2 });
		const alone = await post("disconnect", sshHostId);
		expect(alone.statusCode).toBe(409);
		expect(alone.json()).toEqual({
			error: {
				code: "TRANSFERS_WOULD_STOP",
				message:
					"2 uploads to this host would stop. Send force: true to stop them; a retry resumes them.",
				transfers: 2,
			},
		});
		manager.disconnectHost.mockReturnValue({
			kind: "terminals-would-end",
			terminals: 1,
			transfers: 1,
		});
		const both = await post("disconnect", sshHostId);
		expect(both.json()).toEqual({
			error: {
				code: "TERMINALS_WOULD_END",
				message:
					"1 terminal on this host would end, and 1 upload to it would stop. Send force: true to go on.",
				terminals: 1,
				transfers: 1,
			},
		});
	});

	it("names downloads apart from uploads (#840)", async () => {
		manager.disconnectHost.mockReturnValue({
			kind: "transfers-would-stop",
			transfers: 1,
			downloads: 1,
		});
		const alone = await post("disconnect", sshHostId);
		expect(alone.json()).toEqual({
			error: {
				code: "TRANSFERS_WOULD_STOP",
				message: "1 download on this host would stop. Send force: true to stop them.",
				transfers: 1,
				downloads: 1,
			},
		});
		manager.disconnectHost.mockReturnValue({
			kind: "terminals-would-end",
			terminals: 1,
			transfers: 3,
			downloads: 2,
		});
		const both = await post("disconnect", sshHostId);
		expect(both.json()).toEqual({
			error: {
				code: "TERMINALS_WOULD_END",
				message:
					"1 terminal on this host would end, and 1 upload and 2 downloads on it would stop. Send force: true to go on.",
				terminals: 1,
				transfers: 3,
				downloads: 2,
			},
		});
	});

	it("answers 400 for the local host, which has no connection to act on", async () => {
		manager.connectHost.mockReturnValue({ kind: "not-ssh" });
		const res = await post("connect", localHostId);
		expect(res.statusCode).toBe(400);
		expect(res.json()).toMatchObject({ error: { code: "NOT_SSH_HOST" } });
	});

	it("answers 409 while the hub quits", async () => {
		manager.disconnectHost.mockReturnValue({ kind: "quitting" });
		const res = await post("disconnect", sshHostId);
		expect(res.statusCode).toBe(409);
		expect(res.json()).toMatchObject({ error: { code: "HUB_QUITTING" } });
	});
});

it("refuses a malformed resume_terminal option before connecting", async () => {
	const response = await post("connect", sshHostId, { resume_terminal: "true" });
	expect(response.statusCode).toBe(400);
	expect(response.json()).toEqual({
		error: { code: "VALIDATION_ERROR", message: "resume_terminal must be true or false." },
	});
	expect(manager.connectHost).not.toHaveBeenCalled();
});

describe("connect's daemon_only (#701)", () => {
	it("is read as a boolean or nothing by connect alone", () => {
		expect(readDaemonOnly(undefined)).toBe(false);
		expect(readDaemonOnly({})).toBe(false);
		expect(readDaemonOnly({ daemon_only: true })).toBe(true);
		expect(readDaemonOnly({ daemon_only: false })).toBe(false);
		for (const daemonOnly of ["true", 1, null]) {
			expect(readDaemonOnly({ daemon_only: daemonOnly })).toEqual({
				error: "daemon_only must be true or false.",
			});
		}
	});

	it("refuses a connect whose daemon_only is not a boolean, and asks the hub nothing", async () => {
		const response = await post("connect", sshHostId, { daemon_only: "x" });
		expect(response.statusCode).toBe(400);
		expect(manager.connectHost).not.toHaveBeenCalled();
	});

	it("passes daemon_only true to the hub, and false as a plain connect", async () => {
		manager.connectHost.mockReturnValue({ kind: "connected" });
		await post("connect", sshHostId, { daemon_only: true, client_id: WINDOW_ID });
		expect(manager.connectHost).toHaveBeenLastCalledWith(
			sshHostId,
			expect.objectContaining({ daemonOnly: true, clientId: WINDOW_ID }),
		);
		await post("connect", sshHostId, { daemon_only: false, client_id: WINDOW_ID });
		expect(manager.connectHost).toHaveBeenLastCalledWith(sshHostId, {
			clientId: WINDOW_ID,
			recoverDaemon: true,
		});
	});

	it.each(["reconnect", "disconnect"])(
		"%s ignores daemon_only as anything else",
		async (action) => {
			const act = action === "reconnect" ? manager.reconnectHost : manager.disconnectHost;
			act.mockReturnValue({ kind: "disconnected", ended: 0 });
			const response = await post(action, sshHostId, { daemon_only: "x" });
			expect(response.statusCode).toBe(200);
			expect(act).toHaveBeenCalled();
		},
	);

	it("answers 409 for an OS no daemon is reached on, and for a host connected without its daemon", async () => {
		manager.connectHost.mockReturnValue({ kind: "daemon-not-possible" });
		const notPossible = await post("connect", sshHostId, { daemon_only: true });
		expect(notPossible.statusCode).toBe(409);
		expect(notPossible.json()).toEqual({
			error: {
				code: "DAEMON_NOT_POSSIBLE",
				message: "Lasterm does not know this host's system yet; Connect once first",
			},
		});
		manager.connectHost.mockReturnValue({ kind: "no-daemon-connection" });
		const stdio = await post("connect", sshHostId, { daemon_only: true });
		expect(stdio.statusCode).toBe(409);
		expect(stdio.json()).toMatchObject({ error: { code: "NO_DAEMON_CONNECTION" } });
	});
});

describe("connect's daemon_only, once Yes is stored (#701)", () => {
	it("announces HOSTS_CHANGED for the hosts when the hub says it stored Yes", async () => {
		const announce = vi.fn();
		const own = Fastify({ logger: false });
		registerHostConnectionRoutes(own, new MetaDAL(dbs.meta), manager, announce);
		await own.ready();
		try {
			manager.connectHost.mockReturnValue({
				kind: "connecting",
				ended: 0,
				done: Promise.resolve(true),
			});
			await own.inject({
				method: "POST",
				url: `/api/hosts/${sshHostId}/connect`,
				payload: { daemon_only: true },
			});
			const options = manager.connectHost.mock.calls.at(-1)?.[1] as
				| { onHostStored?: () => void }
				| undefined;
			expect(announce).not.toHaveBeenCalled();
			options?.onHostStored?.();
			expect(announce).toHaveBeenCalledWith("hosts");
		} finally {
			await own.close();
		}
	});
});

describe("a connect that meets another being made (#701)", () => {
	it("answers 409 HOST_BUSY saying a connection is being made", async () => {
		manager.connectHost.mockReturnValue({ kind: "connecting-already" });
		const response = await post("connect", sshHostId, { daemon_only: true });
		expect(response.statusCode).toBe(409);
		expect(response.json()).toEqual({
			error: { code: "HOST_BUSY", message: "A connection to this host is being made." },
		});
	});
});
