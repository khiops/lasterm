import { ErrorCode, type HostConnectionResponse, isValidUlid, toSnakeCase } from "@lasterm/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { HostConnectionOutcome, SessionManager } from "../session/session-manager.js";
import type { MetaDAL } from "../storage/meta.js";
import type { AnnounceHostsChange } from "./hosts-changed.js";
import { registerSshPortRoutes } from "./ssh-ports.js";

/** What a connect, reconnect or disconnect request asks for (#648). */
export interface HostConnectionRequest {
	/** End the terminals the connection runs, the person having been told how many. */
	readonly force: boolean;
	/** The window whose questions these are: the id AUTH_OK gave it. */
	readonly clientId?: string;
	readonly migrationClientId?: string;
}

/**
 * Read the body of a connect, reconnect or disconnect request.
 *
 * `force` is a boolean or nothing: a truthy string read as "yes, end them"
 * is not a guess to make about someone's terminals. `client_id` is a window's
 * id, a ULID, or nothing. Anything else in the body is ignored, and connect
 * ignores `force`: it closes nothing.
 */
export function readHostConnectionBody(
	body: unknown,
): HostConnectionRequest | { readonly error: string } {
	if (body === undefined || body === null) return { force: false };
	if (typeof body !== "object" || Array.isArray(body)) {
		return { error: "The body must be a JSON object." };
	}
	const { force, client_id: clientId } = body as { force?: unknown; client_id?: unknown };
	if (force !== undefined && typeof force !== "boolean") {
		return { error: "force must be true or false." };
	}
	if (clientId !== undefined && !isValidUlid(clientId)) {
		return { error: "client_id must be the id AUTH_OK gave this window." };
	}
	return { force: force === true, ...(clientId !== undefined && { clientId }) };
}

/**
 * Read connect's `daemon_only` (#701): a boolean or nothing. Reconnect and
 * disconnect do not read it, and ignore it as anything else in their body.
 */
export function readDaemonOnly(body: unknown): boolean | { readonly error: string } {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
	const daemonOnly = (body as { daemon_only?: unknown }).daemon_only;
	if (daemonOnly === undefined) return false;
	if (typeof daemonOnly !== "boolean") return { error: "daemon_only must be true or false." };
	return daemonOnly;
}

/** "3 terminals", "1 terminal". */
export function terminalsText(count: number): string {
	return count === 1 ? "1 terminal" : `${count} terminals`;
}

/** "2 uploads", "1 upload". */
export function uploadsText(count: number): string {
	return count === 1 ? "1 upload" : `${count} uploads`;
}

/** "1 upload", "2 downloads", "1 upload and 2 downloads" (#840). */
export function transfersText(uploads: number, downloads: number): string {
	const words: string[] = [];
	if (uploads > 0 || downloads === 0) words.push(uploadsText(uploads));
	if (downloads > 0) words.push(downloads === 1 ? "1 download" : `${downloads} downloads`);
	return words.join(" and ");
}

/**
 * How to go on when transfers would stop: `force` stops them; a retry resumes
 * uploads, while a stopped download is started again (#840 records none yet).
 */
export function stopAdvice(force: string, uploads: number, downloads: number): string {
	if (downloads === 0) return `Send ${force} to stop them; a retry resumes them.`;
	if (uploads === 0) return `Send ${force} to stop them.`;
	return `Send ${force} to stop them; a retry resumes the uploads.`;
}

