import { sshAddress, targetRoute } from "../ssh-route.js";
import { diagnose } from "./diagnose.js";
import { openJumpRoute } from "./jump-connection.js";

/**
 * SshConnectionManager — SSH-specific connection logic:
 *   - auth prompt request/response
 *   - host key mismatch verification
 *   - reconnect with exponential backoff
 *   - test connectivity
 */

import type {
	AgentBinaryVerifyMessage,
	AuthPromptMessage,
	AuthPromptResponseMessage,
	HostArch,
	HostOs,
	HostVerifyMessage,
	ProtocolMessage,
	SshDaemonMigrationConfirmMessage,
	SshDaemonMigrationResponseMessage,
	TestConnectMessage,
	TestConnectPlatform,
} from "@lasterm/shared";
import { Client as SshClient } from "ssh2";
import { HUB_VERSION } from "../build-version.js";
import { fingerprintOf } from "../ssh/fingerprint.js";
import {
	findHostKeyRevocation,
	findKnownHostKeys,
	judgeAgainstKnownHosts,
	readUserKnownHosts,
} from "../ssh/known-hosts.js";
import type { AgentConnection } from "./agent-connection.js";
import type { AgentConnectionManager } from "./agent-connection-manager.js";
import { type BinaryVerifyPromptFn, getBinaryCacheDir } from "./agent-deployer.js";
import { computeTargetStatus } from "./agent-status.js";
import { AskAgainError } from "./ask-again.js";
import { AuthCancelledError } from "./auth-cancelled.js";
import type { ChannelLifecycleManager } from "./channel-lifecycle-manager.js";
import { connectTimeoutMsFor } from "./connect-timeout.js";
import { agentSignerFailure } from "./key-agent-signer.js";
import { passwordRefusal } from "./password-auth.js";
import {
	clearContext,
	isReconnectContextId,
	openContext,
	pickReconnectRouteCandidate,
	pickRouteCandidate,
	prompt as promptCtx,
	reconnectSessionId,
	respond as respondCtx,
} from "./prompt-context.js";
import { pinJumpKey, resolveJump } from "./proxy-jump.js";
import { captureQuitFence } from "./quit-fence.js";
import {
	hostKeepsDaemon,
	rememberSocketForwardingRefused,
	socketForwardingRefusedForRoute,
} from "./remote-daemon.js";
import {
	agentLaunchConfig,
	type PromptContext,
	type SharedSessionContext,
	trustedOnceFor,
	trustOnce,
} from "./session-context.js";
import type { WsClient } from "./session-manager.js";
import {
	type AuthPromptFn,
	buildJumpAuth,
	buildSshConnectConfig,
	parseSshHost,
	SshAgent,
	type SshAgentDeployOptions,
} from "./ssh-agent.js";
import { selectSshDaemon } from "./ssh-daemon-selection.js";
import { SSH_KEEPALIVE } from "./ssh-keepalive.js";
import { connectWithoutDelay } from "./ssh-nodelay.js";
import type { StateBroadcaster } from "./state-broadcaster.js";
import { probeTestConnectPlatform } from "./test-connect-platform.js";

/** Reconnect backoff steps in ms (capped at 30s, total budget 5 min) */
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const RECONNECT_TIMEOUT_MS = 5 * 60 * 1_000; // 5 minutes
/**
 * How long a host-key or agent-binary question waits for its answer.
 *
 * The same two minutes an auth prompt gets, and for the same reason: this is
 * the one question that must never become a reflex, and comparing a
 * fingerprint against another source — a terminal, a wiki, a colleague — does
 * not happen in thirty seconds. A question that expires while it is being
 * answered teaches people to answer it without looking (#437).
 */
const AUTH_PROMPT_TIMEOUT_MS = 120_000; // 2 min — unanswered prompt must not wedge the host
type PendingPromptEntry =
	SharedSessionContext["pendingPrompts"] extends Map<string, infer P> ? P : never;

export class SshConnectionManager {
	/** A published daemon still finishing an automatic attempt keeps that attempt's budget. */
	private readonly inventoryRetry = new WeakMap<
		AgentConnection,
		{ readonly startTime: number; readonly attemptIndex: number; linkLost: boolean }
	>();

	constructor(
		private readonly ctx: SharedSessionContext,
		private readonly broadcaster: StateBroadcaster,
		private readonly lifecycle: ChannelLifecycleManager,
		private readonly agentMgr: AgentConnectionManager,
		private readonly connectionAccepted: (hostId: string, agent: SshAgent) => void = () => {},
	) {}

	private _authPromptWireType(
		promptEntry: PendingPromptEntry | undefined,
	): "password" | "passphrase" | "elevation" | undefined {
		const promptType = (promptEntry?.resendPayload as { promptType?: unknown } | undefined)
			?.promptType;
		if (promptType === "password" || promptType === "passphrase" || promptType === "elevation") {
			return promptType;
		}
		return undefined;
	}

	private _isCacheableSessionPassphrase(promptEntry: PendingPromptEntry | undefined): boolean {
		if (promptEntry?.type !== "passphrase") return false;
		const contextId = promptEntry.contextId;
		const context = contextId ? this.ctx.promptContexts.get(contextId) : undefined;
		return context?.kind === "session" && this._authPromptWireType(promptEntry) === "passphrase";
	}

	/**
	 * Cached for the host the prompt named, which is the one `buildPromptAuth`
	 * looks up and drops it under. A connection's prompts share one context,
	 * whose host is the first to ask: a jump's passphrase asked after its
	 * target's was cached under the target, and a wrong one outlived its
	 * eviction there (#609, #812).
	 *
	 * Cached before anything checks it: a passphrase that does not decrypt the
	 * key is dropped by the prompt that asks for it again (`previousRejected`),
	 * before the hub handles anything else (#812).
	 */
	private _cacheAcceptedPassphrase(
		promptEntry: PendingPromptEntry | undefined,
		fallbackHostId: string,
		secret: string | null,
		rememberSession: boolean | undefined,
	): void {
		if (secret === null || !this._isCacheableSessionPassphrase(promptEntry)) return;
		const ttl = rememberSession === true ? 15 * 60 * 1000 : 60 * 1000;
		const promptedHostId = (promptEntry?.resendPayload as { hostId?: unknown } | undefined)?.hostId;
		const hostId =
			typeof promptedHostId === "string" ? promptedHostId : (promptEntry?.hostId ?? fallbackHostId);
		if (!this.ctx.metaDal.getHost(hostId)) return;
		this.ctx.passphraseCache.set(hostId, { secret, expiresAt: Date.now() + ttl });
	}

