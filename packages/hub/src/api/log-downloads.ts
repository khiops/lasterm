import { Readable } from "node:stream";
import { ErrorCode, type Host } from "@lasterm/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DownloadTickets } from "../files/download-tickets.js";
import { ExportFailure, exportedFiles } from "../log-download/agent-export.js";
import { detailAbout, hubComputerFiles, startingWith } from "../log-download/log-files.js";
import { type ArchiveFile, zipStream } from "../log-download/zip-stream.js";
import { LOCAL_MACHINE } from "../logging/detail-recorder.js";
import { bearerHashOf } from "../rest-bearer.js";
import type { SshAgent } from "../session/ssh-agent.js";
import { contentDisposition } from "./file-content.js";

/**
 * The logs of a machine as one ZIP (#1339, PROTOCOL.md § 6): `GET
 * /api/logs/machines/:machineId/content`, for any authenticated client, or for a
 * browser's ordinary download through a ticket made by `POST …/ticket`.
 *
 * A remote host's archive holds what the agent program on that host gives of its
 * own files, then the hub's lines about that host. It goes through the hub as it
 * comes, held back by a slow client, and is never kept here.
 *
 * Until the archive has begun, a failure is a refusal. After, it ends the
 * connection: a chunked response that ends normally is a whole archive.
 */

export interface LogDownloadDeps {
	/** The hub's own logs folder. */
	readonly logsDir: string;
	readonly tickets: DownloadTickets;
	host(id: string): Host | null;
	/** The connection in force to a host. */
	sshAgent(hostId: string): SshAgent | null;
	/** The hash this hub keeps of the agent on a host. */
	agentSha256(hostId: string): string | null;
	/** Count an open download on a host until the returned function is called. */
	responseOpen(hostId: string): () => void;
}

const REFUSALS = {
	HOST_NOT_FOUND: { status: 404, message: "Host not found" },
	HOST_NOT_CONNECTED: { status: 409, message: "The host is not connected" },
	AGENT_TOO_OLD: {
		status: 409,
		message: "The agent installed on this host is too old to give its logs",
	},
	NO_LOGS: { status: 404, message: "There are no logs yet" },
	LOGS_UNREADABLE: { status: 502, message: "The logs could not be read" },
} as const;

type Refusal = keyof typeof REFUSALS;

function refuse(reply: FastifyReply, code: Refusal): FastifyReply {
	const { status, message } = REFUSALS[code];
	return reply
		.code(status)
		.header("Cache-Control", "no-store")
		.header("Content-Type", "application/json; charset=utf-8")
		.send({ error: { code: ErrorCode[code], message } });
}

/** Why it failed, for the hub's own log: its words, or a system error's code. Never the host's. */
function reason(error: unknown): string {
	if (error instanceof ExportFailure) return error.message;
	const { code, name } = error as NodeJS.ErrnoException;
	return code ?? name ?? "unknown";
}

