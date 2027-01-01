import { Socket } from "node:net";
import type {
	AgentBinaryVerifyResponseMessage,
	AuthMessage,
	AuthPromptResponseMessage,
	DetachMessage,
	FilesPanelMessage,
	HostVerifyResponseMessage,
	InputMessage,
	PasteCancelMessage,
	PasteMessage,
	ProtocolMessage,
	ResizeMessage,
	SshDaemonMigrationResponseMessage,
	TestConnectMessage,
	UiAttachMessage,
	UiSpawnMessage,
	WriteClaimMessage,
	WriteDenyMessage,
	WriteForceMessage,
	WriteGrantMessage,
	WriteReleaseMessage,
} from "@lasterm/shared";
import { decodeMessage, encodeMessage, generateId, isValidUlid } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import {
	type AuthTokenRecord,
	type CredentialAuthority,
	type CredentialVerdict,
	type InvalidTokenReason,
	judgeCredential,
	touchTokenBestEffort,
} from "../auth.js";
import { isRemoteRequest } from "../remote-access.js";
import type { SessionManager, WsClient } from "../session/session-manager.js";
import { WriteLockManager } from "../session/write-lock.js";
import type { Database } from "../storage/sqlite.js";
import {
	handleAgentBinaryVerifyResponse,
	handleAttach,
	handleAuthPromptResponse,
	handleDetach,
	handleFilesPanel,
	handleHostVerifyResponse,
	handleInput,
	handlePaste,
	handlePasteCancel,
	handlePing,
	handleResize,
	handleSpawn,
	handleTestConnect,
	handleTransfer,
	handleWriteClaim,
	handleWriteDeny,
	handleWriteForce,
	handleWriteGrant,
	handleWriteRelease,
	type TransferMessage,
	type WsHandlerContext,
	type WsTransfers,
} from "./handlers/index.js";

/**
 * RFC 6455 "Try Again Later": the hub could not consult its token store, so it
 * has no verdict on the credential and the client should keep it and retry.
 */
export const WS_CLOSE_TRY_AGAIN_LATER = 1013;

/**
 * RFC 6455 "Policy Violation": the token this socket authenticated with no
 * longer validates. It was revoked, it expired, or a restart swept it.
 */
export const WS_CLOSE_POLICY_VIOLATION = 1008;

/** RFC 6455 "Normal Closure": the device was disconnected from the list of devices (#96). */
export const WS_CLOSE_NORMAL = 1000;

/**
 * RFC 6455 "Internal Error": handling a frame threw. The hub ends that socket
 * alone, and the client may reconnect; one client's frame never stops the hub.
 */
export const WS_CLOSE_INTERNAL_ERROR = 1011;

/**
 * How often a socket of the remote access is pinged, from its sign-in on (#96). One from which
 * nothing came since the ping before the last is dropped instead of pinged a third time: a tablet
 * that sleeps says no goodbye.
 */
export const WS_REMOTE_PING_INTERVAL_MS = 30_000;
const WS_REMOTE_UNANSWERED_PINGS = 2;

/** RFC 6455 "Message Too Big", as the WebSocket library closes for its own limit. */
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;

/**
 * The largest message the hub takes on its WebSocket. The largest a client
 * sends is a TRANSFER_START, which names every item of an upload: 59 MiB, say,
 * for `TRANSFER_MAX_ITEMS` paths of 259 ASCII characters. Its size follows the
 * paths, so an upload with that many longer ones does not fit.
 */
export const WS_MAX_MESSAGE_BYTES = 100 * 1024 * 1024;

/** The largest message decoded before AUTH succeeds. An AUTH is under 200 bytes. */
export const WS_MAX_UNAUTHENTICATED_MESSAGE_BYTES = 4 * 1024;

/**
 * What a connection may send in all before AUTH succeeds, whole messages or
 * not: past it the connection is dropped, without waiting for the message to
 * end. Above the limit on one message, so that a client that sent one a little
 * too large is still told why.
 */
