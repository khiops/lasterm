import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasUnrevokedToken, listTokens, PRIMARY_TOKEN_ID, revokeToken } from "../auth.js";
import {
	type TokenDisconnectionOutcome,
	type TokenRevocationOutcome,
	WITHHELD,
} from "../logging/security-log.js";
import { isRemoteRequest } from "../remote-access.js";
import type { Database } from "../storage/sqlite.js";
import type { WsRoutes } from "../ws/ws-handler.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TokenRouteOptions {
	db: Database;
	/** The WebSockets each token authenticated: listed here, and ended by a removal or a disconnection. */
	sockets: Pick<
		WsRoutes,
		"closeSocketsForToken" | "connectionsByToken" | "disconnectSocketsForToken"
	>;
}

interface TokenParams {
	id: string;
}

// ─── Route registration ───────────────────────────────────────────────────────

export function registerTokenRoutes(server: FastifyInstance, opts: TokenRouteOptions): void {
	const { db, sockets } = opts;

	// GET /api/auth/tokens — list all tokens (auth required via global hook)
	server.get("/api/auth/tokens", async (request: FastifyRequest, reply: FastifyReply) => {
		const records = listTokens(db);
		const connections = sockets.connectionsByToken();

		// Never expose token hashes — return safe metadata only
		const tokens = records.map((r) => ({
			id: r.id,
			label: r.label,
			created_at: r.createdAt,
			expires_at: r.expiresAt,
			revoked_at: r.revokedAt,
			swept_at: r.sweptAt,
			last_used_at: r.lastUsedAt,
			windows: connections.get(r.id)?.windows ?? 0,
			connected_since: connections.get(r.id)?.since ?? null,
			current: r.id === request.authTokenId,
			trusted: r.trusted,
		}));

		return reply.code(200).send({ tokens });
	});

	// DELETE /api/auth/tokens/:id — revoke a token by ID (auth required via global hook)
	//
	// Every answer is a security event (SECURITY.md § 7.1), a refusal included:
	// who ended which credential, or tried to (#522).
	server.delete<{ Params: TokenParams }>(
		"/api/auth/tokens/:id",
		async (request: FastifyRequest<{ Params: TokenParams }>, reply: FastifyReply) => {
			const { id } = request.params;
			const record = (outcome: TokenRevocationOutcome) =>
				server.security.tokenRevocation({
					tokenId: id,
					// The credential that asked, attached by the auth hook, which guards
					// every /api/ route: its id, never the token. The log withholds
					// anything that is not a credential id, so an absent one would be
					// written `<withheld>`, never guessed.
					byTokenId: request.authTokenId ?? WITHHELD,
					sourceIp: request.ip,
					outcome,
				});

			// The primary token is auth.json's, and the desktop authenticates with it:
			// revoking its row locked the desktop out of its own hub, and no restart
			// undid it (#515). Replacing auth.json is how it is retired.
			if (id === PRIMARY_TOKEN_ID) {
				record("not_revocable");
				return reply.code(409).send({
					error: {
						code: "PRIMARY_TOKEN_NOT_REVOCABLE",
						message:
							"The primary token cannot be revoked: the desktop uses it to reach this hub. To retire it, stop the hub, delete auth.json and start the hub again, which issues a new one.",
					},
				});
			}

			const revoked = revokeToken(db, id);
			if (!revoked) {
				record("not_found");
				return reply.code(404).send({
					error: {
						code: "TOKEN_NOT_FOUND",
						message: "Token not found or already revoked",
					},
				});
			}

			// Recorded before the sockets it closes, whose own records follow it.
			record("revoked");
			sockets.closeSocketsForToken(id);
			return reply.code(200).send({ ok: true });
		},
	);

	// POST /api/auth/tokens/:id/disconnect — end a credential's connections, which can come back:
	// the credential is not revoked (#96). The primary token's too, unlike its removal.
	server.post<{ Params: TokenParams }>(
		"/api/auth/tokens/:id/disconnect",
		async (request: FastifyRequest<{ Params: TokenParams }>, reply: FastifyReply) => {
			const { id } = request.params;
			const record = (outcome: TokenDisconnectionOutcome) =>
				server.security.tokenDisconnection({
					tokenId: id,
					byTokenId: request.authTokenId ?? WITHHELD,
					sourceIp: request.ip,
					outcome,
				});

			// A lost device could otherwise cut the window its owner removes it from (#96).
			if (id === PRIMARY_TOKEN_ID && isRemoteRequest(request)) {
				record("not_allowed");
				return reply.code(403).send({
					error: {
						code: "NOT_ALLOWED_REMOTELY",
						message: "The desktop application is disconnected on its own computer only",
					},
				});
			}

			if (!hasUnrevokedToken(db, id)) {
				record("not_found");
				return reply.code(404).send({
					error: { code: "TOKEN_NOT_FOUND", message: "Token not found or already revoked" },
				});
			}

			record("disconnected");
			sockets.disconnectSocketsForToken(id);
			return reply.code(200).send({ ok: true });
		},
	);
}
