import type { Host } from "@lasterm/shared";
import { parseSshHost } from "../ssh-route.js";
import { type JumpHosts, type ResolvedJump, resolveJump } from "./proxy-jump.js";

/** Match what the connection dials, including the effective account at each hop. */
export function forwardingRoute(host: Host, jump?: ResolvedJump["jump"]): string | null {
	if (host.type !== "ssh" || !host.sshHost) return null;
	const address = parseSshHost(host.sshHost);
	return JSON.stringify([
		address.hostname,
		host.sshPort ?? 22,
		host.sshUser || address.username,
		jump ? [jump.host, jump.port, jump.username] : null,
	]);
}

export function savedForwardingRoute(host: Host, hosts: JumpHosts): string | null {
	const jump = resolveJump(host, hosts, false);
	if (jump.kind === "refused") return null;
	return forwardingRoute(host, jump.kind === "jump" ? jump.jump.jump : undefined);
}