export const WS_MAX_UNAUTHENTICATED_BYTES = 64 * 1024;

/** A decoded frame the hub can dispatch: an object whose `type` is a string. */
function isProtocolFrame(value: unknown): value is ProtocolMessage {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { type?: unknown }).type === "string"
	);
}

/**
 * Run every step even when one throws, then rethrow the first failure: a
 * cleanup that stops halfway leaves a closed client counted as connected.
 */
function runAll(steps: ReadonlyArray<() => void>): void {
	let failure: { error: unknown } | undefined;
	for (const step of steps) {
		try {
			step();
		} catch (error) {
			failure ??= { error };
		}
	}
	if (failure) throw failure.error;
}

/**
 * How often an open socket records that its token is in use. The REST hook
 * touches on every request; a socket is checked on every frame, and a write per
 * keystroke buys nothing a write a minute does not. What matters is that the
 * sliding expiry keeps moving while the client is active, so an active socket
 * is not closed for an expiry its own use should have pushed back.
 */
const SOCKET_TOKEN_TOUCH_INTERVAL_MS = 60_000;

/** The token a socket authenticated with, kept to check it again. */
interface HeldCredential {
	readonly id: string;
	/** The stored hash, so the plaintext token is not kept for the socket's life. */
	readonly tokenHash: string;
	/** The store that vouched for it, and that is asked again. */
	readonly store: Database;
	touchedAt: number;
}

/** What the rest of the hub can do to the sockets this route holds. */
export interface WsRoutes {
	/**
	 * Close, now rather than on their next frame, the sockets that authenticated
	 * with the token `tokenId`. Returns how many there were.
	 */
	closeSocketsForToken(tokenId: string): number;
	/**
	 * Say DISCONNECTED to each socket that authenticated with the token `tokenId`, release what it
	 * holds and close it (#96). The token is not revoked.
	 */
	disconnectSocketsForToken(tokenId: string): void;
	/** For each token with an authenticated socket: how many, and since when the oldest is (ISO). */
	connectionsByToken(): Map<string, { windows: number; since: string }>;
	/**
	 * Whether a REST request may act as the window `clientId` names on the
	 * terminal `channelId`, as a write would: that client is a socket open now,
	 * authenticated with the request's own credential (`tokenId`; null on a hub
	 * without auth), and it holds the terminal's write lock (#832). A REST
	 * request carries a token, not a socket, so it names the socket, and the
	 * hub checks that it may speak for it.
	 */
	writerCheck(channelId: string, clientId: string, tokenId: string | null): WriterCheck;
	/** Whether `clientId` may type into the terminal, as INPUT checks it: it holds the lock, or nobody does. */
	mayWrite(channelId: string, clientId: string): boolean;
	/**
	 * The token the socket `clientId` authenticated with: null on a hub
	 * without auth, undefined for no socket of this hub (#833).
	 */
	clientToken(clientId: string): string | null | undefined;
	/** Send to one socket, if it is open. */
	sendTo(clientId: string, message: ProtocolMessage): void;
}

/** What else the WebSocket route serves. */
export interface WsRouteOptions {
	/** Uploads (#833): their messages, and the window and lock events they follow. */
	readonly transfers?: WsTransfers & {
		clientGone(clientId: string): void;
		lockChanged(channelId: string): void;
	};
}

/** What `writerCheck` found: the holder, or why the request may not write. */
export type WriterCheck = "holder" | "unknown-client" | "not-holder";

/**
 * What a terminal's write lock changing hands means beyond the lock: queued
 * uploads may go or wait (#835), and a paste its owner no longer holds stops
 * (#1014).
 */
export function onWriteLockChange(
	channelId: string,
	transfers: { lockChanged(channelId: string): void } | undefined,
	sessionManager: { pasteLockChanged(channelId: string): void },
): void {
	transfers?.lockChanged(channelId);
	sessionManager.pasteLockChanged(channelId);
}

