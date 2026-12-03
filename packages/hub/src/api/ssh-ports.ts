import { isIP } from "node:net";
import type { SshPortInput } from "@lasterm/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { type SshPortForwarding, SshPortHostError } from "../session/ssh-port-forwarding.js";
import type { MetaDAL } from "../storage/meta.js";
import { SshPortClaimed } from "../storage/ssh-ports-dal.js";

type Params = { id: string; ruleId: string };
const inputFields = new Set(["local_port", "remote_host", "remote_port", "enabled"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isRemoteHost(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 254 || value.includes("%")) return false;
	if (isIP(value) !== 0) return true;
	const hostname = value.endsWith(".") ? value.slice(0, -1) : value;
	return (
		hostname.length <= 253 &&
		hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
	);
}

function readInput(body: unknown, create: boolean): Partial<SshPortInput> | undefined {
	if (!isRecord(body)) return undefined;
	const fields = Object.keys(body);
	if (fields.length === 0 || (create && fields.length !== 4)) return undefined;
	if (fields.some((key) => !inputFields.has(key))) return undefined;
	if ("local_port" in body && !isPort(body.local_port)) return undefined;
	if ("remote_port" in body && !isPort(body.remote_port)) return undefined;
	if ("remote_host" in body && !isRemoteHost(body.remote_host)) return undefined;
	if ("enabled" in body && typeof body.enabled !== "boolean") return undefined;
	return body as Partial<SshPortInput>;
}

function badRequest(reply: FastifyReply, message: string): FastifyReply {
	return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message } });
}

export function registerSshPortRoutes(
	server: FastifyInstance,
	meta: MetaDAL,
	ports: SshPortForwarding,
): void {
	const root = "/api/hosts/:id/ssh-ports";
	const detail = `${root}/:ruleId`;
	async function handle(
		reply: FastifyReply,
		id: string,
		action: () => FastifyReply | Promise<FastifyReply>,
	): Promise<FastifyReply> {
		try {
			const host = meta.getHost(id);
			if (!host) throw new SshPortHostError(404);
			if (host.type !== "ssh") throw new SshPortHostError(409);
			return await action();
		} catch (error) {
			if (error instanceof SshPortHostError) {
				const code = error.status === 404 ? "NOT_FOUND" : "NOT_SSH_HOST";
				return reply.code(error.status).send({ error: { code, message: error.message } });
			}
			if (error instanceof SshPortClaimed) {
				return reply
					.code(409)
					.send({ error: { code: "SSH_PORT_CLAIMED", message: error.message } });
			}
			throw error;
		}
	}

	server.get<{ Params: Params }>(root, (request, reply) =>
		handle(reply, request.params.id, () => reply.send(ports.list(request.params.id))),
	);
	server.post<{ Params: Params; Body: unknown }>(root, (request, reply) =>
		handle(reply, request.params.id, () => {
			const input = readInput(request.body, true);
			if (!input) return badRequest(reply, "Enter a destination and valid TCP ports.");
			return reply.code(201).send(ports.create(request.params.id, input as SshPortInput));
		}),
	);
	server.patch<{ Params: Params; Body: unknown }>(detail, (request, reply) =>
		handle(reply, request.params.id, () => {
			const input = readInput(request.body, false);
			if (!input) return badRequest(reply, "Enter valid SSH port changes.");
			return reply.send(ports.update(request.params.id, request.params.ruleId, input));
		}),
	);
	server.delete<{ Params: Params }>(detail, (request, reply) =>
		handle(reply, request.params.id, () => {
			ports.remove(request.params.id, request.params.ruleId);
			return reply.code(204).send();
		}),
	);
	server.post<{ Params: Params; Body: unknown }>(`${detail}/test`, (request, reply) =>
		handle(reply, request.params.id, async () => {
			const body = request.body;
			if (body !== undefined && (!isRecord(body) || Object.keys(body).length > 0)) {
				return badRequest(reply, "Test uses the rule's saved destination.");
			}
			return reply.send(await ports.test(request.params.id, request.params.ruleId));
		}),
	);
}