/** `lasterm-logs-<machine>-<day>.zip`, on this computer's calendar. */
export function archiveName(machine: string, now: Date): string {
	const name = machine.replace(/[<>:"/\\|?*\p{Cc}\p{Cs}]/gu, "_");
	const two = (value: number): string => String(value).padStart(2, "0");
	const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
	return `lasterm-logs-${name}-${day}.zip`;
}

/** The files of an archive, begun: its first one is known to be there. */
interface Begun {
	readonly name: string;
	readonly files: AsyncGenerator<ArchiveFile>;
}

export function registerLogDownloadRoutes(server: FastifyInstance, deps: LogDownloadDeps): void {
	/**
	 * What a host has to give. The connection, its folder and the program are
	 * those in force now: one that replaces it meanwhile changes nothing here.
	 */
	async function* hostFiles(
		host: Host,
		agent: SshAgent,
		signal: AbortSignal,
	): AsyncGenerator<ArchiveFile> {
		const client = agent.sshConnection;
		const lost = (): boolean => client === null || agent.sshConnection !== client;
		if (client === null) throw new ExportFailure("HOST_NOT_CONNECTED", "not connected");
		let command: string | null = null;
		try {
			command = await agent.logExportCommand(client, deps.agentSha256(host.id));
		} catch {
			// Said below, as no program.
		}
		if (command === null) {
			if (lost()) throw new ExportFailure("HOST_NOT_CONNECTED", "The connection was lost");
			throw new ExportFailure("LOGS_UNREADABLE", "this host has no agent the hub may run");
		}
		yield* exportedFiles(client, command, lost, signal);
		yield* detailAbout(deps.logsDir, host.id, signal);
	}

	/**
	 * Begin the archive of `machineId`, or say why there is none. The files it
	 * opens and the program it runs last until its end or until `signal`, read or
	 * not; a check of which program to run ends by itself.
	 */
	const begin = async (machineId: string, signal: AbortSignal): Promise<Begun | Refusal> => {
		let label = "this-computer";
		let files: AsyncGenerator<ArchiveFile>;
		if (machineId === LOCAL_MACHINE) {
			files = hubComputerFiles(deps.logsDir, signal);
		} else {
			const host = deps.host(machineId);
			if (host?.type !== "ssh") return "HOST_NOT_FOUND";
			const agent = deps.sshAgent(host.id);
			if (agent === null) return "HOST_NOT_CONNECTED";
			label = host.label;
			files = hostFiles(host, agent, signal);
		}
		const first = await files.next();
		if (first.done === true) return "NO_LOGS";
		return { name: archiveName(label, new Date()), files: startingWith(first.value, files) };
	};

	const failed = (request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply => {
		const code = error instanceof ExportFailure ? error.code : "LOGS_UNREADABLE";
		// Nobody hears an answer once the client left, and nothing failed.
		if (code === "LOGS_UNREADABLE" && !reply.raw.destroyed) {
			request.log.warn({ reason: reason(error) }, "logs: a machine's logs could not be read");
		}
		return refuse(reply, code);
	};

	server.post<{ Params: { machineId: string } }>(
		"/api/logs/machines/:machineId/ticket",
		async (request, reply) => {
			const { machineId } = request.params;
			const left = new AbortController();
			const leave = (): void => left.abort();
			reply.raw.once("close", leave);
			try {
				const begun = await begin(machineId, left.signal);
				if (typeof begun === "string") return refuse(reply, begun);
				const { ticket, expiresIn } = deps.tickets.issue(request.authTokenId ?? "local", {
					kind: "logs",
					hostId: machineId,
					payload: null,
					tokenHash: bearerHashOf(request),
				});
				return reply
					.code(200)
					.header("Cache-Control", "no-store")
					.send({ ticket, expires_in: expiresIn, name: begun.name });
			} catch (error) {
				return failed(request, reply, error);
			} finally {
				// Whatever it began is over: its files close, a program still writing ends.
				reply.raw.off("close", leave);
				left.abort();
			}
		},
	);

	server.get<{ Params: { machineId: string } }>(
		"/api/logs/machines/:machineId/content",
		// Nothing says what an archive would hold without making it.
		{ exposeHeadRoute: false },
		async (request, reply) => {
			const { machineId } = request.params;
			const left = new AbortController();
			let release = (): void => {};
			const finish = (): void => {
				release();
				left.abort();
			};
			reply.raw.once("close", finish);
			let begun: Begun | Refusal;
			try {
				if (machineId !== LOCAL_MACHINE && deps.host(machineId)?.type === "ssh") {
					release = deps.responseOpen(machineId);
				}
				// A client that left before the listener: nothing else would say so.
				if (reply.raw.destroyed) finish();
				begun = await begin(machineId, left.signal);
			} catch (error) {
				finish();
				return failed(request, reply, error);
			}
			if (typeof begun === "string") {
				finish();
				return refuse(reply, begun);
			}
			const { name, files } = begun;
			async function* archive(): AsyncGenerator<Buffer> {
				try {
					yield* zipStream(files);
				} catch (error) {
					if (reply.raw.destroyed) return;
					request.log.warn({ reason: reason(error) }, "logs: a download was cut");
					// Before the last chunk, so that the client sees a failure.
					reply.raw.destroy();
				}
			}
			return reply
				.code(200)
				.header("Cache-Control", "no-store")
				.header("X-Content-Type-Options", "nosniff")
				.header("Content-Type", "application/zip")
				.header("Content-Disposition", contentDisposition(name))
				.send(Readable.from(archive(), { objectMode: false }));
		},
	);
}