/** The shared verdict with the row a valid socket credential always has. */
type SocketVerdict =
	| Exclude<CredentialVerdict, { readonly status: "valid" }>
	| { readonly status: "valid"; readonly record: AuthTokenRecord };

export async function registerWsRoutes(
	server: FastifyInstance,
	sessionManager: SessionManager,
	authToken?: string,
	db?: Database | null,
	ttlDays?: number,
	options: WsRouteOptions = {},
): Promise<WsRoutes> {
	const transfers = options.transfers;

	/**
	 * The hub's one bearer verdict, as a socket takes it. Everything a socket
	 * serves after AUTH reads meta.db, so a socket does not take the primary
	 * token while the store cannot answer, as REST does: it closes with Try
	 * Again Later like every other credential. A valid credential therefore
	 * always has its row here.
	 */
	const judgeSocketCredential = (
		credential: { readonly token: string } | { readonly tokenHash: string },
		store: Database,
		remote: boolean,
	): SocketVerdict => {
		const authority: CredentialAuthority = {
			store,
			primaryToken: authToken ?? null,
			primaryWithoutStore: "refuse",
			remote,
			log: server.log,
		};
		const verdict = judgeCredential(credential, authority);
		if (verdict.status !== "valid") return verdict;
		return verdict.record === null
			? { status: "unavailable" }
			: { status: "valid", record: verdict.record };
	};
	// Registry: clientId → send function.
	// WriteLockManager needs to send to arbitrary clients (not just those on a given
	// channel) for WRITE_REQUEST / WRITE_DENY / WRITE_REVOKED. The registry is
	// populated on connect and cleaned up on disconnect.
	const clientSendRegistry = new Map<string, (msg: ProtocolMessage) => void>();

	const writeLockManager = new WriteLockManager({
		sendToClient: (clientId, msg) => {
			clientSendRegistry.get(clientId)?.(msg as ProtocolMessage);
		},
		broadcastToChannel: (channelId, msg) => {
			for (const client of sessionManager.getClientsForChannel(channelId)) {
				client.send(msg as ProtocolMessage);
			}
		},
		onForce: (force) => server.security.writeLockForced(force),
		onChange: (channelId) => onWriteLockChange(channelId, transfers, sessionManager),
	});
	// A hub stopping keeps no lock for a holder that left: the grace ends with it.
	server.addHook("onClose", async () => {
		writeLockManager.shutdown();
	});

	// Provide write-lock holder lookup so ATTACH_OK includes the current holder
	sessionManager.setGetWriteLockHolder((channelId) => writeLockManager.getHolder(channelId));

	// Sockets that authenticated with a token, by client id and oldest first, so that
	// revoking or disconnecting the token can end them at once, and the list of
	// tokens can count them.
	const tokenSockets = new Map<
		string,
		{
			readonly tokenId: string;
			/** The window its AUTH named; null when it named none. */
			readonly windowId: string | null;
			readonly since: string;
			readonly refuse: (status: InvalidTokenReason) => void;
			readonly disconnect: () => void;
			/** Its window signed in again on another socket. */
			readonly replace: () => void;
		}
	>();

	/**
	 * End the sockets a window had before the one it signs in on (#96): it left them, whether or not
	 * their end was seen. What they held is released first, so that the window finds its write locks
	 * kept for it and may resume its uploads. They are not told DISCONNECTED, which is for a person's
	 * choice.
	 */
	const replaceSocketsOf = (tokenId: string, windowId: string): void => {
		for (const entry of [...tokenSockets.values()]) {
			if (entry.tokenId !== tokenId || entry.windowId !== windowId) continue;
			try {
				entry.replace();
			} catch (err) {
				// Closed all the same (end() closes in a finally); the window still signs in.
				server.log.error({ err, tokenId }, "ws: releasing a window's former socket failed");
			}
		}
	};

	server.get("/ws", { websocket: true }, (socket, req) => {
		const clientId = generateId();
		const sourceIp = req.ip;
		const remote = isRemoteRequest(req);
		let authenticated = !authToken; // skip auth gate when no token configured
		let credential: HeldCredential | null = null;
		// Set once the hub has decided to end this socket: it acts on nothing the
		// client sends while the close handshake completes.
		let ending = false;
		let released = false;

		const client: WsClient = {
			id: clientId,
			send: (msg: ProtocolMessage) => {
				if (socket.readyState === socket.OPEN) {
					socket.send(encodeMessage(msg));
				}
			},
			attachedChannels: new Set(),
		};

		// Register send function for write-lock targeted messages
		clientSendRegistry.set(clientId, client.send);

		// Close unauthenticated connections after 10 seconds
		const authTimeout = authToken
			? setTimeout(() => {
					if (!authenticated) {
						server.log.warn({ clientId }, "WS connection closed: AUTH timeout");
						server.security.authFailed({ via: "ws", sourceIp, clientId, reason: "auth_timeout" });
						socket.close(4001, "AUTH_TIMEOUT");
					}
				}, 10_000)
			: null;

		// Only register the client after successful AUTH (or when auth is disabled)
		if (!authToken) {
			sessionManager.addClient(client);
		}

		// Follows a remote socket from its sign-in (#96).
		let heartbeat: NodeJS.Timeout | null = null;

		// Detach the client from everything it holds. Several paths end a socket,
		// and the error event is followed by close, so this runs once.
		const release = () => {
			if (released) return;
			released = true;
			clearTimeout(authTimeout ?? undefined);
			clearInterval(heartbeat ?? undefined);
			clientSendRegistry.delete(clientId);
			tokenSockets.delete(clientId);
			if (authenticated) {
				// `released` is already set, so a step skipped here is never retried:
				// each one runs whatever the others do.
				runAll([
					() => writeLockManager.onClientDisconnect(clientId),
					() => sessionManager.removeClient(clientId),
					() => transfers?.clientGone(clientId),
				]);
			}
		};

		// End the session now. What it holds, a write lock above all, is released
		// before the close handshake, which a client that ignores it can drag out
		// for as long as the WebSocket library waits. A socket refused at AUTH ends
		// here too, without a code when it was told why in AUTH_FAIL: its AUTH
		// deadline is cleared and nothing it sends meanwhile is acted on.
		const end = (code?: number, reason?: string) => {
			if (ending) return;
			ending = true;
			try {
				release();
			} finally {
				// Closed even when releasing threw: that error still goes up, but the
				// socket does not stay open behind it.
				socket.close(code, reason);
			}
		};

		// The token this socket authenticated with no longer validates. The hub
		// ends a session it had accepted, which the security log records as the
		// refusal it is, beside the auth.success that opened it.
		const refuse = (tokenId: string, status: InvalidTokenReason) => {
			if (ending) return;
			server.log.warn(
				{ clientId, tokenId, reason: status },
				"ws-auth: token no longer valid; closing socket",
			);
			server.security.authFailed({
				via: "ws",
				sourceIp,
				clientId,
				reason: "token_no_longer_valid",
				tokenStatus: status,
			});
			end(WS_CLOSE_POLICY_VIOLATION, "AUTH_REVOKED");
		};

		// Someone disconnected this device. Closed even when the notice cannot be sent.
		const disconnect = () => {
			if (ending) return;
			try {
				client.send({ type: "DISCONNECTED" });
			} finally {
				end(WS_CLOSE_NORMAL, "DISCONNECTED");
			}
		};

		// Drop a remote socket that no longer answers. Anything it sends counts, a part of a message
		// too; none of it is a use of its credential.
		const watchRemote = () => {
			let unanswered = 0;
			req.raw.socket.on("data", () => {
				unanswered = 0;
			});
			heartbeat = setInterval(() => {
				if (unanswered < WS_REMOTE_UNANSWERED_PINGS) {
					unanswered++;
					socket.ping();
					return;
				}
				server.log.info({ clientId }, "ws: dropped a remote connection that no longer answers");
				ending = true;
				// Not a close handshake, which nobody is there to answer.
				socket.terminate();
				releaseEnded();
			}, WS_REMOTE_PING_INTERVAL_MS);
			heartbeat.unref();
		};

		// Ask the store again about the token this socket authenticated with. A
		// token that no longer validates ends the socket with a policy close; a
		// store that cannot answer ends it with Try Again Later, as it would have
		// refused the AUTH, and the client reconnects when it can. An outage is
		// not a refusal of this client, so it is not in the security log.
		// `used`: whether the frame counts as a use of the token.
		const stillValid = (held: HeldCredential, used: boolean): boolean => {
			const validation = judgeSocketCredential({ tokenHash: held.tokenHash }, held.store, remote);
			if (validation.status === "valid") {
				const now = Date.now();
				if (used && now - held.touchedAt >= SOCKET_TOKEN_TOUCH_INTERVAL_MS) {
					held.touchedAt = now;
					touchTokenBestEffort(held.store, held.id, ttlDays ?? 90, server.log);
				}
				return true;
			}
			if (validation.status === "unavailable") {
				end(WS_CLOSE_TRY_AGAIN_LATER, "AUTH_UNAVAILABLE");
				return false;
			}
			refuse(held.id, validation.reason);
			return false;
		};

		const refuseTooLarge = (byteLength: number) => {
			server.log.warn({ clientId, byteLength }, "ws-auth: too much sent before AUTH");
			server.security.authFailed({ via: "ws", sourceIp, clientId, reason: "message_too_large" });
		};

		// `WS_MAX_MESSAGE_BYTES` holds for every socket, and the library gathers a
		// message whole before it hands it over: until AUTH succeeds, the bytes are
		// counted as they arrive, on a socket being closed too. The library reads
		// each chunk first, so a message that ends in the chunk that crosses the
		// limit is still handled. A request injected without a connection has none
		// to count.
		const connection = req.raw.socket;
		if (!authenticated && connection instanceof Socket) {
			let received = 0;
			const count = (chunk: Buffer) => {
				if (authenticated) {
					connection.off("data", count);
					return;
				}
				received += chunk.byteLength;
				if (received <= WS_MAX_UNAUTHENTICATED_BYTES) return;
				connection.off("data", count);
				if (!ending && socket.readyState === socket.OPEN) refuseTooLarge(received);
				ending = true;
				socket.terminate();
			};
			connection.on("data", count);
		}

		socket.on("message", (raw: Buffer) => {
			if (ending) return;

			// Judged on its length alone: nothing of it is decoded.
			if (!authenticated && raw.byteLength > WS_MAX_UNAUTHENTICATED_MESSAGE_BYTES) {
				refuseTooLarge(raw.byteLength);
				// No AUTH_FAIL: a client takes it as a verdict on its token, which
				// was not read.
				end(WS_CLOSE_MESSAGE_TOO_BIG, "MESSAGE_TOO_LARGE");
				return;
			}

			let msg: ProtocolMessage;
			try {
				msg = decodeMessage(new Uint8Array(raw));
			} catch {
				server.log.warn(
					{ clientId, byteLength: raw.byteLength },
					"ws: malformed MessagePack message",
				);
				client.send({
					type: "ERROR",
					code: "MALFORMED_MESSAGE",
					message: "Failed to decode MessagePack message",
				});
				return;
			}

			try {
				// DEBUG, never INFO: every keystroke is a frame, so a line per frame at the
				// default level records when, and how fast, the user types.
				server.log.debug(
					{ msgType: isProtocolFrame(msg) ? msg.type : undefined },
					"ws: received message",
				);

				// AUTH handshake — must be the first message when auth is enabled
				if (!authenticated) {
					if (!isProtocolFrame(msg) || msg.type !== "AUTH") {
						server.log.warn({ clientId }, "ws-auth: first message must be AUTH");
						server.security.authFailed({ via: "ws", sourceIp, clientId, reason: "not_auth_first" });
						client.send({ type: "AUTH_FAIL", message: "First message must be AUTH" });
						end();
						return;
					}

					const authMsg = msg as AuthMessage;
					if (typeof (authMsg as { token?: unknown }).token !== "string") {
						// Not a string: nothing to judge. Hashing it threw (a number, none)
						// or hashed bytes as if they were the token (a binary value).
						server.log.warn(
							{ clientId, reason: "unknown" },
							"ws-auth: invalid, expired, or revoked token",
						);
						server.security.authFailed({
							via: "ws",
							sourceIp,
							clientId,
							reason: "invalid_token",
							tokenStatus: "unknown",
						});
						client.send({ type: "AUTH_FAIL", message: "Invalid token" });
						end();
						return;
					}
					if (!db) {
						// DB is required for token validation — fail closed to prevent
						// skipping expiry/revocation checks.
						server.log.warn({ clientId }, "ws-auth: database unavailable");
						server.security.authFailed({
							via: "ws",
							sourceIp,
							clientId,
							reason: "database_unavailable",
						});
						client.send({ type: "AUTH_FAIL", message: "Database unavailable" });
						end();
						return;
					}
					// DB-backed validation: checks expiry and revocation status
					const validation = judgeSocketCredential({ token: authMsg.token }, db, remote);
					if (validation.status === "unavailable") {
						// No AUTH_FAIL: a client treats that as a verdict on its token and
						// asks to pair again. Closing with Try Again Later lets it keep the
						// token and reconnect, which succeeds once the store answers. Nor
						// is it an authentication failure in the security log: the token
						// was not judged, and judgeCredential records the outage once.
						end(WS_CLOSE_TRY_AGAIN_LATER, "AUTH_UNAVAILABLE");
						return;
					}
					if (validation.status === "invalid") {
						server.log.warn(
							{ clientId, reason: validation.reason },
							"ws-auth: invalid, expired, or revoked token",
						);
						server.security.authFailed({
							via: "ws",
							sourceIp,
							clientId,
							reason: "invalid_token",
							tokenStatus: validation.reason,
						});
						client.send({ type: "AUTH_FAIL", message: "Invalid token" });
						end();
						return;
					}
					// Best effort, as on the REST path: the credential has been checked,
					// and a store that cannot record its use must not throw out of the
					// socket's message handler.
					touchTokenBestEffort(db, validation.record.id, ttlDays ?? 90, server.log);

					authenticated = true;
					credential = {
						id: validation.record.id,
						tokenHash: validation.record.tokenHash,
						store: db,
						touchedAt: Date.now(),
					};
					const tokenId = validation.record.id;
					const windowId = isValidUlid(authMsg.windowId) ? authMsg.windowId : null;
					if (windowId !== null) replaceSocketsOf(tokenId, windowId);
					tokenSockets.set(clientId, {
						tokenId,
						windowId,
						since: new Date().toISOString(),
						refuse: (status) => refuse(tokenId, status),
						disconnect,
						replace: () => end(WS_CLOSE_NORMAL, "REPLACED"),
					});
					clearTimeout(authTimeout ?? undefined);
					// The window this socket belongs to, under its token: a write lock's
					// holder coming back from a reload or a drop is recognised by it
					// (#846). A client that names none, or names it wrongly, is still
					// accepted; its locks are handed on at once when it leaves.
					if (windowId !== null) writeLockManager.identify(clientId, { tokenId, windowId });
					if (remote) watchRemote();
					sessionManager.addClient(client);
					server.log.info({ clientId }, "ws-auth: accepted");
					server.security.authSucceeded({
						via: "ws",
						sourceIp,
						clientId,
						tokenId: validation.record.id,
					});
					// It echoes a SPAWN's request id in what answers it (handlers/spawn.ts,
					// SessionManager.handleSpawn): a client that knows it takes an ERROR
					// without its id as about something else (#777).
					client.send({ type: "AUTH_OK", clientId, echoesSpawnRequestId: true });
					client.send(sessionManager.getStateSnapshot(tokenId));
					return;
				}

				// Every frame after AUTH is checked, not only those that change state.
				// The check is one indexed read, INPUT dominates the traffic either way,
				// and the frames that merely answer a prompt can still trust a host key
				// or an agent binary. A frame type added later is covered without anyone
				// having to remember it. A page left open sends PINGs by itself, which
				// must not keep a token alive that nobody uses (#1562).
				const used = !(isProtocolFrame(msg) && msg.type === "PING");
				if (credential !== null && !stillValid(credential, used)) return;

				// Checked after the credential, so a revoked token's frame still ends its
				// socket rather than being answered.
				if (!isProtocolFrame(msg)) {
					server.log.warn({ clientId, byteLength: raw.byteLength }, "ws: not a protocol message");
					client.send({
						type: "ERROR",
						code: "MALFORMED_MESSAGE",
						message: "Not a protocol message",
					});
					return;
				}

				const ctx: WsHandlerContext = {
					clientId,
					tokenId: credential?.id ?? null,
					client,
					isGone: () => released,
					log: server.log,
					sessionManager,
					writeLockManager,
					...(transfers !== undefined ? { transfers } : {}),
				};

				switch (msg.type) {
					case "SPAWN":
						handleSpawn(msg as UiSpawnMessage, ctx);
						break;
					case "ATTACH":
						handleAttach(msg as UiAttachMessage, ctx);
						break;
					case "DETACH":
						handleDetach(msg as DetachMessage, ctx);
						break;
					case "INPUT":
						handleInput(msg as InputMessage, ctx);
						break;
					case "PASTE":
						handlePaste(msg as PasteMessage, ctx);
						break;
					case "PASTE_CANCEL":
						handlePasteCancel(msg as PasteCancelMessage, ctx);
						break;
					case "RESIZE":
						handleResize(msg as ResizeMessage, ctx);
						break;
					case "FILES_PANEL":
						handleFilesPanel(msg as FilesPanelMessage, ctx);
						break;
					case "WRITE_CLAIM":
						handleWriteClaim(msg as WriteClaimMessage, ctx);
						break;
					case "WRITE_RELEASE":
						handleWriteRelease(msg as WriteReleaseMessage, ctx);
						break;
					case "WRITE_FORCE":
						handleWriteForce(msg as WriteForceMessage, ctx);
						break;
					case "WRITE_GRANT":
						handleWriteGrant(msg as WriteGrantMessage, ctx);
						break;
					case "WRITE_DENY":
						handleWriteDeny(msg as WriteDenyMessage, ctx);
						break;
					case "PING":
						handlePing(msg, ctx);
						break;
					case "AUTH_PROMPT_RESPONSE":
						handleAuthPromptResponse(msg as AuthPromptResponseMessage, ctx);
						break;
					case "HOST_VERIFY_RESPONSE":
						handleHostVerifyResponse(msg as HostVerifyResponseMessage, ctx);
						break;
					case "AGENT_BINARY_VERIFY_RESPONSE":
						handleAgentBinaryVerifyResponse(msg as AgentBinaryVerifyResponseMessage, ctx);
						break;
					case "SSH_DAEMON_MIGRATION_RESPONSE": {
						const answer = msg as SshDaemonMigrationResponseMessage;
						if (
							typeof answer.promptId === "string" &&
							Number.isSafeInteger(answer.deliveryEpoch) &&
							typeof answer.accept === "boolean"
						)
							sessionManager.handleDaemonMigrationResponse(client, answer);
						break;
					}
					case "TEST_CONNECT":
						handleTestConnect(msg as TestConnectMessage, ctx);
						break;
					case "TRANSFER_START":
					case "TRANSFER_RESOLVE":
					case "TRANSFER_RETRY":
					case "TRANSFER_CANCEL":
					case "TRANSFER_RESUME":
					case "TRANSFER_DISCARD":
						handleTransfer(msg as TransferMessage, ctx);
						break;
					default:
						server.log.warn(
							{ msgType: msg.type, keys: Object.keys(msg) },
							"ws: unhandled message type",
						);
						break;
				}
			} catch (err) {
				// An exception that left this listener stopped the hub process. It ends
				// this socket instead; the log names the error and the frame's type,
				// never the frame.
				server.log.error(
					{ err, clientId, msgType: isProtocolFrame(msg) ? msg.type : undefined },
					"ws: frame handling failed; closing socket",
				);
				try {
					end(WS_CLOSE_INTERNAL_ERROR, "INTERNAL_ERROR");
				} catch {
					// end() closes the socket in its finally; a second release failure adds
					// nothing to the one just logged.
				}
			}
		});

		// A socket's end releases what it held, the hub's stop included, whose
		// shutdown ends the recordings after it. A release step failing on
		// meta.db (a detach's status write) is logged by its code, and thrown
		// out of no listener (#80).
		const releaseEnded = () => {
			try {
				release();
			} catch (err) {
				server.log.error(
					{ clientId, code: (err as { code?: unknown } | null)?.code ?? "unknown" },
					"ws: releasing an ended socket failed",
				);
			}
		};

		socket.on("close", releaseEnded);

		socket.on("error", (err: Error) => {
			server.log.error({ err }, "WebSocket error");
			releaseEnded();
		});
	});

	return {
		closeSocketsForToken(tokenId) {
			let closed = 0;
			for (const entry of tokenSockets.values()) {
				if (entry.tokenId !== tokenId) continue;
				try {
					entry.refuse("revoked");
				} catch (err) {
					// Its socket is closed all the same (end() closes in a finally); the
					// token's other sockets must still be closed.
					server.log.error({ err, tokenId }, "ws-auth: releasing a revoked token's socket failed");
				}
				closed++;
			}
			if (closed > 0) {
				server.log.info({ tokenId, closed }, "ws-auth: closed the sockets of a revoked token");
			}
			return closed;
		},
		disconnectSocketsForToken(tokenId) {
			for (const entry of tokenSockets.values()) {
				if (entry.tokenId !== tokenId) continue;
				try {
					entry.disconnect();
				} catch (err) {
					// Closed all the same, as above; the token's other sockets follow.
					server.log.error({ err, tokenId }, "ws: disconnecting a token's socket failed");
				}
			}
		},
		connectionsByToken() {
			const connections = new Map<string, { windows: number; since: string }>();
			for (const { tokenId, since } of tokenSockets.values()) {
				const known = connections.get(tokenId);
				if (known === undefined) connections.set(tokenId, { windows: 1, since });
				else known.windows++;
			}
			return connections;
		},
		writerCheck(channelId, clientId, tokenId) {
			// With auth, only a socket that authenticated with this very credential:
			// another token's window, or one still before its AUTH, is not the
			// caller's to speak for.
			const known = authToken
				? tokenId !== null && tokenSockets.get(clientId)?.tokenId === tokenId
				: clientSendRegistry.has(clientId);
			if (!known) return "unknown-client";
			return writeLockManager.isHolder(channelId, clientId) ? "holder" : "not-holder";
		},
		mayWrite(channelId, clientId) {
			return writeLockManager.isWriteLockHolder(channelId, clientId);
		},
		clientToken(clientId) {
			if (!clientSendRegistry.has(clientId)) return undefined;
			if (!authToken) return null;
			return tokenSockets.get(clientId)?.tokenId;
		},
		sendTo(clientId, message) {
			clientSendRegistry.get(clientId)?.(message);
		},
	};
}
