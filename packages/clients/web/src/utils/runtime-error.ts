import { ErrorCode } from "@lasterm/shared";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { runtimeErrorMessages as copy } from "../i18n/runtime-error-messages.js";

/** The error's data, held separately from the language used to show it. */
export interface RuntimeDiagnostic {
	readonly code?: string | null | undefined;
	readonly detail?: string | undefined;
	readonly status?: number | undefined;
}

export function runtimeDiagnostic(error: unknown): RuntimeDiagnostic {
	const candidate = error as { code?: unknown; message?: unknown } | null;
	return {
		code: typeof candidate?.code === "string" ? candidate.code : undefined,
		detail: typeof candidate?.message === "string" ? candidate.message : String(error),
	};
}

export function runtimeException(code: string, detail: string): Error & { code: string } {
	return Object.assign(new Error(detail), { code });
}

const known: Readonly<Record<string, LocalizedMessage>> = {
	[ErrorCode.AUTH_REQUIRED]: copy.authentication,
	[ErrorCode.AUTH_INVALID]: copy.authentication,
	[ErrorCode.HOST_NOT_FOUND]: copy.hostNotFound,
	[ErrorCode.HOST_UNREACHABLE]: copy.hostUnreachable,
	[ErrorCode.HOST_NOT_CONNECTED]: copy.hostNotConnected,
	[ErrorCode.HOST_BUSY]: copy.hostBusy,
	[ErrorCode.SSH_FAILED]: copy.sshFailed,
	SSH_CONNECT_FAILED: copy.sshFailed,
	SSH_JUMP_UNUSABLE: copy.sshJump,
	SSH_HOST_KEY_REJECTED: copy.keyRejected,
	SSH_HOST_KEY_REVOKED: copy.keyRevoked,
	[ErrorCode.SHELL_NOT_FOUND]: copy.shellNotFound,
	[ErrorCode.PTY_SPAWN_FAILED]: copy.spawnFailed,
	SPAWN_FAILED: copy.spawnFailed,
	[ErrorCode.PERMISSION_DENIED]: copy.permissionDenied,
	[ErrorCode.AGENT_ERROR]: copy.agentFailed,
	AGENT_NOT_REPLACED: copy.agentFailed,
	[ErrorCode.AGENT_TIMEOUT]: copy.agentTimeout,
	[ErrorCode.NOT_SSH_HOST]: copy.localHost,
	[ErrorCode.DAEMON_NOT_POSSIBLE]: copy.daemonUnknown,
	[ErrorCode.NO_AGENT_RUNNING]: copy.noAgent,
	[ErrorCode.DAEMON_UNREACHABLE]: copy.daemonUnreachable,
	[ErrorCode.AGENT_REFUSED_HUB]: copy.agentRefusedHub,
	[ErrorCode.HOST_CHANGED]: copy.hostChanged,
	[ErrorCode.DAEMON_CONNECTED]: copy.daemonConnected,
	[ErrorCode.NO_DAEMON_CONNECTION]: copy.noDaemonConnection,
	[ErrorCode.AGENT_UPDATE_STORE_ONLY]: copy.agentUpdateStoreOnly,
	[ErrorCode.OTHER_HOST_TERMINALS]: copy.agentHasOtherTerminals,
	[ErrorCode.OTHER_HUBS_HOLD_CHANNELS]: copy.agentHasOtherTerminals,
	[ErrorCode.TERMINALS_SHOWN_ENDED]: copy.agentHasOtherTerminals,
	[ErrorCode.AGENT_INVENTORY_UNKNOWN]: copy.agentInventoryUnknown,
	[ErrorCode.SSH_PORTS_ROUTE_CHANGED]: copy.sshPortsRouteChanged,
	SSH_PORT_CLAIMED: copy.sshPortClaimed,
	SPAWN_TIMEOUT: copy.spawnTimeout,
	ATTACH_TIMEOUT: copy.attachTimeout,
	AUTH_PROMPT_TIMEOUT: copy.promptTimeout,
	HOST_CONNECT_TIMEOUT: copy.connectingTimeout,
	HOST_CONNECT_LOST: copy.connectionLost,
	LOCAL_ONLY_SPAWN: copy.localFolder,
};

export function isRuntimeCode(code: string): boolean {
	return Object.hasOwn(known, code);
}

/** Localize the application explanation. The original diagnostic remains interpolation data. */
export function runtimeErrorText(
	locale: string,
	diagnostic: RuntimeDiagnostic,
	fallback: LocalizedMessage = copy.actionFailed,
): string {
	const { code, detail, status } = diagnostic;
	if (locale === "en-US" && detail) return detail;

	const label = code && isRuntimeCode(code) ? known[code] : undefined;
	const summary = message(locale, label ?? fallback);
	if (detail && detail !== label?.[0] && detail !== `The hub answered ${status}.`) {
		return message(locale, copy.withDetail, { summary, detail });
	}
	if (!label && status !== undefined) return message(locale, copy.hubStatus, { status });
	return summary;
}