	private _getOrOpenSessionPromptContext(
		contextId: string | undefined,
		hostId: string,
		client: WsClient,
	): PromptContext | null {
		if (contextId === undefined) {
			if (!this.ctx.clients.has(client.id)) return null;
			return openContext(this.ctx, "session", hostId, client.id);
		}

		const existing = this.ctx.promptContexts.get(contextId);
		if (existing && existing.state === "OPEN") {
			if (this.ctx.clients.has(existing.routeClientId)) return existing;
			const candidate = pickRouteCandidate(this.ctx, contextId, existing.routeClientId);
			if (!candidate) {
				clearContext(this.ctx, contextId);
				return null;
			}
			existing.routeClientId = candidate;
			return existing;
		}

		if (isReconnectContextId(contextId)) {
			const sessionId = reconnectSessionId(contextId);
			if (!sessionId) return null;
			const candidate = pickReconnectRouteCandidate(this.ctx, hostId, sessionId);
			if (!candidate) return null;
			return openContext(this.ctx, "session", hostId, candidate, contextId);
		}

		if (!this.ctx.clients.has(client.id)) return null;
		return openContext(this.ctx, "session", hostId, client.id, contextId);
	}

	// ─── Auth prompt ─────────────────────────────────────────────────────────

	buildPromptAuth(client: WsClient, signal?: AbortSignal, acqId?: string): AuthPromptFn {
		return async (hostId, promptType, message, options) => {
			// The last passphrase did not decrypt the key: dropped before anything
			// else, the abort included, so that it outlives the attempt in no case,
			// and asked for again rather than given back (#812).
			if (promptType === "passphrase" && options?.previousRejected === true) {
				this.ctx.passphraseCache.delete(hostId);
				console.error(`[lasterm-ssh] passphrase for ${hostId} was wrong: dropped from the cache`);
			} else if (promptType === "passphrase") {
				// Cache hit: return cached passphrase without prompting the UI
				const cached = this.ctx.passphraseCache.get(hostId);
				console.error(
					`[lasterm-ssh] passphrase cache lookup for ${hostId}: ${cached ? "hit" : "miss"}`,
				);
				if (cached) {
					if (cached.expiresAt > Date.now()) {
						// Never its length: see promptUntilKeyDecrypts (#644).
						console.error("[lasterm-ssh] returning cached passphrase");
						return cached.secret;
					}
					// Expired — evict and fall through to prompt
					this.ctx.passphraseCache.delete(hostId);
				}
			}
			// If the connect was already aborted before we even arm a prompt, bail immediately.
			if (signal?.aborted) return null;

			const context = this._getOrOpenSessionPromptContext(acqId, hostId, client);
			if (!context) return null;
			const clearOnSettle = acqId === undefined;

			// prompt() adds the promptId and deliveryEpoch at send time.
			const promptMsgBase: Omit<AuthPromptMessage, "promptId" | "deliveryEpoch"> = {
				type: "AUTH_PROMPT",
				hostId,
				promptType,
				message,
			};

			// send callback: resolve the client from ctx at send time so retargeted
			// sends (after a clientDisconnect retarget) reach the new route owner.
			const send = (routeClientId: string, msg: Record<string, unknown>) => {
				const target = this.ctx.clients.get(routeClientId);
				if (!target) throw new Error("prompt route client disconnected");
				target.send(msg as unknown as AuthPromptMessage);
			};

			const abortListener = () => clearContext(this.ctx, context.id, send);
			signal?.addEventListener("abort", abortListener, { once: true });
			try {
				const result = await promptCtx(
					this.ctx,
					context.id,
					"passphrase",
					promptMsgBase,
					send,
					// A password or passphrase is asked before anything is
					// connected — `buildSshConnectConfig` prompts, then dials — so
					// the wait holds nothing open and ends when it is answered.
					// Elevation is asked over a live session, and keeps its bound
					// until that case is handled too (#444).
					promptType === "elevation" ? AUTH_PROMPT_TIMEOUT_MS : null,
				);
				return result as string | null;
			} finally {
				signal?.removeEventListener("abort", abortListener);
				if (clearOnSettle) {
					clearContext(this.ctx, context.id, send);
				}
			}
		};
	}

	handleAuthPromptResponse(
		clientId: string,
		response: Omit<AuthPromptResponseMessage, "type">,
	): void {
		const { hostId, secret, rememberSession, promptId, deliveryEpoch } = response;
		// respond() enforces SEC-003 (clientId === routeClientId) and the epoch.
		// On accept we cache only real session passphrase prompts. Read the pending
		// prompt before respond() clears it; cache eligibility depends on the
		// prompt's owning context kind and wire promptType.
		const pp = this.ctx.pendingPrompts.get(promptId);
		const accepted = respondCtx(this.ctx, promptId, clientId, deliveryEpoch, secret);
		if (accepted) this._cacheAcceptedPassphrase(pp, hostId, secret, rememberSession);
	}

	// ─── Host key mismatch ────────────────────────────────────────────────────

