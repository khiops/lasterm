import type { AgentBinaryVerifyMessage, SshDaemonMigrationConfirmMessage } from "@lasterm/shared";
import { defineStore } from "pinia";
import { ref } from "vue";
import { usePromptQueue } from "../composables/usePromptQueue.js";
import type { IWsClient } from "../services/ws-client.js";

/**
 * Agent-verify store — receives AGENT_BINARY_VERIFY from the hub,
 * surfaces the AgentBinaryVerify dialog to the user, and sends back
 * AGENT_BINARY_VERIFY_RESPONSE (trust_permanent, trust_once, or reject).
 * Also surfaces AGENT_NOT_AVAILABLE deploy errors.
 */

export interface AgentVerifyRequest extends AgentBinaryVerifyMessage {}

export const useAgentVerifyStore = defineStore("agentVerify", () => {
	const {
		currentPrompt,
		enqueue,
		handlePromptCancel,
		pendingPrompts,
		resolveHead,
		withHeadPrompt,
	} = usePromptQueue<AgentVerifyRequest>({
		stalePromptWarning: "[agent-verify] ignoring stale prompt action",
	});
	const deployError = ref<{ message: string; hostId?: string } | null>(null);
	const migration = usePromptQueue<SshDaemonMigrationConfirmMessage>();
	let _wsClient: IWsClient | null = null;

	function setWsClient(client: IWsClient): void {
		_wsClient = client;
	}

	function handleAgentVerify(msg: AgentBinaryVerifyMessage): void {
		enqueue({ ...msg });
	}

	function handleDeployError(message: string, hostId?: string): void {
		deployError.value = { message, ...(hostId !== undefined ? { hostId } : {}) };
	}

	function clearDeployError(): void {
		deployError.value = null;
	}

	function clearPrompts(): void {
		pendingPrompts.value = [];
		migration.pendingPrompts.value = [];
	}

	function cancelPrompt(promptId: string): void {
		handlePromptCancel(promptId);
		migration.handlePromptCancel(promptId);
	}

	function respondToMigration(accept: boolean): void {
		const request = migration.resolveHead();
		if (!request) return;
		_wsClient?.send({
			type: "SSH_DAEMON_MIGRATION_RESPONSE",
			promptId: request.promptId,
			deliveryEpoch: request.deliveryEpoch,
			accept,
		});
	}

	function respond(action: "trust_permanent" | "trust_once" | "reject", promptId?: string): void {
		withHeadPrompt(
			promptId,
			(req) => {
				_wsClient?.send({
					type: "AGENT_BINARY_VERIFY_RESPONSE",
					promptId: req.promptId,
					action,
				});
				resolveHead();
			},
			action,
		);
	}

	function trustPermanently(promptId?: string): void {
		respond("trust_permanent", promptId);
	}

	function trustOnce(promptId?: string): void {
		respond("trust_once", promptId);
	}

	function reject(promptId?: string): void {
		respond("reject", promptId);
	}

	function dismiss(promptId?: string): void {
		withHeadPrompt(
			promptId,
			() => {
				resolveHead();
			},
			"dismiss",
		);
	}

	return {
		currentPrompt,
		deployError,
		setWsClient,
		handleAgentVerify,
		handlePromptCancel: cancelPrompt,
		pendingMigration: migration.currentPrompt,
		queueMigration: migration.enqueue,
		respondToMigration,
		handleDeployError,
		clearDeployError,
		clearPrompts,
		respond,
		trustPermanently,
		trustOnce,
		reject,
		dismiss,
	};
});
