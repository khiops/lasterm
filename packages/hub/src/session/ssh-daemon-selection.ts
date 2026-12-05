import { buildChannel, type Host } from "@lasterm/shared";
import { sshAddress, targetRoute } from "../ssh-route.js";
import { remoteDaemonPaths } from "./remote-daemon.js";
import {
	hasLiveHostTerminals,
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
	intent: "ordinary" | "host-action" | "daemon-only" = "ordinary",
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
	const route = sshDaemonRoute(dal, host);
	const here = saved?.route === route ? saved : undefined;
	const mayHoldTerminals =
		session?.sshTerminalsKept === true ||
		(keepsDaemon &&
			session?.sshTerminalsKept === undefined &&
			(channel === "dev" ||
				intent === "host-action" ||
				(saved !== undefined && saved.recovering !== 0)));
	const pending = saved?.migrationState === "pending";
	const hasLiveTerminals =
		(mayHoldTerminals || (pending && !keepsDaemon)) && hasLiveHostTerminals(ctx, host.id);
	const resumeHeld = mayHoldTerminals && hasLiveTerminals;
	const useMigrationEndpoint =
		(pending && (keepsDaemon || hasLiveTerminals)) ||
		(intent === "daemon-only" && saved?.migrationState != null);
	const isolated =
		here !== undefined &&
		((here.recovering === 1 && here.migrationState == null) ||
			(here.recovering !== 0 && keepsDaemon));
	const selected = resumeHeld || useMigrationEndpoint ? saved : isolated ? here : undefined;
	if (selected !== undefined) {
		return {
			selection: {
				channel: selected.channel,
				route,
				...(selected.dir.startsWith("/") && { paths: remoteDaemonPaths(selected.dir) }),
				recovering: selected.recovering === 1,
				isolated: selected.recovering !== 0,
				migrationState: selected.migrationState ?? null,
				...(selected.binarySha256 != null && { binarySha256: selected.binarySha256 }),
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
		selection: { channel: resumeHeld && saved === undefined ? "release" : channel, route },
		peer: resumeHeld ? session?.sshDaemonPeer : undefined,
		reachOnly: resumeHeld,
		resumeHeld,
		changed: false,
	};
}