	/**
	 * Send HOST_VERIFY to the client and wait (30 s timeout) for HOST_VERIFY_RESPONSE.
	 * Returns the action chosen by the user.
	 * @param firstConnect - true for TOFU (first connection), false for mismatch.
	 */
	async promptHostKeyVerify(
		client: WsClient,
		hostId: string,
		hostname: string,
		oldFingerprint: string,
		newFingerprint: string,
		firstConnect = false,
		ownerAcqId?: string,
		knownHosts?: HostVerifyMessage["knownHosts"],
	): Promise<"trust_permanent" | "trust_once" | "reject"> {
		const context = this._getOrOpenSessionPromptContext(ownerAcqId, hostId, client);
		if (!context) return "reject";
		const clearOnSettle = ownerAcqId === undefined;

		// Base payload — promptId will be overridden by prompt() with the real ULID.
		const verifyMsgBase: Omit<HostVerifyMessage, "promptId"> & { promptId: string } = {
			type: "HOST_VERIFY",
			hostId,
			hostname,
			fingerprint: newFingerprint,
			algorithm: "SHA256",
			...(oldFingerprint ? { oldFingerprint } : {}),
			promptId: "", // placeholder; prompt() overwrites with the real promptId
			...(firstConnect ? { firstConnect: true } : {}),
			...(knownHosts ? { knownHosts } : {}),
		};

		// send callback: prompt() merges promptId + deliveryEpoch onto the payload,
		// then passes the routeClientId. Resolve the client from ctx at send time so
		// retargeted sends (after a clientDisconnect retarget) reach the new owner.
		const send = (routeClientId: string, msg: Record<string, unknown>) => {
			const target = this.ctx.clients.get(routeClientId);
			if (!target) throw new Error("prompt route client disconnected");
			target.send(msg as unknown as HostVerifyMessage);
		};

		const result = await promptCtx(
			this.ctx,
			context.id,
			"host_verify",
			verifyMsgBase,
			send,
			// Nothing is connected while this is read: the verifier refused the
			// key and the client was destroyed. Comparing a fingerprint against
			// another source takes as long as it takes.
			null,
		);
		if (clearOnSettle) {
			clearContext(this.ctx, context.id, send);
		}

		// promptCtx resolves null on timeout (clearContext / send failure).
		if (result === null) {
			diagnose(this.ctx, "warn", "ssh-connection: HOST_VERIFY timeout, rejecting", {
				hostId,
				hostname,
			});
			return "reject";
		}
		return result as "trust_permanent" | "trust_once" | "reject";
	}

	/**
	 * Resolve a pending host-key-mismatch prompt.
	 * Called by WsHandler when HOST_VERIFY_RESPONSE arrives from the UI.
	 */
	handleHostVerifyResponse(
		promptId: string,
		action: "trust_permanent" | "trust_once" | "reject",
		clientId: string,
	): void {
		// Delegate to the PromptContext ops. respond() enforces:
		//   - SEC-003: clientId must match context.routeClientId (current route owner)
		//   - Guard B: ignored if context is CLOSED
		//   - Guard D (epoch): skipped here — HOST_VERIFY_RESPONSE carries no deliveryEpoch
		//     yet (back-compat path; epoch enforcement added when web echoes it).
		// Returns false silently when rejected (wrong client, unknown promptId, etc.).
		respondCtx(this.ctx, promptId, clientId, undefined, action);
	}

	// ─── Agent binary verify ──────────────────────────────────────────────────

