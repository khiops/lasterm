import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { DownloadTickets } from "../files/download-tickets.js";
import type { ArchiveReader, HostFilesService } from "../files/host-files-service.js";
import { bearerHashOf } from "../rest-bearer.js";
import {
	type ArchivePlan,
	archiveStream,
	HostLost,
	PlanRefused,
	readPlan,
} from "../transfers/archive.js";
import { answerFailure, contentDisposition, refuse } from "./file-content.js";

/**
 * Several files and folders of a host as one ZIP, for a browser (#840,
 * PROTOCOL.md § 6): `POST /api/hosts/:hostId/files/archive-ticket` takes the
 * plan, and the ticket it gives is the only way to `GET
 * /api/hosts/:hostId/files/archive`.
 *
 * A host that cannot be reached when the archive is asked for is a refusal. One
 * lost later, at its first file included, ends the connection: a chunked answer
 * that ends normally is a whole archive.
 *
 * Neither a path, a name nor a ticket is logged, a body that does not parse
 * included: its error quotes it.
 */

/** The largest plan. */
export const MAX_PLAN_BYTES = 64 * 1024 * 1024;

export interface FileArchiveDeps {
	readonly files: Pick<HostFilesService, "archiveReader" | "hostOf">;
	readonly tickets: DownloadTickets;
	/** Count an open download on a host until the returned function is called. */
	responseOpen(hostId: string): () => void;
	/** Keep the hub from letting go of a host while a response from it is being opened. */
	responseOpening(hostId: string): () => void;
}

export function registerFileArchiveRoutes(server: FastifyInstance, deps: FileArchiveDeps): void {
	server.post<{ Params: { hostId: string } }>(
		"/api/hosts/:hostId/files/archive-ticket",
		{
			bodyLimit: MAX_PLAN_BYTES,
			// Only what reading the body throws: the handler answers its own failures.
			errorHandler: (error, request, reply) => {
				const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
				if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
					return refuse(reply, 413, "PLAN_TOO_LARGE", "The plan is over 64 MiB");
				}
				if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
					return refuse(reply, 400, "INVALID_PLAN", "The plan must be JSON");
				}
				return answerFailure(request, reply, error);
			},
		},
		async (request, reply) => {
			const { hostId } = request.params;
			try {
				deps.files.hostOf({ hostId });
				const plan = readPlan(request.body);
				// What the browser's download manager would only say as a failure.
				await deps.files.archiveReader(hostId);
				const issued = deps.tickets.issueArchive(request.authTokenId ?? "local", {
					hostId,
					payload: plan,
					tokenHash: bearerHashOf(request),
				});
				if (issued === null) {
					return refuse(
						reply,
						429,
						"TOO_MANY_ARCHIVES",
						"Too many archives are being downloaded already",
					);
				}
				return reply
					.code(200)
					.header("Cache-Control", "no-store")
					.send({ ticket: issued.ticket, expires_in: issued.expiresIn });
			} catch (error) {
				if (error instanceof PlanRefused) {
					return refuse(
						reply,
						error.code === "TOO_MANY_ITEMS" ? 413 : 400,
						error.code,
						error.message,
					);
				}
				return answerFailure(request, reply, error);
			}
		},
	);

	server.get<{ Params: { hostId: string } }>(
		"/api/hosts/:hostId/files/archive",
		{ exposeHeadRoute: false },
		async (request, reply) => {
			const grant = request.downloadGrant ?? null;
			if (grant === null || grant.kind !== "archive") {
				return refuse(reply, 401, "TICKET_INVALID", "The download ticket is not valid");
			}
			const { hostId } = grant;
			const plan = grant.payload as ArchivePlan;
			const left = new AbortController();
			let release = (): void => {};
			const finish = (): void => {
				left.abort();
				release();
				grant.release();
			};
			reply.raw.once("close", finish);
			// A client that left before the listener: nothing else would say so.
			if (reply.raw.destroyed) {
				finish();
				return reply;
			}
			let reader: ArchiveReader;
			let endOpening = (): void => {};
			try {
				endOpening = deps.responseOpening(hostId);
				reader = await deps.files.archiveReader(hostId);
				if (left.signal.aborted) return reply;
				release = deps.responseOpen(hostId);
			} catch (error) {
				return answerFailure(request, reply, error);
			} finally {
				endOpening();
			}
			async function* archive(): AsyncGenerator<Buffer> {
				try {
					yield* archiveStream(plan, reader, left.signal);
				} catch (error) {
					if (left.signal.aborted || reply.raw.destroyed) return;
					request.log.warn(
						{ reason: error instanceof HostLost ? error.message : (error as Error)?.name },
						"files: an archive was cut",
					);
					// Before the last chunk, so that the client sees a failure.
					reply.raw.destroy();
				}
			}
			return reply
				.code(200)
				.header("Cache-Control", "no-store")
				.header("X-Content-Type-Options", "nosniff")
				.header("Content-Type", "application/zip")
				.header("Content-Disposition", contentDisposition(plan.name))
				.send(Readable.from(archive(), { objectMode: false }));
		},
	);
}
