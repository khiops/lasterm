import { isPlainObject, toSnakeCase } from "@lasterm/shared";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type LogDetail, type LoggingState, UnknownMachineError } from "../logging/log-detail.js";

const INVALID_BODY = {
	error: {
		code: "VALIDATION_ERROR",
		message: 'body must be exactly {"on": true} or {"on": false}',
	},
} as const;

/** What the body asks, or null: nothing is guessed for a missing or odd value. */
function readSwitch(body: unknown): boolean | null {
	if (!isPlainObject(body) || Object.keys(body).length !== 1) return null;
	return typeof body.on === "boolean" ? body.on : null;
}

/**
 * Detailed logging, per machine (#1339, PROTOCOL.md § 6). Any client that may open
 * a terminal may switch it: a narrower rule here would protect nothing.
 */
export function registerLoggingRoutes(server: FastifyInstance, logDetail: LogDetail): void {
	const change = (
		reply: FastifyReply,
		body: unknown,
		apply: (on: boolean) => LoggingState,
	): unknown => {
		const on = readSwitch(body);
		if (on === null) return reply.code(400).send(INVALID_BODY);
		try {
			return toSnakeCase(apply(on));
		} catch (error) {
			if (error instanceof UnknownMachineError) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: error.message } });
			}
			// Nothing was switched. config.toml's content is never in the message.
			server.log.error({ err: error }, "detailed logging not switched");
			return reply.code(500).send({
				error: {
					code: "LOGGING_NOT_CHANGED",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	};

	/** An empty body, or one that is not JSON, never reaches the handler. */
	const errorHandler = (error: FastifyError, _request: FastifyRequest, reply: FastifyReply) => {
		if (error.statusCode === 400) return reply.code(400).send(INVALID_BODY);
		throw error;
	};

	// GET /api/logging
	server.get("/api/logging", async () => toSnakeCase(logDetail.state()));

	// PUT /api/logging: every machine
	server.put("/api/logging", { errorHandler }, async (request, reply) =>
		change(reply, request.body, (on) => logDetail.switchAll(on)),
	);

	// PUT /api/logging/machines/:machineId: `local`, or a remote host's id
	server.put<{ Params: { machineId: string } }>(
		"/api/logging/machines/:machineId",
		{ errorHandler },
		async (request, reply) =>
			change(reply, request.body, (on) => logDetail.switchMachine(request.params.machineId, on)),
	);
}