	async confirmDaemonMigration(
		client: WsClient,
		hostId: string,
		destination: string,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted || this.ctx.clients.get(client.id) !== client) return false;
		const context = openContext(this.ctx, "daemon_migration", hostId, client.id);
		const send = (id: string, message: Record<string, unknown>) => {
			this.ctx.clients.get(id)?.send(message as unknown as ProtocolMessage);
		};
		const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
		const cancel = () => clearContext(this.ctx, context.id, send);
		timeout.addEventListener("abort", cancel, { once: true });
		try {
			const message: Omit<SshDaemonMigrationConfirmMessage, "promptId" | "deliveryEpoch"> = {
				type: "SSH_DAEMON_MIGRATION_CONFIRM",
				hostId,
				destination,
			};
			return (
				(await promptCtx(this.ctx, context.id, "daemon_migration", message, send, null)) === true
			);
		} finally {
			timeout.removeEventListener("abort", cancel);
			cancel();
		}
	}

	handleDaemonMigrationResponse(client: WsClient, msg: SshDaemonMigrationResponseMessage): void {
		respondCtx(
			this.ctx,
			msg.promptId,
			client.id,
			msg.deliveryEpoch,
			msg.accept,
			"daemon_migration",
		);
	}

	buildBinaryVerifyPrompt(
		client: WsClient,
		ownerAcqId?: string,
		migrationSignal?: AbortSignal,
	): BinaryVerifyPromptFn {
		return async (
			hostId: string,
			hostname: string,
			remotePath: string,
			remoteSha256: string,
			os: HostOs,
			arch: HostArch,
			mismatch: boolean,
			pinnedSha256?: string,
			previousSha256?: string,
		): Promise<"trust_permanent" | "trust_once" | "reject"> => {
			if (
				migrationSignal?.aborted ||
				(migrationSignal && this.ctx.clients.get(client.id) !== client)
			)
				return "reject";
			const context = migrationSignal
				? openContext(this.ctx, "daemon_migration", hostId, client.id)
				: this._getOrOpenSessionPromptContext(ownerAcqId, hostId, client);
			if (!context) return "reject";
			const clearOnSettle = ownerAcqId === undefined;

			// Base payload — prompt() merges the real promptId + deliveryEpoch at send time.
			const verifyMsgBase: Omit<AgentBinaryVerifyMessage, "promptId"> & { promptId: string } = {
				type: "AGENT_BINARY_VERIFY",
				promptId: "", // placeholder; prompt() overwrites with the real promptId
				hostId,
				hostname,
				remotePath,
				remoteSha256,
				os,
				arch,
				mismatch,
				...(pinnedSha256 ? { pinnedSha256 } : {}),
				...(previousSha256 ? { previousSha256 } : {}),
			};

			// send callback: resolve the client from ctx at send time so retargeted sends
			// (after a clientDisconnect retarget) reach the new route owner.
			const send = (routeClientId: string, msg: Record<string, unknown>) => {
				const target = this.ctx.clients.get(routeClientId);
				if (!target) throw new Error("prompt route client disconnected");
				target.send(msg as unknown as AgentBinaryVerifyMessage);
			};

			const cancelMigration = () => clearContext(this.ctx, context.id, send);
			const timeout = migrationSignal
				? AbortSignal.any([migrationSignal, AbortSignal.timeout(120_000)])
				: undefined;
			timeout?.addEventListener("abort", cancelMigration, { once: true });
			const result = await promptCtx(
				this.ctx,
				context.id,
				"agent_verify",
				verifyMsgBase,
				send,
				// The connection that found this binary was closed before the
				// question was asked, so nothing of ours is open on that machine
				// while it is answered (#444).
				null,
			);
			timeout?.removeEventListener("abort", cancelMigration);
			if (clearOnSettle || migrationSignal) {
				clearContext(this.ctx, context.id, send);
			}

			// promptCtx resolves null on timeout (clearContext / send failure).
			if (result === null) {
				diagnose(this.ctx, "warn", "ssh-connection: AGENT_BINARY_VERIFY timeout, rejecting", {
					hostId,
					hostname,
				});
				return "reject";
			}
			return result as "trust_permanent" | "trust_once" | "reject";
		};
	}

	handleAgentVerifyResponse(
		promptId: string,
		action: "trust_permanent" | "trust_once" | "reject",
		clientId: string,
	): void {
		// Delegate to the PromptContext ops. respond() enforces:
		//   - SEC-003: clientId must match context.routeClientId (current route owner)
		//   - Guard B: ignored if context is CLOSED
		//   - Guard D (epoch): skipped here — AGENT_BINARY_VERIFY_RESPONSE carries no
		//     deliveryEpoch yet (back-compat path; epoch enforcement added when web echoes it).
		// Returns false silently when rejected (wrong client, unknown promptId, etc.).
		respondCtx(this.ctx, promptId, clientId, undefined, action);
	}

	/**
	 * Build a cache-only AuthPromptFn for use during non-interactive reconnects.
	 * Returns the cached passphrase if present and unexpired.
	 * On cache miss, throws with a distinct internal reason so callers surface a
	 * meaningful diagnostic rather than the generic "Authentication cancelled"
	 * message — the error still propagates fail-closed (backoff retry / closeSession).
	 * No secret material is included in the error message.
	 *
	 * Each prompt is answered for the host it names, as an interactive prompt is
	 * cached: a host's bastion asks under its own id, for its own key (#609).
	 *
	 * A cached passphrase that did not decrypt the key is dropped, and the
	 * reconnect gives up: nobody is there to type another, and giving the same
	 * one again would ask for ever (#812).
	 */
	buildCacheOnlyPromptAuth(): AuthPromptFn {
		return async (hostId, promptType, _message, options) => {
			if (promptType !== "passphrase") return null;
			if (options?.previousRejected === true) {
				this.ctx.passphraseCache.delete(hostId);
				throw new Error("cached passphrase did not decrypt the key; reconnect needs a new one");
			}
			const cached = this.ctx.passphraseCache.get(hostId);
			if (cached && cached.expiresAt > Date.now()) {
				return cached.secret;
			}
			// Evict the expired entry so it doesn't linger in memory past TTL.
			// Mirror the interactive buildPromptAuth path which also deletes on expiry.
			if (cached) {
				this.ctx.passphraseCache.delete(hostId);
			}
			throw new Error("no cached passphrase for non-interactive reconnect");
		};
	}

	// ─── Reconnect ────────────────────────────────────────────────────────────

	/** Running out of retries says nothing about the terminals a daemon still holds. */
	private giveUpReconnect(hostId: string, sessionId: string): void {
		const session = this.ctx.sessions.get(hostId);
		if (session?.id !== sessionId || this.ctx.agents.get(hostId)?.connected === true) return;
		const keepsTerminals =
			session.sshTerminalsKept ??
			hostKeepsDaemon(
				this.ctx.metaDal.getHost(hostId),
				this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
			);
		if (!keepsTerminals) {
			this.lifecycle.closeSession(hostId, sessionId);
		} else if (session.status === "active") {
			try {
				this.broadcaster.updateSessionStatus(hostId, sessionId, "disconnected");
			} catch (error) {
				diagnose(this.ctx, "warn", "Could not save the session at the reconnect deadline", {
					hostId,
					message: String(error),
				});
			}
		}
	}

	scheduleReconnectAfterClose(hostId: string, sessionId: string, agent: AgentConnection): void {
		const retry = this.inventoryRetry.get(agent);
		if (retry === undefined) {
			this.scheduleReconnect(hostId, sessionId, 0, Date.now());
			return;
		}
		retry.linkLost = true;
		this.inventoryRetry.delete(agent);
		this.scheduleReconnect(hostId, sessionId, retry.attemptIndex + 1, retry.startTime);
	}

	scheduleReconnect(
		hostId: string,
		sessionId: string,
		attemptIndex: number,
		startTime: number,
	): void {
		// This can be called directly from an agent "close" listener. The refusal of a quit
		// or a stop is normal control flow there, not an exception escaping the listener.
		if (this.ctx.stopping || this.ctx.quitState === "QUITTING") return;
		// Its user disconnected it: nothing brings it back but them (#648).
		if (this.ctx.userDisconnectedHosts.has(hostId)) return;
		if (this.ctx.stoppingAgents.has(hostId)) {
			return;
		}
		const reconnectFence = captureQuitFence(this.ctx);
		const elapsed = Date.now() - startTime;
		if (elapsed >= RECONNECT_TIMEOUT_MS) {
			this.giveUpReconnect(hostId, sessionId);
			return;
		}

		const delayMs =
			RECONNECT_BACKOFF_MS[Math.min(attemptIndex, RECONNECT_BACKOFF_MS.length - 1)] ?? 30_000;

		const timer = setTimeout(async () => {
			this.ctx.reconnectTimers.delete(hostId);
			if (this.ctx.stoppingAgents.has(hostId)) return;
			if (this.ctx.agents.get(hostId)?.connected === true) return;

			// Currency check before any async work: bail if session was closed
			// or superseded by a newer session while the timer was pending.
			const session = this.ctx.sessions.get(hostId);
			if (!session || session.status === "closed" || session.id !== sessionId) return;
			// Disconnected by its user while this waited (#648).
			if (this.ctx.userDisconnectedHosts.has(hostId)) return;

			const host = this.ctx.metaDal.getHost(hostId);
			if (!host) {
				// Only close if this is still the session we were reconnecting.
				if (this.ctx.sessions.get(hostId)?.id === sessionId) {
					this.lifecycle.closeSession(hostId, sessionId);
				}
				return;
			}

			// Create an AbortController for this in-flight attempt and register it so
			// closeSession() can abort a start() that is still awaiting the SSH handshake.
			// Invariant 10: the controller is identity-checked so a stale abort cannot
			// clobber a newer reconnect attempt that replaced this one.
			//
			// Abort-before-overwrite: if a prior reconnect attempt registered a controller
			// for this host but never cleared it (e.g. overwritten by a second reconnect
			// path racing in), abort it now so its pending auth prompt is cleared at
			// handoff time — preventing an orphaned PromptContext entry.
			const existingAc = this.ctx.reconnectAbortControllers.get(hostId);
			if (existingAc) existingAc.abort();
			const ac = new AbortController();
			this.ctx.reconnectAbortControllers.set(hostId, ac);
			const retry = { startTime, attemptIndex, linkLost: false };

			try {
				const binaryCache = getBinaryCacheDir();
				const pinnedSha256 = this.ctx.metaDal.getHostAgentSha256(hostId);
				const sessionTrustedAgentSha = this.ctx.trustedAgentSha256.get(hostId);
				const sshHostname = host.sshHost?.includes("@")
					? (host.sshHost.split("@")[1] ?? host.sshHost)
					: (host.sshHost ?? host.label);

				const deployOpts: SshAgentDeployOptions = {
					binaryCache,
					hostname: sshHostname,
					...(pinnedSha256 != null ? { pinnedSha256 } : {}),
					...(sessionTrustedAgentSha != null
						? { sessionTrustedSha256: sessionTrustedAgentSha }
						: {}),
					onOsDetected: (hid, os, arch) => {
						this.ctx.metaDal.updateHostOsArch(hid, os, arch);
					},
					// A reconnect asks nobody: it runs while the person who owns this
					// session may not even be looking. A binary nothing trusts hands
					// back a decision nobody is here to make, and the reconnect gives
					// up rather than deciding for them.
					onAgentPinned: (hid, sha256) => {
						this.ctx.metaDal.updateHostAgentSha256(hid, sha256);
					},
					onSocketForwardingRefused: (reached) => {
						rememberSocketForwardingRefused(this.ctx.socketForwardingRefusals, reached);
					},
					relayFirst: (reached) =>
						socketForwardingRefusedForRoute(reached, this.ctx.socketForwardingRefusals),
				};

				// The same route as the first connection: a host behind a bastion is
				// reached no other way, and dialled directly it failed every attempt
				// until its session gave up (#609). Its key is checked against what
				// is already trusted, and nothing new is pinned here.
				const route = resolveJump(
					host,
					this.ctx.metaDal,
					this.ctx.configResolver?.sshConfig?.trustKnownHosts === true,
				);
				if (route.kind === "refused") {
					console.error(`[lasterm-ssh] cannot reconnect ${hostId}: ${route.message}`);
					this.ctx.logDetail?.recorder.refused(hostId, "jump_host");
					throw new Error(route.message);
				}

				// A host that keeps a daemon is reached through it here too. Built
				// without it, the reconnect after a dropped link ran a new agent on
				// stdio, and the daemon's terminals — the ones #79 keeps alive for
				// exactly this — were left running where nothing could reach them.
				// Through the relay from the start where its server was seen to
				// refuse the forwarding (#755).
				const keepsDaemon = hostKeepsDaemon(
					host,
					this.ctx.configResolver?.sshConfig?.remoteDaemon === true,
				);
				const { selection, peer, reachOnly, changed } = selectSshDaemon(
					this.ctx,
					host,
					session,
					keepsDaemon,
				);
				if (changed && selection.isolated)
					throw new Error("The SSH route changed during recovery.");
				const sshAgent = new SshAgent(
					host,
					this.buildCacheOnlyPromptAuth(),
					deployOpts,
					agentLaunchConfig(this.ctx),
					keepsDaemon,
					reachOnly,
					peer,
					false,
					selection,
				);
				sshAgent.detail = this.ctx.logDetail?.recorder.connection(host.id) ?? null;
				const hostKey = targetRoute(host, (id) => sshAddress(this.ctx.metaDal.getHost(id)));
				const storedFp = this.ctx.metaDal.getHostFingerprint(hostId, hostKey);
				const sessionFp =
					hostKey === null
						? undefined
						: trustedOnceFor(this.ctx.trustedOnceFingerprints, hostId, hostKey);

				// Thread the abort signal into start() so closeSession() can cancel mid-handshake.
				await sshAgent.start(
					storedFp,
					sessionFp,
					ac.signal,
					route.kind === "jump" ? route.jump : undefined,
				);

				// Post-await currency/abort re-check (invariant 10).
				// closeSession() may have fired while start() was awaiting the SSH handshake.
				// Do NOT wire/store/reAttach if the session is no longer current or was aborted.
				if (
					this.ctx.stoppingAgents.has(hostId) ||
					ac.signal.aborted ||
					this.ctx.reconnectAbortControllers.get(hostId) !== ac ||
					this.ctx.sessions.get(hostId)?.id !== sessionId
				) {
					sshAgent.close();
					return;
				}

				if (sshAgent.usedRemoteDaemon) this.inventoryRetry.set(sshAgent, retry);
				const finishing = this.agentMgr.finishSshConnection(
					host,
					sessionId,
					sshAgent,
					true,
					reconnectFence,
					ac.signal,
				);
				if (finishing !== undefined) await finishing;

				// A daemon still holds its terminals: take them up as they are. Only
				// an agent this connection started has nothing, and gets them again.
				const adopted = await this.lifecycle.adoptWhatTheDaemonHolds(hostId, sshAgent);
				// The daemon channel can close before the SSH client emits its close.
				// Keep the budget available to that event until recovery finishes on a live link.
				if (ac.signal.aborted || !sshAgent.connected || this.ctx.agents.get(hostId) !== sshAgent)
					return;
				this.inventoryRetry.delete(sshAgent);
				if (!adopted) {
					this.lifecycle.reAttachChannels(hostId, sessionId, sshAgent);
				}
				this.connectionAccepted(hostId, sshAgent);
			} catch {
				// If the attempt was aborted by closeSession(), do nothing — session is already closed.
				if (ac.signal.aborted || retry.linkLost) return;

				const nextElapsed = Date.now() - startTime;
				if (nextElapsed >= RECONNECT_TIMEOUT_MS) {
					this.giveUpReconnect(hostId, sessionId);
				} else {
					this.scheduleReconnect(hostId, sessionId, attemptIndex + 1, startTime);
				}
			} finally {
				if (this.ctx.reconnectAbortControllers.get(hostId) === ac) {
					this.ctx.reconnectAbortControllers.delete(hostId);
				}
			}
		}, delayMs);
		this.ctx.reconnectTimers.set(hostId, timer);
	}

	// ─── Test connect ─────────────────────────────────────────────────────────

	async handleTestConnect(clientId: string, msg: TestConnectMessage): Promise<void> {
		const client = this.ctx.clients.get(clientId);
		if (!client) return;
		const parsed = parseSshHost(msg.hostname);

		// ── Task 2: Test-connect isolation (invariant 1) ──────────────────────────
		// Open a dedicated "test" PromptContext scoped to this client and this request.
		// A concurrent TEST_CONNECT from another client cannot touch this context.
		// The context is always cleared (via clearContext) on success, failure, or timeout.
		const testCtx = openContext(this.ctx, "test", msg.hostId, clientId);
		const testCtxId = testCtx.id;

		const deliverySend = (routeClientId: string, m: Record<string, unknown>) => {
			const target = this.ctx.clients.get(routeClientId);
			if (!target) throw new Error("prompt route client disconnected");
			target.send(m as unknown as AuthPromptMessage);
		};
		const clearSend = (routeClientId: string, m: Record<string, unknown>) => {
			this.ctx.clients.get(routeClientId)?.send(m as unknown as AuthPromptMessage);
		};

		// Build a promptAuth that uses the "test" PromptContext instead of the legacy path.
		const promptAuth: AuthPromptFn = async (hostId, promptType, message) => {
			const promptMsgBase: Omit<AuthPromptMessage, "promptId" | "deliveryEpoch"> = {
				type: "AUTH_PROMPT",
				hostId,
				promptType,
				message,
			};

			const result = await promptCtx(
				this.ctx,
				testCtxId,
				"passphrase",
				promptMsgBase,
				deliverySend,
				// Asked before the dial, like the one above.
				null,
			);
			return result as string | null;
		};

		// The key prompt belongs to the same test context as the passphrase one.
		const verifyHostKey: HostKeyVerifyFn = async (
			oldFingerprint,
			newFingerprint,
			firstConnect,
			knownHosts,
		) => {
			const result = await promptCtx(
				this.ctx,
				testCtxId,
				"host_verify",
				{
					type: "HOST_VERIFY",
					hostId: msg.hostId,
					hostname: msg.port === 22 ? parsed.hostname : `${parsed.hostname}:${msg.port}`,
					fingerprint: newFingerprint,
					algorithm: "SHA256",
					...(oldFingerprint ? { oldFingerprint } : {}),
					promptId: "",
					...(firstConnect ? { firstConnect: true } : {}),
					...(knownHosts ? { knownHosts } : {}),
				},
				deliverySend,
				// The same question as the one above, asked while testing a host:
				// the key was refused, so nothing is connected while it is read.
				null,
			);
			return (result ?? "reject") as "trust_permanent" | "trust_once" | "reject";
		};

		try {
			const result = await this._testSshConnectivity(msg, promptAuth, verifyHostKey, parsed);
			if (result.ok) {
				client.send({
					type: "TEST_CONNECT_OK",
					hostId: msg.hostId,
					...(result.platform ? { platform: result.platform } : {}),
				});
			} else {
				client.send({
					type: "TEST_CONNECT_FAIL",
					hostId: msg.hostId,
					message: result.message ?? "Connection failed",
				});
			}
		} catch (err) {
			client.send({
				type: "TEST_CONNECT_FAIL",
				hostId: msg.hostId,
				message: err instanceof Error ? err.message : "Connection test failed",
				// The person cancelled the password or passphrase asked for:
				// nothing failed, and the test ends without a result (#815).
				...(err instanceof AuthCancelledError ? { code: err.code } : {}),
			});
		} finally {
			// Guard E: clear the test context on every terminal path.
			clearContext(this.ctx, testCtxId, clearSend);
		}
	}

	/**
	 * The test goes through the host key check a session does: without it, it
	 * authenticated, with a password when so configured, to a server whose
	 * identity nobody had checked. A known key is accepted; an unknown or changed
	 * one is put to the user, and the connection is retried under their decision.
	 */
	private async _testSshConnectivity(
		msg: TestConnectMessage,
		promptAuth: AuthPromptFn,
		verifyHostKey: HostKeyVerifyFn,
		parsed: ReturnType<typeof parseSshHost>,
	): Promise<TestConnectResult> {
		const username = msg.sshUser || parsed.username || process.env.USER || "root";
		const saved = this.ctx.metaDal.getHost(msg.hostId);
		const declaration = {
			id: msg.hostId,
			type: "ssh" as const,
			sshHost: msg.hostname,
			sshPort: msg.port,
			sshProxyHostId: msg.sshProxyHostId ?? null,
			sshProxySpec: msg.sshProxySpec ?? null,
			sshProxyUser: msg.sshProxyUser ?? null,
			sshProxyPort: msg.sshProxyPort ?? null,
		};
		const lookup = (id: string) => sshAddress(this.ctx.metaDal.getHost(id));
		const hostKey = targetRoute(declaration, lookup);
		const savedRoute =
			saved !== undefined && hostKey !== null && targetRoute(saved, lookup) === hostKey;
		const resolution = resolveJump(
			{
				id: msg.hostId,
				sshHost: msg.hostname,
				sshUser: msg.sshUser || null,
				sshProxyHostId: msg.sshProxyHostId ?? null,
				sshProxySpec: msg.sshProxySpec ?? null,
				sshProxyUser: msg.sshProxyUser ?? null,
				sshProxyPort: msg.sshProxyPort ?? null,
				sshProxyFingerprint: savedRoute ? (saved.sshProxyFingerprint ?? null) : null,
			},
			this.ctx.metaDal,
			this.ctx.configResolver?.sshConfig?.trustKnownHosts === true,
		);
		if (resolution.kind === "refused") return { ok: false, message: resolution.message };
		const jump = resolution.kind === "jump" ? resolution.jump : undefined;
		const jumpAuth = jump ? await buildJumpAuth(jump, promptAuth) : undefined;
		// The alias the request carries for an entry picked from ~/.ssh/config,
		// else the saved host's while its route is unchanged (#1037).
		const sshConfigHost = msg.sshConfigHost ?? (savedRoute ? saved.sshConfigHost : undefined);
		const namesToLookUp = [parsed.hostname, sshConfigHost].filter(
			(name): name is string => typeof name === "string" && name.length > 0,
		);
		// The form's connection timeout, else ~/.ssh/config's for the saved host's
		// alias, which an edit keeps whatever else it changes, then the hostname
		// (#1034). An unsaved host has no alias here.
		const connectTimeoutMs = connectTimeoutMsFor(
			{
				connectTimeoutSeconds: msg.connectTimeoutSeconds ?? null,
				sshConfigHost: saved?.sshConfigHost ?? null,
			},
			parsed.hostname,
		);
		let successfulJumpFingerprint: string | undefined;
		const attemptOnce = async (trusted: ReadonlySet<string>) => {
			if (!jump || !jumpAuth)
				return attemptSshTest(connectConfig, trusted, probePlatform, undefined, namesToLookUp);
			const route = await openJumpRoute({
				jump: jump.jump,
				knownHostsNames: jump.knownHostsNames,
				auth: jumpAuth as Record<string, unknown>,
				pinnedFingerprint: jump.pinnedFingerprint,
				trustKnownHosts: jump.trustKnownHosts,
				destination: { host: parsed.hostname, port: msg.port },
				...(connectTimeoutMs === undefined
					? { timeoutMs: SSH_TEST_TIMEOUT_MS }
					: { waitTimeoutMs: connectTimeoutMs }),
			});
			try {
				const result = await attemptSshTest(
					{ ...connectConfig, sock: route.stream },
					trusted,
					probePlatform,
					undefined,
					namesToLookUp,
				);
				if (result.result.ok) successfulJumpFingerprint = route.fingerprint;
				return result;
			} finally {
				route.close();
			}
		};
		// A password the target or its jump refused is asked for again, saying so,
		// and the test dialled again under the same trust, until one is taken or
		// the person cancels (#815). So is a key's passphrase, once the agent that
		// was to sign with it did not (#876).
		const attempt = async (trusted: ReadonlySet<string>) => {
			for (;;) {
				let retry: AskAgainError;
				try {
					const outcome = await attemptOnce(trusted);
					if (outcome.askAgain === undefined) return outcome;
					retry = outcome.askAgain;
				} catch (err) {
					if (!(err instanceof AskAgainError)) throw err;
					retry = err;
				}
				await retry.askAgain();
			}
		};
		const finish = (result: TestConnectResult): TestConnectResult => {
			if (
				result.ok &&
				jump &&
				!jump.pinnedFingerprint &&
				successfulJumpFingerprint &&
				(jump.pinTo.kind === "host" || savedRoute)
			) {
				if (!pinJumpKey(this.ctx.metaDal, jump, successfulJumpFingerprint, hostKey))
					return { ok: false, message: "The host changed while connecting. Connect again." };
			}
			return result;
		};

		let connectConfig: SshConnectConfig;
		try {
			connectConfig = await buildSshConnectConfig(
				{
					method: msg.sshAuth,
					keyPath: msg.sshKeyPath,
					sshConfigHost,
				},
				parsed.hostname,
				msg.port,
				username,
				promptAuth,
				msg.hostId,
			);
		} catch (err) {
			// A cancel is said as one (`handleTestConnect`, #815).
			if (err instanceof AuthCancelledError) throw err;
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Authentication error",
			};
		}
		connectConfig.readyTimeout = connectTimeoutMs ?? SSH_TEST_TIMEOUT_MS;

		const storedFingerprint = savedRoute
			? this.ctx.metaDal.getHostFingerprint(msg.hostId, hostKey)
			: null;
		const trusted = new Set<string>();
		if (storedFingerprint) trusted.add(storedFingerprint);
		const sessionTrusted =
			hostKey === null
				? undefined
				: trustedOnceFor(this.ctx.trustedOnceFingerprints, msg.hostId, hostKey);
		if (sessionTrusted) trusted.add(sessionTrusted);

		const first = await attempt(trusted);
		if (first.unverifiedFingerprint === undefined) return finish(first.result);

		const fingerprint = first.unverifiedFingerprint;
		// What this machine's known_hosts says about the key, under the names the
		// test looks it up by, as a session reads it (#1217). A revocation found
		// only now (a file changed, or became readable, since the attempt) refuses.
		const knownHostsSources = readUserKnownHosts();
		const verdict = judgeAgainstKnownHosts(
			fingerprint,
			namesToLookUp.flatMap((name) => findKnownHostKeys(name, msg.port, knownHostsSources)),
		);
		if (verdict.kind === "revoked")
			return {
				ok: false,
				message: `This host's key is marked @revoked in ${verdict.file}:${verdict.line}. Refusing to connect.`,
			};
		const hostChanged = { ok: false, message: "The host changed while connecting. Connect again." };
		if (
			storedFingerprint === null &&
			verdict.kind === "trusted" &&
			this.ctx.configResolver?.sshConfig?.trustKnownHosts === true
		) {
			// Trusted there, and the person has said that is reason enough: accepted
			// without asking, as a session accepts it. Pinned on the saved host's own
			// route only, never over a pin written meanwhile. Elsewhere it lets this
			// retry through and is kept nowhere, not even for this host and route in
			// the run-long cache: a key nobody was asked about is never cached.
			if (savedRoute) {
				const pinned = this.ctx.metaDal.getHostFingerprint(msg.hostId, hostKey);
				if (pinned !== null && pinned !== fingerprint) return hostChanged;
				if (!this.ctx.metaDal.updateHostFingerprint(msg.hostId, fingerprint, hostKey))
					return hostChanged;
			}
		} else {
			const action = await verifyHostKey(
				storedFingerprint ?? "",
				fingerprint,
				storedFingerprint === null,
				verdict.kind === "trusted" || verdict.kind === "other-key"
					? { verdict: verdict.kind, file: verdict.file, line: verdict.line }
					: undefined,
			);
			if (action === "reject") return { ok: false, message: "SSH host key rejected" };
			if (action === "trust_permanent" && savedRoute) {
				if (!this.ctx.metaDal.updateHostFingerprint(msg.hostId, fingerprint, hostKey))
					return hostChanged;
			} else if (hostKey !== null) {
				trustOnce(this.ctx.trustedOnceFingerprints, msg.hostId, hostKey, fingerprint);
			}
		}

		const second = await attempt(new Set([fingerprint]));
		if (second.unverifiedFingerprint !== undefined) {
			return { ok: false, message: "SSH host key changed during the test" };
		}
		return finish(second.result);
	}
}

