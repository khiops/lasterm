import type { FastifyInstance, FastifyRequest } from "fastify";
import {
	type AccessField,
	accessFileProblem,
	judgeAccessAddress,
	judgeAccessEnabled,
	judgeAccessPort,
} from "../access-settings.js";
import type { ConfigResolver } from "../config.js";
import { isRemoteRequest, type RemoteAccess } from "../remote-access.js";

/** What a `PUT /api/access` writes: turning off changes neither the address nor the port. */
export type AccessUpdate =
	| { readonly enabled: false }
	| { readonly enabled: true; readonly address: string; readonly port: number };

/** Judge the body of a `PUT /api/access`: what to write, or the first setting refused. */
export function judgeAccessUpdate(
	body: unknown,
):
	| { readonly ok: true; readonly update: AccessUpdate }
	| { readonly ok: false; readonly field: AccessField; readonly message: string } {
	const given = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
	const enabled = judgeAccessEnabled(given.enabled);
	if (!enabled.ok) return { ok: false, field: "enabled", message: enabled.message };
	if (!enabled.value) return { ok: true, update: { enabled: false } };
	const address = judgeAccessAddress(given.address);
	if (!address.ok) return { ok: false, field: "address", message: address.message };
	const port = judgeAccessPort(given.port);
	if (!port.ok) return { ok: false, field: "port", message: port.message };
	return { ok: true, update: { enabled: true, address: address.value, port: port.value } };
}

/**
 * The remote access's settings and state (#96). The change is refused through the remote access
 * itself, before any credential is looked at, by the hook in server.ts.
 */
export function registerAccessRoutes(
	server: FastifyInstance,
	deps: {
		readonly access: RemoteAccess;
		readonly config: ConfigResolver;
		readonly configDir: string;
	},
): void {
	const { access, config, configDir } = deps;
	const describe = async (request: FastifyRequest) => ({
		...(await access.describe()),
		may_change: !isRemoteRequest(request),
	});

	server.get("/api/access", describe);

	server.put("/api/access", async (request, reply) => {
		const judged = judgeAccessUpdate(request.body);
		if (!judged.ok) {
			const { field, message } = judged;
			return reply.code(400).send({ error: "INVALID_ACCESS", field, message });
		}
		const problem = accessFileProblem(configDir);
		if (problem !== null) {
			return reply.code(409).send({ error: "CONFIG_FILE_DAMAGED", message: problem });
		}
		// Written and read again in one go, so that the changes apply in the order they were written.
		config.saveAccess(judged.update);
		await access.reload();
		return describe(request);
	});
}
