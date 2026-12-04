import { buildChannel, type Host } from "@lasterm/shared";
import { sshAddress, targetRoute } from "../ssh-route.js";
import { remoteDaemonPaths } from "./remote-daemon.js";
import {
	hasLiveHostTerminals,
	holdsSshDaemonTerminals,
	type SessionMetaDAL,
	type SessionState,
	type SharedSessionContext,
	type SshDaemonPeer,
} from "./session-context.js";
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
	ctx: Pick<SharedSessionContext, "channels" | "metaDal">,
	host: Host,
	session: SessionState | undefined,
	keepsDaemon: boolean,
	intent: "ordinary" | "host-action" | "new-terminal" = "ordinary",
): {
	selection: SshDaemonSelection;
	peer: SshDaemonPeer | undefined;
	reachOnly: boolean;
	resumeHeld: boolean;
	changed: boolean;
} {
	const dal = ctx.metaDal;
	const channel = buildChannel();
	const saved = dal.sessions.sshDaemonEndpoint(host.id);
	const here = saved?.route === sshDaemonRoute(dal, host) ? saved : undefined;
	const hasLive = hasLiveHostTerminals(ctx, host.id);
	const resumeHeld =
		holdsSshDaemonTerminals(ctx, session) ||
		(keepsDaemon &&
			session?.sshTerminalsKept === undefined &&
			hasLive &&
			(channel === "dev" || intent === "host-action"));
	const isolated =
		keepsDaemon &&
		here !== undefined &&
		(here.recovering === 1 || (here.recovering === 2 && intent !== "new-terminal"));
	const selected = resumeHeld ? saved : isolated ? here : undefined;
	if (selected !== undefined) {
		return {
			selection: {
				channel: selected.channel,
				...(selected.dir.startsWith("/") && { paths: remoteDaemonPaths(selected.dir) }),
				recovering: selected.recovering === 1,
				isolated: selected.recovering !== 0,
				...(selected.recovering === 1 &&
					selected.launchDeadline != null && {
						launchDeadline: selected.launchDeadline,
					}),
			},
			peer: selected,
			reachOnly: true,
			resumeHeld,
			changed: here === undefined,
		};
	}
	return {
		selection: { channel: resumeHeld && saved === undefined ? "release" : channel },
		peer: resumeHeld ? session?.sshDaemonPeer : undefined,
		reachOnly: resumeHeld,
		resumeHeld,
		changed: false,
	};
}