type SshConnectConfig = Parameters<InstanceType<typeof SshClient>["connect"]>[0];

type TestConnectResult = { ok: boolean; message?: string; platform?: TestConnectPlatform };

/** Read the remote system, and the hub's agent for it, once the test has connected. */
function probePlatform(client: SshClient): Promise<TestConnectPlatform | undefined> {
	return probeTestConnectPlatform(
		client,
		async (os, arch) =>
			(await computeTargetStatus()).targets.find((row) => row.os === os && row.arch === arch)
				?.status,
		HUB_VERSION,
	);
}

type HostKeyVerifyFn = (
	oldFingerprint: string,
	newFingerprint: string,
	firstConnect: boolean,
	knownHosts?: HostVerifyMessage["knownHosts"],
) => Promise<"trust_permanent" | "trust_once" | "reject">;

const SSH_TEST_TIMEOUT_MS = 10_000;

/**
 * One bounded connection attempt. A server key outside `trusted` ends it with
 * that key's fingerprint, before any authentication is sent. A password the
 * server refused ends it with that refusal, for the caller to ask again (#815),
 * and so does an agent that did not sign with the key, for the caller to ask
 * for the key's passphrase (#876).
 */
export function attemptSshTest(
	connectConfig: SshConnectConfig,
	trusted: ReadonlySet<string>,
	probe?: (client: SshClient) => Promise<TestConnectPlatform | undefined>,
	createClient: () => SshClient = () => new SshClient(),
	names: readonly string[] = connectConfig.host ? [connectConfig.host] : [],
): Promise<{
	result: TestConnectResult;
	unverifiedFingerprint?: string;
	askAgain?: AskAgainError;
}> {
	const sshClient = createClient();
	let unverifiedFingerprint: string | undefined;
	let askAgain: AskAgainError | undefined;
	let revoked: { file: string; line: number } | undefined;
	const config: SshConnectConfig = {
		...connectConfig,
		// Bounded on its own, well within the keepalive's minute; carried all the
		// same, so that no connection the hub opens goes without it (#607).
		...SSH_KEEPALIVE,
		hostVerifier: ((key: Buffer) => {
			const fingerprint = fingerprintOf(key);
			revoked = findHostKeyRevocation(fingerprint, names, connectConfig.port ?? 22);
			if (revoked) return false;
			if (trusted.has(fingerprint)) return true;
			unverifiedFingerprint = fingerprint;
			return false;
		}) as NonNullable<SshConnectConfig["hostVerifier"]>,
	};

	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: TestConnectResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				result,
				...(unverifiedFingerprint !== undefined && { unverifiedFingerprint }),
				...(askAgain !== undefined && { askAgain }),
			});
		};
		const timer = setTimeout(() => {
			sshClient.destroy();
			finish({ ok: false, message: "Connection timed out" });
		}, connectConfig.readyTimeout ?? SSH_TEST_TIMEOUT_MS);

		sshClient.on("ready", () => {
			// Connected: what is left is reading the remote system, under its own bounds.
			clearTimeout(timer);
			void (probe ? probe(sshClient).catch(() => undefined) : Promise.resolve(undefined)).then(
				(platform) => {
					sshClient.end();
					finish(platform ? { ok: true, platform } : { ok: true });
				},
			);
		});

		sshClient.on("error", (err: Error) => {
			if (revoked) {
				sshClient.end();
				finish({
					ok: false,
					message: `This host's key is marked @revoked in ${revoked.file}:${revoked.line}. Refusing to connect.`,
				});
				return;
			}
			if (unverifiedFingerprint !== undefined) {
				sshClient.end();
				finish({ ok: false, message: "SSH host key not trusted" });
				return;
			}
			askAgain =
				passwordRefusal(connectConfig, err) ?? agentSignerFailure(connectConfig) ?? undefined;
			const errMsg = err.message ?? "Unknown error";
			const lower = errMsg.toLowerCase();
			if (
				errMsg.includes("ECONNREFUSED") ||
				errMsg.includes("ETIMEDOUT") ||
				errMsg.includes("EHOSTUNREACH") ||
				errMsg.includes("ENOTFOUND")
			) {
				finish({ ok: false, message: errMsg });
			} else if (
				lower.includes("authentication") ||
				lower.includes("permission denied") ||
				lower.includes("publickey") ||
				lower.includes("keyboard-interactive") ||
				lower.includes("all configured authentication methods failed")
			) {
				sshClient.end();
				finish({ ok: false, message: "Authentication failed" });
			} else {
				sshClient.end();
				finish({ ok: false, message: errMsg });
			}
		});

		try {
			connectWithoutDelay(sshClient, config);
		} catch (err) {
			finish({
				ok: false,
				message: err instanceof Error ? err.message : "Connection failed",
			});
		}
	});
}
