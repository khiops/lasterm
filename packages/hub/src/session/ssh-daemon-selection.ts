import { buildChannel, type Host } from "@lasterm/shared";
import { sshAddress, targetRoute } from "../ssh-route.js";
import { remoteDaemonPaths } from "./remote-daemon.js";
import type { SessionMetaDAL, SshDaemonPeer } from "./session-context.js";
import type { SshDaemonSelection } from "./ssh-agent.js";

type DaemonMetadata = Pick<SessionMetaDAL, "getHost" | "sessions">;

export function sshDaemonRoute(dal: DaemonMetadata, host: Host): string {
	const target = targetRoute(host, (id) => sshAddress(dal.getHost(id)));
	return JSON.stringify([
		target,
		host.sshUser ?? null,
		host.sshConfigHost ?? null,
		host.sshProxyUser ?? null,
	]);
}

export function selectSshDaemon(
	dal: DaemonMetadata,
	host: Host,
	resumeHeld: boolean,
	previousPeer: SshDaemonPeer | undefined,
	keepsDaemon: boolean,
): {
	selection: SshDaemonSelection;
	peer: SshDaemonPeer | undefined;
	reachOnly: boolean;
	changed: boolean;
} {
	const saved = dal.sessions.sshDaemonEndpoint(host.id);
	const here = saved?.route === sshDaemonRoute(dal, host) ? saved : undefined;
	const isolated = keepsDaemon && here !== undefined && here.recovering !== 0;
	const selected = resumeHeld ? saved : isolated ? here : undefined;
	if (selected !== undefined) {
		return {
			selection: {
				channel: selected.channel,
				...(selected.dir.startsWith("/") && { paths: remoteDaemonPaths(selected.dir) }),
				recovering: selected.recovering === 1,
				...(selected.recovering === 1 &&
					selected.launchDeadline != null && {
						launchDeadline: selected.launchDeadline,
					}),
			},
			peer: selected,
			reachOnly: true,
			changed: here === undefined,
		};
	}
	return {
		selection: { channel: resumeHeld && saved === undefined ? "release" : buildChannel() },
		peer: resumeHeld ? previousPeer : undefined,
		reachOnly: resumeHeld,
		changed: false,
	};
}
