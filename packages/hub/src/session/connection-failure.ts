import type { FailureCategory } from "../logging/detail-recorder.js";
import { AgentRefusedHub } from "./agent-connection.js";
import { AgentBinaryDecisionNeeded, DeployError } from "./agent-deployer.js";
import { AuthCancelledError, HostKeyRejectedError } from "./auth-cancelled.js";
import { JumpRefusedError } from "./jump-connection.js";
import { HubQuittingError } from "./quit-fence.js";
import { NoRunningDaemon } from "./remote-daemon.js";

/** The agent could not be put on the host, or not verified there. */
export class AgentDeploymentFailed extends Error {
	constructor(reason: string) {
		super(`Agent deployment failed: ${reason}`);
	}
}

/** Mark an error of a wait of this hub's own as one. */
export function timedOut(error: Error): Error {
	return Object.assign(error, { code: "ETIMEDOUT" });
}

const NETWORK_CODES: ReadonlySet<unknown> = new Set([
	"EAI_AGAIN",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
]);

/**
 * Why a connection to an agent failed, for detailed logging: a category, since
 * the error's own words can be the other side's (SECURITY.md § 7.2).
 *
 * @param otherwise - What an error with no category of its own is: it depends on
 *   how far the connection had come.
 */
export function failureCategory(error: unknown, otherwise: FailureCategory): FailureCategory {
	if (error instanceof HubQuittingError) return "aborted";
	if (error instanceof AuthCancelledError) return "authentication";
	if (error instanceof HostKeyRejectedError) return "host_key";
	if (error instanceof JumpRefusedError) return "jump_host";
	if (error instanceof AgentRefusedHub) return "agent_refused_hub";
	if (error instanceof NoRunningDaemon) return "agent_missing";
	if (
		error instanceof AgentDeploymentFailed ||
		error instanceof AgentBinaryDecisionNeeded ||
		error instanceof DeployError
	) {
		return "agent_deploy";
	}
	const { name, code, level } = (error ?? {}) as {
		name?: unknown;
		code?: unknown;
		level?: unknown;
	};
	if (name === "AbortError") return "aborted";
	// What ssh2 says of its own errors.
	if (level === "client-authentication") return "authentication";
	if (level === "client-timeout" || code === "ETIMEDOUT") return "timeout";
	if (level === "client-socket" || NETWORK_CODES.has(code)) return "network";
	return otherwise;
}