/** Say what came of it, in the shapes PROTOCOL.md § 6 gives. */
function answer(reply: FastifyReply, outcome: HostConnectionOutcome): FastifyReply {
	switch (outcome.kind) {
		case "busy":
			return reply.code(409).send({
				error: { code: "HOST_BUSY", message: "This host's agent is being stopped." },
			});
		case "not-ssh":
			return reply.code(400).send({
				error: {
					code: ErrorCode.NOT_SSH_HOST,
					message: "The local host has no connection to connect or close.",
				},
			});
		case "quitting":
			return reply.code(409).send({
				error: { code: "HUB_QUITTING", message: "The hub is quitting." },
			});
		case "connecting-already":
			return reply.code(409).send({
				error: { code: "HOST_BUSY", message: "A connection to this host is being made." },
			});
		case "daemon-not-possible":
			return reply.code(409).send({
				error: {
					code: ErrorCode.DAEMON_NOT_POSSIBLE,
					message: "Lasterm does not know this host's system yet; Connect once first",
				},
			});
		case "no-daemon-connection":
			return reply.code(409).send({
				error: {
					code: ErrorCode.NO_DAEMON_CONNECTION,
					message: "This host is connected without its daemon. Disconnect it first.",
				},
			});
		case "terminals-would-end":
			return reply.code(409).send({
				error: {
					code: ErrorCode.TERMINALS_WOULD_END,
					message:
						outcome.transfers === undefined
							? `${terminalsText(outcome.terminals)} on this host would end. Send force: true to end them.`
							: `${terminalsText(outcome.terminals)} on this host would end, and ${transfersText(outcome.transfers - (outcome.downloads ?? 0), outcome.downloads ?? 0)} ${outcome.downloads ? "on" : "to"} it would stop. Send force: true to go on.`,
					terminals: outcome.terminals,
					...(outcome.transfers !== undefined && { transfers: outcome.transfers }),
					...(outcome.downloads !== undefined && { downloads: outcome.downloads }),
				},
			});
		case "transfers-would-stop":
			return reply.code(409).send({
				error: {
					code: ErrorCode.TRANSFERS_WOULD_STOP,
					message: `${transfersText(outcome.transfers - (outcome.downloads ?? 0), outcome.downloads ?? 0)} ${outcome.downloads ? "on" : "to"} this host would stop. ${stopAdvice("force: true", outcome.transfers - (outcome.downloads ?? 0), outcome.downloads ?? 0)}`,
					transfers: outcome.transfers,
					...(outcome.downloads !== undefined && { downloads: outcome.downloads }),
				},
			});
		case "connected":
			return reply.code(200).send({ status: "connected" } satisfies HostConnectionResponse);
		case "connecting":
			return reply
				.code(202)
				.send({ status: "connecting", ended: outcome.ended } satisfies HostConnectionResponse);
		case "disconnected":
			return reply
				.code(200)
				.send({ status: "disconnected", ended: outcome.ended } satisfies HostConnectionResponse);
	}
}

/**
 * POST /api/hosts/:id/connect, /reconnect and /disconnect: a person's
 * Connect, Reconnect and Disconnect of an SSH host, from its menu (#648).
 * PROTOCOL.md § 6 says what each answers.
 */
