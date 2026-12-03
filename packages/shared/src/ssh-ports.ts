export interface SshPortInput {
	local_port: number;
	remote_host: string;
	remote_port: number;
	enabled: boolean;
}

export type SshPortStatus =
	| "disabled"
	| "waiting"
	| "reconnect_required"
	| "starting"
	| "listening"
	| "port_in_use"
	| "listen_failed";

export interface SshPortView extends SshPortInput {
	id: string;
	status: SshPortStatus;
}

export type SshPortDiagnostic =
	| "forwarding_denied"
	| "destination_failed"
	| "timeout"
	| "busy"
	| "other";

export interface SshPortTestResult {
	result: "connected" | "failed" | "unavailable";
	checked_at: string;
	diagnostic?: SshPortDiagnostic | "stale" | "reconnect_required";
}