export function registerHostConnectionRoutes(
	server: FastifyInstance,
	metaDal: MetaDAL,
	sessionManager: Pick<
		SessionManager,
		"connectHost" | "reconnectHost" | "disconnectHost" | "stopKeepingAgent"
	> &
		Partial<Pick<SessionManager, "sshPorts">>,
	/** Stop keeping an agent stores No on the host: every client hears of it (#783). */
	announce: AnnounceHostsChange = () => {},
	clientToken?: (clientId: string) => string | null | undefined,
): void {
	if (sessionManager.sshPorts) registerSshPortRoutes(server, metaDal, sessionManager.sshPorts);
	server.post<{ Params: { id: string }; Body: unknown }>(
		"/api/hosts/:id/agent/stop-keeping",
		async (request, reply) => {
			if (!metaDal.getHost(request.params.id)) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Host not found" } });
			}
			const body = readStopKeepingBody(request.body);
			if ("error" in body)
				return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: body.error } });
			const outcome = await sessionManager.stopKeepingAgent(request.params.id, body);
			if (outcome.kind === "done") {
				announce("hosts");
				return reply.code(200).send(toSnakeCase(outcome.response));
			}
			return reply.code(outcome.status).send({
				error: {
					code: outcome.code,
					message: outcome.message,
					...(outcome.terminals !== undefined && { terminals: outcome.terminals }),
					...(outcome.transfers !== undefined && { transfers: outcome.transfers }),
					...(outcome.downloads !== undefined && { downloads: outcome.downloads }),
					...(outcome.otherOwnerChannels !== undefined && {
						other_owner_channels: outcome.otherOwnerChannels,
					}),
				},
			});
		},
	);
	const routes: ReadonlyArray<{
		readonly path: string;
		readonly act: (
			hostId: string,
			request: HostConnectionRequest,
			body: unknown,
		) => HostConnectionOutcome | { readonly error: string };
	}> = [
		{
			path: "/api/hosts/:id/connect",
			act: (hostId, request, body) => {
				const daemonOnly = readDaemonOnly(body);
				if (typeof daemonOnly !== "boolean") return daemonOnly;
				const resumeTerminal = (body as { resume_terminal?: unknown } | null)?.resume_terminal;
				if (resumeTerminal !== undefined && typeof resumeTerminal !== "boolean") {
					return { error: "resume_terminal must be true or false." };
				}
				return sessionManager.connectHost(hostId, {
					...(request.clientId !== undefined && { clientId: request.clientId }),
					...(request.migrationClientId !== undefined && {
						migrationClientId: request.migrationClientId,
					}),
					...(resumeTerminal && { resumeTerminal: true }),
					...(!daemonOnly && { recoverDaemon: true }),
					...(sessionManager.sshPorts &&
						!daemonOnly &&
						!resumeTerminal && {
							authorizeSshPorts: true,
						}),
					...(daemonOnly && {
						daemonOnly: true,
						// Yes stored once its daemon answered: every window reads it again.
						onHostStored: () => announce("hosts"),
					}),
				});
			},
		},
		{
			path: "/api/hosts/:id/reconnect",
			act: (hostId, request) =>
				sessionManager.reconnectHost(hostId, { ...request, recoverDaemon: true }),
		},
		{
			path: "/api/hosts/:id/disconnect",
			act: (hostId, request) => sessionManager.disconnectHost(hostId, { force: request.force }),
		},
	];

	for (const route of routes) {
		server.post<{ Params: { id: string }; Body: unknown }>(route.path, async (request, reply) => {
			const host = metaDal.getHost(request.params.id);
			if (!host) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Host not found" } });
			}
			const body = readHostConnectionBody(request.body);
			if ("error" in body) {
				return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: body.error } });
			}
			const socketTokenId = body.clientId === undefined ? undefined : clientToken?.(body.clientId);
			const outcome = route.act(
				host.id,
				socketTokenId !== undefined &&
					socketTokenId === request.authTokenId &&
					body.clientId !== undefined
					? { ...body, migrationClientId: body.clientId }
					: body,
				request.body,
			);
			if ("error" in outcome) {
				return reply
					.code(400)
					.send({ error: { code: "VALIDATION_ERROR", message: outcome.error } });
			}
			return answer(reply, outcome);
		});
	}
}

/**
 * Parse consent for SessionManager.stopKeepingAgent: `end_terminals`, this
 * hub's terminals end; `force`, other hubs' too (#127); `stop_transfers`, the
 * uploads to the host stop (#833). Each its own, since each is told apart.
 */
export function readStopKeepingBody(
	body: unknown,
): { endTerminals: boolean; force: boolean; stopTransfers: boolean } | { error: string } {
	if (body === undefined || body === null) {
		return { endTerminals: false, force: false, stopTransfers: false };
	}
	if (typeof body !== "object" || Array.isArray(body))
		return { error: "The body must be a JSON object." };
	const {
		end_terminals: endTerminals,
		force,
		stop_transfers: stopTransfers,
	} = body as {
		end_terminals?: unknown;
		force?: unknown;
		stop_transfers?: unknown;
	};
	if (endTerminals !== undefined && typeof endTerminals !== "boolean")
		return { error: "end_terminals must be true or false." };
	if (force !== undefined && typeof force !== "boolean")
		return { error: "force must be true or false." };
	if (stopTransfers !== undefined && typeof stopTransfers !== "boolean")
		return { error: "stop_transfers must be true or false." };
	return {
		endTerminals: endTerminals === true,
		force: force === true,
		stopTransfers: stopTransfers === true,
	};
}
