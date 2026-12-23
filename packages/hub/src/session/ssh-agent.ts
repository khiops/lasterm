import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Duplex } from "node:stream";
import type {
	AgentConfig,
	BuildChannel,
	HelloMessage,
	Host,
	HostArch,
	HostOs,
	SshAuthMethod,
	SshPortDiagnostic,
} from "@lasterm/shared";
import {
	buildChannel,
	DEFAULT_AGENT_CONFIG,
	encodeFrame,
	type ProtocolMessage,
} from "@lasterm/shared";
import ssh2, { Client, type ClientChannel, type ConnectConfig, type SyncHostVerifier } from "ssh2";
import { fingerprintOf } from "../ssh/fingerprint.js";
import { findHostKeyRevocation } from "../ssh/known-hosts.js";
import { identityAgentIsNone } from "../ssh/ssh-config-parser.js";
import { parseSshHost } from "../ssh-route.js";
import { AgentConnection } from "./agent-connection.js";
import {
	AgentBinaryDecisionNeeded,
	DeployError,
	type DeployOptions,
	type DeployResult,
	deployAgentIfNeeded,
	detectRemoteOsArch,
	getRemoteSha256,
	type OsDetectResult,
	probeSftp,
	type RelayAgent,
	type SftpSupport,
	selectRemoteAgentPath,
	stageRecoveryAgent,
	stageTrustedRelay,
	type TrustedRelayReference,
	verifiedRelayAgent,
	windowsLaunchCommand,
} from "./agent-deployer.js";
import { AskAgainError } from "./ask-again.js";
import { AuthCancelledError } from "./auth-cancelled.js";
import { connectTimeoutMsFor } from "./connect-timeout.js";
import { AgentDeploymentFailed, failureCategory, timedOut } from "./connection-failure.js";
import { HelloSeeker } from "./hello-seeker.js";
import { openJumpRoute } from "./jump-connection.js";
import {
	agentSignerFailure,
	agentSignerFor,
	type KeySigner,
	keySignerOf,
	signWithAgent,
} from "./key-agent-signer.js";
import { authenticateWithPassword, passwordRefusal } from "./password-auth.js";
import type { ResolvedJump } from "./proxy-jump.js";
import {
	attachRemoteDaemon,
	DaemonUnreachable,
	describeRemoteDaemonPlacement,
	InstalledRelayMismatch,
	logExportCommand,
	NoRunningDaemon,
	NothingListens,
	openRelay,
	RelayFailed,
	type RemoteDaemonAttachment,
	type RemoteDaemonPaths,
	RemoteDaemonUnavailable,
	relayCommand,
	releaseRelayDirectory,
	releaseUnusedRecovery,
	reserveRecoveryPaths,
	reserveRelayDirectory,
	SOCKET_FORWARDING_REFUSED_MESSAGE,
} from "./remote-daemon.js";
import { SendQueue } from "./send-queue.js";
import type { SshDaemonPeer } from "./session-context.js";
import { noSshAgentMessage, sshAgentAddress, windowsAgentPipeExists } from "./ssh-agent-address.js";
import { shellStartAllowance } from "./ssh-exec.js";
import { describeConnectionLoss, SSH_KEEPALIVE } from "./ssh-keepalive.js";
import { connectWithoutDelay } from "./ssh-nodelay.js";
import { forwardingRoute } from "./ssh-port-route.js";

/**
 * How long the agent has to say HELLO once its command runs, on top of what
 * the remote shell's start-up costs on this connection, as its first command
 * measured it (`shellStartAllowance`, #749): under a PowerShell `DefaultShell`
 * the account's profile loads before every command, the agent's included.
 */
const HELLO_TIMEOUT_MS = 5_000;
/**
 * The same on a Windows host, where a PowerShell starts the agent (#714): one
 * starts in about a second, and longer on a busy server.
 */
const WINDOWS_HELLO_TIMEOUT_MS = 15_000;
/** Reaching the agent at all: an exec, or a daemon launched and polled for. */
const TRANSPORT_TIMEOUT_MS = 20_000;
/** How the agent logs. The file count only concerns a daemon (#646). */
type AgentLoggingConfig = Pick<AgentConfig, "logLevel" | "logFormat"> &
	Partial<Pick<AgentConfig, "logFilesKept">>;

/**
 * Result of SSH host key verification, populated by the hostVerifier closure
 * before the Promise resolves/rejects so callers can act on it.
 */
export interface HostKeyVerification {
	/** SHA256:<base64> fingerprint seen during this connect attempt. */
	capturedFingerprint: string;
	revoked?: { file: string; line: number } | undefined;
	/** True when the server presented a key that differs from the stored fingerprint. */
	mismatch: boolean;
	/** True when this is the very first connection (TOFU) — no stored fingerprint yet. */
	tofu: boolean;
}

/** What a prompt is told of the answer it follows (#812). */
export interface AuthPromptOptions {
	/**
	 * The answer to the prompt before this one, for the same host, was wrong: a
	 * passphrase that did not decrypt the key, or a password the server refused
	 * (#815). A cache that gave it must not give it again, and a prompt that
	 * cannot ask anyone gives up.
	 */
	previousRejected?: boolean;
}

/**
 * Callback to prompt the user for a secret (password or key passphrase).
 * Resolves null when no secret is given: the person cancelled, or nobody can
 * be asked.
 */
export type AuthPromptFn = (
	hostId: string,
	promptType: "password" | "passphrase" | "elevation",
	message: string,
	options?: AuthPromptOptions,
) => Promise<string | null>;

/**
 * Parse the username and hostname from an sshHost string.
 * Accepts "user@hostname" or just "hostname".
 */
export { parseSshHost } from "../ssh-route.js";

function quotePosixShellArg(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The command that starts the agent on stdio. A Windows host runs it under
 * cmd.exe or a PowerShell `DefaultShell`, and the command must not care which
 * (#714): there, PowerShell starts the agent, the path and arguments as data,
 * and hands it the channel's own stdin and stdout.
 */
function buildAgentCommand(
	agentPath: string,
	os: HostOs | null,
	loggingConfig: AgentLoggingConfig,
	includeLoggingArgs: boolean,
): string {
	const args = ["--stdio"];
	if (includeLoggingArgs) {
		args.push("--log-level", loggingConfig.logLevel, "--format", loggingConfig.logFormat);
	}
	if (os === "windows") return windowsLaunchCommand(agentPath, args);
	return [agentPath, ...args].map(quotePosixShellArg).join(" ");
}

/**
 * Why a stdio agent's HELLO did not come: what the remote shell printed before
 * the agent started, and where that comes from (#749).
 */
function shellPreludeReason(bytes: number, user: string, os: HostOs | null): string {
	const startup =
		os === "windows" ? `the PowerShell profile of ${user}` : `the shell startup files of ${user}`;
	return `the remote shell printed ${bytes} bytes before the agent started; check ${startup}`;
}

function buildAgentCommandForDeployResult(
	result: DeployResult,
	loggingConfig: AgentLoggingConfig,
): string {
	return buildAgentCommand(result.remotePath, result.os, loggingConfig, result.deployed);
}

/**
 * SshAgent connects to a remote host over SSH, launches `lasterm-agent --stdio`
 * on the remote side, and communicates via length-prefixed MessagePack frames
 * over the SSH channel's stdin/stdout.
 *
 * Usage:
 *   const agent = new SshAgent(host);
 *   await agent.start();           // resolves after HELLO handshake
 *   agent.send({ type: "SPAWN", ... });
 *   agent.on("message", (msg) => { ... });
 *   agent.close();
 */

/** Build the bastion authentication once, with prompts owned by that jump. */
export function buildJumpAuth(jump: ResolvedJump, promptAuth?: AuthPromptFn) {
	return buildSshConnectConfig(
		jump.auth,
		jump.jump.host,
		jump.jump.port,
		jump.jump.username,
		promptAuth,
		jump.promptHostId,
	);
}

/**
 * Ask for a key's passphrase until one decrypts it, as OpenSSH asks again
 * (#812). A wrong one is asked for again, saying so, and the prompt is told
 * (`previousRejected`): a cache that gave it drops it rather than give it
 * back. Rejects with `AuthCancelledError` when no passphrase is given.
 */
async function promptUntilKeyDecrypts(
	keyContent: Buffer,
	keyPath: string,
	hostId: string,
	promptAuth: AuthPromptFn,
): Promise<{ secret: string; type: string }> {
	let previousRejected = false;
	for (;;) {
		const secret = previousRejected
			? await promptAuth(hostId, "passphrase", `Wrong passphrase for ${keyPath}. Try again.`, {
					previousRejected: true,
				})
			: await promptAuth(hostId, "passphrase", `Enter passphrase for ${keyPath}`);
		// Whether there is one, never its length: a length narrows a
		// brute-force search, and the desktop keeps stderr in hub.log (#644).
		console.error(
			`[lasterm-ssh] passphrase obtained: ${secret === null ? "no (cancelled)" : "yes"}`,
		);
		if (secret === null) throw new AuthCancelledError("passphrase");
		// ssh2 connect() decrypts the key itself; checked here first, so that a
		// wrong passphrase is asked for again rather than end the connection.
		const parsed = ssh2.utils.parseKey(keyContent, secret);
		if (!(parsed instanceof Error)) {
			const key = Array.isArray(parsed) ? parsed[0] : parsed;
			return { secret, type: key.type };
		}
		console.error(`[lasterm-ssh] key decryption failed, asking again: ${parsed.message}`);
		previousRejected = true;
	}
}

/**
 * Build the ssh2 ConnectConfig for a given auth method.
 * Throws on missing config, and `AuthCancelledError` when a prompt is
 * cancelled. A key's wrong passphrase is asked for again (#812). A wrong
 * password is known only once dialled: whoever dials asks for it again
 * (`passwordRefusal`, #815).
 * A key that needs a passphrase is signed by the SSH agent instead when it
 * holds that key, and nothing is asked (#876); `sshConfigHost` is the host's
 * `~/.ssh/config` alias, whose `IdentityAgent none` keeps the agent out. An
 * agent that then does not sign is known only once dialled: whoever dials
 * decrypts the file then (`agentSignerFailure`).
 * Call sites that need non-throwing behavior (e.g. test-connect) should catch
 * and convert to their own error representation.
 */
export async function buildSshConnectConfig(
	auth: {
		method: string;
		keyPath?: string | undefined;
		sshConfigHost?: string | null | undefined;
	},
	hostname: string,
	port: number,
	user: string,
	promptAuth?: AuthPromptFn | undefined,
	hostId?: string | undefined,
): Promise<Parameters<InstanceType<typeof Client>["connect"]>[0]> {
	const connectConfig: Parameters<InstanceType<typeof Client>["connect"]>[0] = {
		host: hostname,
		port,
		username: user,
	};

	if (auth.method === "password") {
		if (!promptAuth || !hostId) {
			throw new Error("password auth not yet supported without promptAuth callback");
		}
		const secret = await promptAuth(hostId, "password", `Enter password for ${user}@${hostname}`);
		if (secret === null) {
			throw new AuthCancelledError("password");
		}
		// Only the server can say it is wrong, once dialled: then it is asked
		// for again, saying so, by whoever dials (`passwordRefusal`, #815).
		authenticateWithPassword(connectConfig, secret, `${user}@${hostname}`, () =>
			promptAuth(hostId, "password", `Wrong password for ${user}@${hostname}. Try again.`, {
				previousRejected: true,
			}),
		);
	} else if (auth.method === "agent") {
		// The agent is kept out of an alias whose `IdentityAgent` is none, as ssh
		// keeps it out of `ssh <alias>`; nothing is dialled (#1038).
		if (auth.sshConfigHost && identityAgentIsNone(auth.sshConfigHost)) {
			throw new Error(
				`IdentityAgent none in ~/.ssh/config keeps the SSH agent out of ${auth.sshConfigHost}, and this host signs in with the agent. Choose a key or a password for it.`,
			);
		}
		const address = sshAgentAddress({
			env: process.env,
			platform: process.platform,
			pipeExists: windowsAgentPipeExists,
		});
		if (!address) {
			throw new Error(noSshAgentMessage(process.platform));
		}
		connectConfig.agent = address;
	} else {
		// "key" auth — read the private key file
		if (!auth.keyPath) {
			throw new Error("Key path is required for key auth");
		}
		const resolvedPath = auth.keyPath.startsWith("~")
			? auth.keyPath.replace("~", homedir())
			: auth.keyPath;
		const keyContent = readFileSync(resolvedPath);
		// Detect encrypted keys: use ssh2 parseKey which handles both
		// legacy PEM ("ENCRYPTED" header) and modern OpenSSH format
		const parsed = ssh2.utils.parseKey(keyContent);
		if (parsed instanceof Error) {
			console.error(`[lasterm-ssh] key needs passphrase (parseKey error: ${parsed.message})`);
			const keyPath = auth.keyPath;
			// The file, decrypted, in the agent's place if the agent was to sign.
			const decryptFile = async (): Promise<void> => {
				if (!promptAuth || !hostId) {
					throw new Error("Key is passphrase-protected but no prompt callback available");
				}
				const { secret, type } = await promptUntilKeyDecrypts(
					keyContent,
					keyPath,
					hostId,
					promptAuth,
				);
				console.error(`[lasterm-ssh] key verified (type: ${type})`);
				delete connectConfig.agent;
				connectConfig.privateKey = keyContent;
				connectConfig.passphrase = secret;
			};
			const signer = await agentSignerFor(resolvedPath, keyPath, keyContent, auth.sshConfigHost);
			if (signer === null) {
				await decryptFile();
			} else {
				signWithAgent(connectConfig, signer, decryptFile);
			}
		} else {
			connectConfig.privateKey = keyContent;
		}
	}

	return connectConfig;
}

/**
 * Options for auto-deploying the agent binary to a remote host.
 * When provided, SshAgent will attempt to upload the binary, over SFTP or,
 * where the server offers none, an exec channel (#722), if lasterm-agent is
 * not found on the remote host after SSH connect.
 */
export interface SshAgentDeployOptions {
	/** Path to the local binary cache directory. */
	binaryCache: string;
	/** Hostname for display in prompts. */
	hostname?: string;
	/** Pinned SHA256 from host record (null = no pin). */
	pinnedSha256?: string | null;
	/** Session-trusted SHA256 (trust_once from earlier connect). */
	sessionTrustedSha256?: string | null;
	/** Called when OS/arch is detected on the remote host. */
	onOsDetected?: (hostId: string, os: HostOs, arch: HostArch) => void;
	/** The hash a person approved on the attempt before this one, if any. */
	approvedSha256?: string | null;
	/** Called when user chose trust_permanent — persist SHA256 to DB. */
	onAgentPinned?: (hostId: string, sha256: string) => void;
	/**
	 * Called when the remote agent was re-uploaded (SHA256 mismatch with local
	 * cache), once this connection knows what it reached. `besideRunningDaemon`
	 * says a daemon was already running from the file the upload replaced: it
	 * still runs the old agent, and the new one is used once it is replaced
	 * (#555, #559).
	 */
	onAgentUpdated?: (hostId: string, installed: { besideRunningDaemon: boolean }) => void;
	/**
	 * Called when this connection proved that the host's SSH server refuses
	 * the socket forwarding its daemon is reached through, with the host as
	 * this connection reached it (#765). The connection reaches the daemon
	 * through the relay instead (#755).
	 */
	onSocketForwardingRefused?: (host: Host) => void;
	/**
	 * Whether this hub already saw the host's server refuse socket forwarding,
	 * on the route it still has: the connection then goes through the relay
	 * from the start (#755).
	 */
	relayFirst?: (host: Host) => boolean;
}

/**
 * Map SshAgentDeployOptions + resolved hostname to the DeployOptions shape
 * expected by deployAgentIfNeeded.
 */
function toDeployOptions(
	opts: SshAgentDeployOptions,
	host: Host,
	resolvedHostname: string,
): DeployOptions {
	return {
		binaryCache: opts.binaryCache,
		hostname: opts.hostname ?? resolvedHostname,
		hostId: host.id,
		...(opts.pinnedSha256 != null ? { pinnedSha256: opts.pinnedSha256 } : {}),
		...(opts.sessionTrustedSha256 != null
			? { sessionTrustedSha256: opts.sessionTrustedSha256 }
			: {}),
		...(opts.approvedSha256 != null ? { approvedSha256: opts.approvedSha256 } : {}),
		...(opts.onAgentPinned !== undefined ? { onAgentPinned: opts.onAgentPinned } : {}),
	};
}

export class SshTcpOpenError extends Error {
	constructor(readonly diagnostic: SshPortDiagnostic) {
		super("Could not open an SSH TCP channel.");
	}
}

export interface SshDaemonSelection {
	channel: BuildChannel;
	route: string;
	paths?: RemoteDaemonPaths;
	recovering?: boolean;
	isolated?: boolean;
	expectedFingerprint?: string;
	launchDeadline?: number;
	binarySha256?: string;
	migrationState?: "pending" | "completed" | null;
	resumeMigration?: boolean;
	/** Authorize the recorded peer and socket only while this explicit attempt owns them. */
	assertRelayCurrent?: (peer: SshDaemonPeer, socket: string) => void;
	confirmMigration?: (destination: string, signal: AbortSignal) => Promise<boolean>;
	/** Recheck the acquisition and write the pending endpoint before remote launch. */
	beginRecovery?: (
		paths: RemoteDaemonPaths,
		peer: SshDaemonPeer,
		launchDeadline: number,
		binarySha256: string,
	) => void;
}

export class SshAgent extends AgentConnection {
	remoteDaemonPaths: RemoteDaemonPaths | undefined;
	remoteDaemonChannel: BuildChannel = buildChannel();
	recoveringRemoteDaemon = false;
	migratingRemoteDaemon = false;
	/** Present only on a connection through a temporary relay for a held daemon. */
	assertStagedRelayCurrent?: () => void;
	private interruptRelayStaging: ((error: Error) => void) | undefined;

	get selectedDaemonRoute(): string | undefined {
		return this.daemonSelection?.route;
	}

	get sharesLegacyDaemon(): boolean {
		return (
			this.usedRemoteDaemon &&
			this.remoteDaemonPaths !== undefined &&
			buildChannel() === "dev" &&
			this.remoteDaemonChannel === "release"
		);
	}
	private client: Client | null = null;
	private pendingTcpOpens = 0;
	forwardingRoute: string | null = null;
	/** The bastion this connection travels through, while it does. */
	private jumpRoute: { close: () => void } | null = null;
	/**
	 * The key the jump presented on the connection that worked, for the caller
	 * to pin. Null when there was no jump, or when it was already pinned.
	 */
	lastJumpFingerprint: string | null = null;
	private channel: ClientChannel | null = null;
	private channelOpen = false;
	private readonly sendQueue = new SendQueue("ssh-agent", () => this.detail?.dropping());
	/**
	 * Populated by the hostVerifier closure during a connect attempt.
	 * Accessible after start() resolves or rejects so callers can inspect mismatch state.
	 */
	/**
	 * Whether this connection reached a daemon rather than running the agent
	 * itself. A daemon may already hold terminals from before; an agent this
	 * connection started never does.
	 */
	usedRemoteDaemon = false;

	/**
	 * Whether this connection proved that the host's SSH server refuses the
	 * socket forwarding a daemon is reached through (#765). It reached the
	 * daemon through the relay instead (#755).
	 */
	socketForwardingRefused = false;

	/** What carried this connection's agent, once it was reached (#755). */
	reachedThrough: "streamlocal" | "relay" | "stdio" | null = null;

	/**
	 * Why this connection runs its agent on stdio although the host keeps a
	 * daemon: the Windows host's SSH session does not let a process outlive it,
	 * in the agent's own words (#755). Null otherwise.
	 */
	remoteDaemonUnavailable: string | null = null;

	/**
	 * The system of the host this connection runs its agent on: what the
	 * deploy detected, else the host's stored one. Null until the agent runs,
	 * and where neither says (#755).
	 */
	remoteOs: HostOs | null = null;
	detectedDaemonPlatform: OsDetectResult | null = null;

	/**
	 * Where the agent this connection reached lives on the remote, once the
	 * deploy has resolved it. Null when it was never resolved — an agent found
	 * on PATH, or a connection that failed before the deploy.
	 */
	remoteAgentPath: string | null = null;
	/**
	 * The installed program that carried this connection to its daemon, once
	 * checked. That check may have left nothing kept for the host: the hub's own
	 * copy, or an approval for this run, may have vouched for it.
	 */
	private relayAgentPath: string | null = null;
	authenticatedPeer: SshDaemonPeer | undefined;

	/**
	 * Whether the server offers SFTP, as this connection asked once it was up
	 * (#722). Null until the probe has answered. Without SFTP the agent travels
	 * over an exec channel, and the host says so in its status.
	 */
	sftpSupport: SftpSupport | null = null;

	/**
	 * Whether this hub ended the connection, as against the network, the server or
	 * the remote agent ending it under the hub. The security log says which.
	 */
	closedByHub = false;

	/**
	 * Which signer the connection authenticated with, on key auth: the SSH
	 * agent, which held the key, or the key file (#876). Null for another
	 * method, and until a connection is up. The security log says it.
	 */
	keySigner: KeySigner | null = null;

	/**
	 * The method this connection signs in with: the host's, as it was when the
	 * agent was built, not as the host reads after an edit made while it
	 * connects. The security log says it.
	 */
	get authMethod(): SshAuthMethod | undefined {
		return this.host.sshAuth;
	}

	lastKeyVerification: HostKeyVerification = {
		capturedFingerprint: "",
		mismatch: false,
		tofu: false,
	};

	constructor(
		private readonly host: Host,
		private readonly promptAuth?: AuthPromptFn,
		private readonly deployOptions?: SshAgentDeployOptions,
		private readonly loggingConfig: AgentLoggingConfig = DEFAULT_AGENT_CONFIG,
		/**
		 * Whether to leave the remote agent running as a daemon and reach it
		 * through its socket or pipe, so its terminals outlive this connection
		 * (#79; a Windows host through the relay, #755).
		 */
		private readonly remoteDaemon: boolean = false,
		/**
		 * Reach a daemon already running on the host and nothing else (#701):
		 * no deploy, no launch, no agent on stdio. What does not answer fails
		 * with `NoRunningDaemon` or `DaemonUnreachable`.
		 */
		readonly daemonOnly: boolean = false,
		private readonly expectedDaemonPeer?: SshDaemonPeer,
		/** The terminal banner's reconnect can ask about the relay for the retained daemon. */
		private readonly askAboutRelayBinary = false,
		private readonly daemonSelection?: SshDaemonSelection,
	) {
		super();
	}

	/**
	 * Verify the installed relay when first needed. An explicit recovery may
	 * instead stage the hub's reference in a temporary private directory.
	 */
	private daemonOnlyRelay(
		hostname: string,
		os: HostOs | null,
		arch: Host["arch"],
	): (client: Client, endpoint: string | null, waitMs: number) => Promise<Duplex> {
		let checked: Promise<RelayAgent> | null = null;
		return async (client, endpoint, waitMs) => {
			const options = this.deployOptions;
			if (options === undefined)
				throw new RelayFailed("this hub cannot check the agent on this host");
			checked ??= this.checkDaemonBinary(client, os, arch, hostname, this.askAboutRelayBinary);
			let agent: RelayAgent;
			try {
				agent = await checked;
			} catch (err) {
				if (err instanceof AgentBinaryDecisionNeeded) throw err;
				// Every failure to check is a relay that cannot run (#755).
				throw new RelayFailed(
					`the agent on this host could not be checked: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			if (agent.kind === "refused") {
				if (agent.linuxReference === undefined) throw new RelayFailed(agent.reason);
				const assertCurrent = this.daemonSelection?.assertRelayCurrent;
				const peer = this.authenticatedPeer;
				if (assertCurrent === undefined || peer === undefined || endpoint === null) {
					throw new InstalledRelayMismatch(agent.reason);
				}
				return this.openStagedRelay(client, agent.linuxReference, endpoint, waitMs, () => {
					if (this.client !== client) throw new Error("SSH connect aborted");
					assertCurrent(peer, endpoint);
				});
			}
			try {
				const stream = await openRelay(
					client,
					relayCommand(agent.path, endpoint, os, waitMs, this.remoteDaemonChannel),
				);
				this.relayAgentPath = agent.path;
				return stream;
			} catch (err) {
				if (err instanceof RelayFailed && err.predates && !agent.localCopy) {
					throw new RelayFailed(
						`${err.reason}; this hub has no copy of its own agent to install`,
						true,
					);
				}
				throw err;
			}
		};
	}

	private async openStagedRelay(
		client: Client,
		reference: TrustedRelayReference,
		endpoint: string,
		waitMs: number,
		assertCurrent: () => void,
	): Promise<Duplex> {
		let directory: string | undefined;
		let attached = false;
		try {
			let path: string;
			try {
				assertCurrent();
				directory = await reserveRelayDirectory(client);
				assertCurrent();
				path = `${directory}/lasterm-agent`;
				const controller = new AbortController();
				const interrupted = new Promise<never>((_, reject) => {
					this.interruptRelayStaging = (error) => {
						controller.abort(error);
						reject(error);
					};
				});
				try {
					await Promise.race([
						stageTrustedRelay(
							client,
							reference,
							path,
							this.sftpSupport,
							assertCurrent,
							controller.signal,
						),
						interrupted,
					]);
				} finally {
					this.interruptRelayStaging = undefined;
				}
				assertCurrent();
			} catch (error) {
				throw new RelayFailed(
					`its temporary relay could not be prepared (${error instanceof Error ? error.message : String(error)})`,
				);
			}
			const stream = await openRelay(client, relayCommand(path, endpoint, "linux", waitMs), true);
			try {
				assertCurrent();
			} catch (error) {
				stream.destroy();
				throw error;
			}
			this.assertStagedRelayCurrent = assertCurrent;
			attached = true;
			return stream;
		} finally {
			if (directory !== undefined) {
				// A failed attempt can return while its cleanup opens a new SSH channel.
				// Keep that connection alive only for the bounded cleanup.
				const closeAfterCleanup = !attached && this.client === client;
				if (closeAfterCleanup) this.client = null;
				void releaseRelayDirectory(client, directory)
					.finally(() => {
						if (closeAfterCleanup) client.end();
					})
					.catch(() => {});
			}
		}
	}

	private async checkDaemonBinary(
		client: Client,
		os: HostOs | null,
		arch: HostArch | null,
		hostname: string,
		ask = false,
	): Promise<RelayAgent> {
		const selection = this.daemonSelection;
		if (os === "linux" && selection?.paths && selection.binarySha256) {
			const path = `${selection.paths.dir}/lasterm-agent`;
			return (await getRemoteSha256(client, path, os)) === selection.binarySha256
				? { kind: "verified", path, localCopy: true }
				: { kind: "refused", reason: "the isolated agent binary could not be verified" };
		}
		const options = this.deployOptions;
		if (!options)
			return { kind: "refused", reason: "this hub cannot check the agent on this host" };
		return verifiedRelayAgent(
			client,
			{ os, arch },
			toDeployOptions(options, this.host, hostname),
			ask,
		);
	}

	private async reachRemoteDaemon(
		options: Parameters<typeof attachRemoteDaemon>[0],
		arch: HostArch | null,
		hostname: string,
		port: number,
		pauseTransportTimeout: () => void,
		startTransportTimeout: () => void,
		signal?: AbortSignal,
	): Promise<RemoteDaemonAttachment> {
		this.remoteDaemonChannel = this.daemonSelection?.channel ?? buildChannel();
		this.recoveringRemoteDaemon = this.daemonSelection?.recovering === true;
		this.migratingRemoteDaemon = this.daemonSelection?.migrationState === "pending";
		try {
			return await attachRemoteDaemon({
				...options,
				channel: this.remoteDaemonChannel,
				...(this.daemonSelection?.paths && { paths: this.daemonSelection.paths }),
			});
		} catch (error) {
			const begin = this.daemonSelection?.beginRecovery;
			const confirm = this.daemonSelection?.confirmMigration;
			const peer = this.authenticatedPeer;
			const deploy = this.deployOptions;
			const needsProof =
				error instanceof NoRunningDaemon
					? error.directSilent || confirm !== undefined
					: confirm !== undefined && error instanceof DaemonUnreachable;
			if (
				!needsProof ||
				!(error instanceof NoRunningDaemon || error instanceof DaemonUnreachable) ||
				error.paths === null ||
				options.os !== "linux" ||
				begin === undefined ||
				peer === undefined ||
				deploy === undefined
			)
				throw error;
			const predecessorPaths = error.paths;

			if ((this.daemonSelection?.launchDeadline ?? 0) > Date.now()) {
				throw new Error(
					"The isolated Lasterm agent is still starting. Try connecting again shortly.",
				);
			}
			signal?.throwIfAborted();
			const recoveryChannel = buildChannel();
			const paths = await reserveRecoveryPaths(
				options.conn,
				recoveryChannel,
				options.connectTimeoutMs,
			);
			const binary = `${paths.dir}/lasterm-agent`;
			let dispatched = false;
			try {
				const binarySha256 = await stageRecoveryAgent(
					options.conn,
					arch,
					toDeployOptions(deploy, this.host, hostname),
					binary,
				);
				signal?.throwIfAborted();
				const probePredecessor = async (): Promise<RemoteDaemonAttachment | undefined> => {
					try {
						// Confirm on the exact endpoint with a checked binary. If a daemon
						// answered in the meantime, keep using that daemon.
						const stream = await openRelay(
							options.conn,
							relayCommand(binary, predecessorPaths.socket, "linux", 0),
							true,
						);
						return {
							stream,
							paths: predecessorPaths,
							started: false,
							placement: null,
							reachedThrough: "relay",
							refusalProven: false,
						};
					} catch (probeError) {
						if (!(probeError instanceof NothingListens)) throw probeError;
						return undefined;
					}
				};
				const predecessor = await probePredecessor();
				if (predecessor) return predecessor;
				if (confirm) {
					pauseTransportTimeout();
					const closed = new AbortController();
					const cancel = () => closed.abort();
					options.conn.once("close", cancel);
					options.conn.once("end", cancel);
					const decision = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal;
					try {
						const address = hostname.includes(":") ? `[${hostname}]` : hostname;
						if (
							!(await confirm(`${peer.username}@${address}:${port}`, decision)) ||
							decision.aborted
						) {
							throw new AuthCancelledError();
						}
					} finally {
						options.conn.off("close", cancel);
						options.conn.off("end", cancel);
						startTransportTimeout();
					}
				}
				signal?.throwIfAborted();
				const { relay: _legacyRelay, ...recoveryOptions } = options;
				return await attachRemoteDaemon({
					...recoveryOptions,
					paths,
					channel: recoveryChannel,
					agentPath: binary,
					launch: true,
					...(confirm && {
						prepareLaunch: async () => {
							if ((await getRemoteSha256(options.conn, binary, "linux")) !== binarySha256) {
								throw new Error("The prepared Lasterm agent binary changed.");
							}
							return probePredecessor();
						},
					}),
					beforeLaunch: () => {
						signal?.throwIfAborted();
						begin(
							paths,
							peer,
							Date.now() + (options.connectTimeoutMs ?? TRANSPORT_TIMEOUT_MS),
							binarySha256,
						);
						dispatched = true;
						this.remoteDaemonChannel = recoveryChannel;
						this.recoveringRemoteDaemon = true;
						this.migratingRemoteDaemon = confirm !== undefined;
						this.remoteAgentPath = binary;
					},
				});
			} finally {
				if (!dispatched) await releaseUnusedRecovery(options.conn, paths).catch(() => undefined);
			}
		}
	}

	/** The binary to run as a daemon, or undefined to keep it on stdio. */
	private daemonBinary(remotePath: string): string | undefined {
		if (this.daemonOnly) return remotePath;
		if (!this.remoteDaemon) return undefined;
		return remotePath;
	}

	/**
	 * Connect to the remote host over SSH, exec `lasterm-agent --stdio`,
	 * and wait for the HELLO handshake.
	 * Rejects if HELLO is not received within 5 seconds (15 on a Windows host),
	 * plus what the remote shell's start-up costs on this connection (#749).
	 * What the shell prints before a stdio agent starts is skipped, up to
	 * `MAX_SHELL_PRELUDE_BYTES`, and named when HELLO does not come.
	 *
	 * A key marked `@revoked` in a readable `known_hosts` is refused first: `start` rejects and
	 * `lastKeyVerification.revoked` names the file and line, with `mismatch` and `tofu` false.
	 * For an unrevoked key:
	 * @param storedFingerprint - The trusted fingerprint from the DB (null = first connect / TOFU).
	 *   When provided and the server key matches neither it nor `sessionTrustedFingerprint`,
	 *   `start` rejects, and `lastKeyVerification` then has `mismatch: true`.
	 * @param sessionTrustedFingerprint - The key this host last trusted once on this route in
	 *   this hub run (trust_once), accepted before `storedFingerprint`. With neither matching and
	 *   no stored fingerprint, `start` rejects and `lastKeyVerification` has `tofu: true`.
	 * @param signal - Optional AbortSignal. When aborted, the SSH connect is cancelled:
	 *   the underlying ssh2 Client is destroyed and the returned promise rejects with
	 *   an AbortError. Any pending auth prompt for this host is also cleared.
	 */
	async start(
		storedFingerprint?: string | null,
		sessionTrustedFingerprint?: string | null,
		signal?: AbortSignal,
		jump?: ResolvedJump,
	): Promise<{ hello: HelloMessage; keyVerification: HostKeyVerification }> {
		this.detail?.step("started");
		try {
			return await this.reach(storedFingerprint, sessionTrustedFingerprint, signal, jump);
		} catch (err) {
			const { tofu, mismatch, revoked } = this.lastKeyVerification;
			this.detail?.failed(
				signal?.aborted
					? "aborted"
					: tofu || mismatch || revoked
						? "host_key"
						: failureCategory(err, this.authenticatedPeer ? "agent_unreachable" : "network"),
			);
			throw err;
		}
	}

	private async reach(
		storedFingerprint: string | null | undefined,
		sessionTrustedFingerprint: string | null | undefined,
		signal: AbortSignal | undefined,
		jump: ResolvedJump | undefined,
	): Promise<{ hello: HelloMessage; keyVerification: HostKeyVerification }> {
		this.deployedThisSession = false;
		this.remoteMatchesHubVersionCache = false;
		this.reachedRunningDaemon = false;
		this.sftpSupport = null;
		this.socketForwardingRefused = false;
		this.reachedThrough = null;
		this.remoteDaemonUnavailable = null;
		this.remoteOs = null;
		this.detectedDaemonPlatform = null;
		this.authenticatedPeer = undefined;
		if (
			this.daemonSelection?.migrationState === "pending" &&
			!this.daemonSelection.resumeMigration
		) {
			throw new Error("Reconnect this host to finish confirming its requested agent launch.");
		}
		this.forwardingRoute = forwardingRoute(this.host, jump?.jump);
		this.keySigner = null;
		if (!this.host.sshHost) {
			throw new Error("Host has no sshHost configured");
		}

		// Bail early if already aborted before any async work.
		if (signal?.aborted) {
			throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
		}

		const parsed = parseSshHost(this.host.sshHost);
		// Prefer explicit ssh_user from host config over parsed user@host
		const username = this.host.sshUser || parsed.username;
		if (this.expectedDaemonPeer && username !== this.expectedDaemonPeer.username) {
			throw new Error("This SSH account differs from the one holding the saved terminals.");
		}
		const hostname = parsed.hostname;
		const port = this.host.sshPort ?? 22;
		// An SSH host created by POST /api/hosts or the import, or turned from local
		// into SSH by a PUT, has a method (#917). One stored without, as an internal
		// writer can leave it, is not given either, which would sign in one way here
		// and another as a jump.
		const authMethod = this.host.sshAuth;
		if (authMethod === undefined) {
			throw new Error("Host has no sign-in method configured");
		}
		console.error(`[lasterm-ssh] resolved: ${username}@${hostname}:${port} auth=${authMethod}`);
		// Each wait of every dial below gets this long, when the host or its
		// ~/.ssh/config sets it (#1034); otherwise the limits as they were.
		const connectTimeoutMs = connectTimeoutMsFor(this.host, hostname);

		// If aborted while building the connect config (which may prompt for auth),
		// reject before proceeding.
		const connectConfig = await buildSshConnectConfig(
			{
				method: authMethod,
				keyPath: this.host.sshKeyPath ?? undefined,
				sshConfigHost: this.host.sshConfigHost,
			},
			hostname,
			port,
			username,
			this.promptAuth ?? undefined,
			this.host.id,
		);

		if (signal?.aborted) {
			this.cleanup();
			throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
		}

		// The bastion's credentials, asked for once: a target that refuses its
		// password does not ask for the jump's again.
		const jumpAuth = jump === undefined ? undefined : await buildJumpAuth(jump, this.promptAuth);

		// A password the host or its jump refused is asked for again, saying so,
		// and the host dialled again, until one is taken or the person cancels
		// (#815). So is a key's passphrase, once the agent that was to sign with
		// it did not (#876). The connection that ended is closed first: nothing
		// of it stays open while the person is asked.
		for (;;) {
			try {
				return await this.dial(
					connectConfig,
					{ hostname, port, username },
					{ storedFingerprint, sessionTrustedFingerprint },
					signal,
					jump === undefined || jumpAuth === undefined ? undefined : { jump, auth: jumpAuth },
					connectTimeoutMs,
				);
			} catch (err) {
				if (!(err instanceof AskAgainError)) throw err;
				this.detail?.refusedOnce("authentication");
				this.cleanup();
				await err.askAgain();
				if (signal?.aborted) {
					throw Object.assign(new Error("SSH connect aborted"), { name: "AbortError" });
				}
				this.detail?.step("started");
			}
		}
	}

	/**
	 * One connection to the host, through its jump when it has one, up to the
	 * agent's HELLO: what `start` does, once its credentials are at hand.
	 */
	private async dial(
		connectConfig: ConnectConfig,
		target: { hostname: string; port: number; username: string },
		trust: {
			storedFingerprint: string | null | undefined;
			sessionTrustedFingerprint: string | null | undefined;
		},
		signal: AbortSignal | undefined,
		via: { jump: ResolvedJump; auth: ConnectConfig } | undefined,
		/** The host's connection timeout (#1034), or undefined for the hub's own limits. */
		connectTimeoutMs: number | undefined,
	): Promise<{ hello: HelloMessage; keyVerification: HostKeyVerification }> {
		const { hostname, port, username } = target;
		const { storedFingerprint, sessionTrustedFingerprint } = trust;
		const client = new Client();
		this.client = client;

		// TOFU host key verification.
		// The verifier populates this object synchronously before the connect attempt resolves.
		// Also synced to this.lastKeyVerification so callers can inspect it after rejection.
		const keyVerification: HostKeyVerification = {
			capturedFingerprint: "",
			mismatch: false,
			tofu: false,
		};
		this.lastKeyVerification = keyVerification;

		// The route first, when there is one: the target's connection runs inside a
		// channel on the bastion, so there is nothing to connect until it is open.
		if (via !== undefined) {
			const { jump, auth: jumpAuth } = via;
			const route = await openJumpRoute({
				jump: jump.jump,
				knownHostsNames: jump.knownHostsNames,
				auth: jumpAuth as unknown as Record<string, unknown>,
				pinnedFingerprint: jump.pinnedFingerprint,
				trustKnownHosts: jump.trustKnownHosts,
				destination: { host: hostname, port },
				...(connectTimeoutMs !== undefined && { waitTimeoutMs: connectTimeoutMs }),
				...(signal !== undefined && { signal }),
			});
			this.jumpRoute = route;
			this.lastJumpFingerprint = jump.pinnedFingerprint ? null : route.fingerprint;
			connectConfig.sock = route.stream;
		}

		const expectedFingerprint =
			this.expectedDaemonPeer?.fingerprint ?? this.daemonSelection?.expectedFingerprint;
		const differentDaemonKey = (fingerprint: string): boolean =>
			expectedFingerprint !== undefined &&
			fingerprint !== "" &&
			fingerprint !== expectedFingerprint;
		connectConfig.hostVerifier = ((key: Buffer) => {
			const fingerprint = fingerprintOf(key);
			keyVerification.capturedFingerprint = fingerprint;
			keyVerification.revoked = findHostKeyRevocation(
				fingerprint,
				[hostname, this.host.sshConfigHost].filter((name): name is string => !!name),
				port,
			);
			if (keyVerification.revoked) return false;
			if (differentDaemonKey(fingerprint)) return false;

			if (sessionTrustedFingerprint && sessionTrustedFingerprint === fingerprint) {
				// Session-trusted (trust_once): accepted for this hub session, skip TOFU prompt.
				return true;
			}
			if (!storedFingerprint) {
				// TOFU: first connect — signal caller to prompt user for trust decision.
				keyVerification.tofu = true;
				return false;
			}
			if (storedFingerprint === fingerprint) {
				// Known host, fingerprint matches — accept.
				return true;
			}
			// Fingerprint changed — reject so the caller can prompt the user.
			keyVerification.mismatch = true;
			return false;
		}) as SyncHostVerifier;

		// A host that goes silent without closing TCP is noticed, and lost like
		// any other: the daemon (#79) is reached over this same connection (#607).
		connectConfig.keepaliveInterval = SSH_KEEPALIVE.keepaliveInterval;
		connectConfig.keepaliveCountMax = SSH_KEEPALIVE.keepaliveCountMax;
		// Reaching the SSH server, up to authentication: ssh2's own 20 s unless the
		// host gives itself longer (#1034).
		if (connectTimeoutMs !== undefined) connectConfig.readyTimeout = connectTimeoutMs;

		console.error(`[lasterm-ssh] connecting...`);
		return new Promise<{ hello: HelloMessage; keyVerification: HostKeyVerification }>(
			(resolve, reject) => {
				let resolved = false;
				/** The agent answered: from here on, an error is how the connection ends. */
				let established = false;
				/** Authentication succeeded: from here on, a close also fails what is pending. */
				let authenticated = false;
				const rejectOnce = (err: Error): void => {
					if (resolved) return;
					resolved = true;
					reject(err);
				};

				const resolveOnce = (msg: HelloMessage): void => {
					if (resolved) return;
					resolved = true;
					established = true;
					resolve({ hello: msg, keyVerification });
				};

				// Abort handler: destroy the ssh2 client immediately and reject.
				// Registered with { once: true } so it fires at most once even if abort
				// is already set (addEventListener fires synchronously in that case).
				if (signal) {
					const onAbort = (): void => {
						// client.destroy() terminates the TCP socket immediately without
						// waiting for the SSH close handshake — correct for cancellation.
						try {
							client.destroy();
						} catch {
							// ignore errors during forced teardown
						}
						this.client = null;
						this.channelOpen = false;
						rejectOnce(Object.assign(new Error("SSH connect aborted"), { name: "AbortError" }));
					};
					signal.addEventListener("abort", onAbort, { once: true });
				}

				// Use `on` (not `once`) so subsequent ssh2 error events (e.g.
				// KEY_EXCHANGE_FAILED / { code: 3 } emitted after hostVerifier rejection)
				// are also handled and don't become unhandled EventEmitter throws.
				// rejectOnce is idempotent — only the first call wins.
				client.on("error", (err) => {
					if (established) {
						// The hub is ending it: whatever goes wrong on the way out is not
						// a loss.
						if (this.closedByHub) return;
						this.detail?.failed(failureCategory(err, "network"));
						// The close that follows is what ends the session and reconnects
						// the host; only here is it known why, so it is said here, once.
						console.error(
							`[lasterm-ssh] lost the connection to ${hostname}:${port}: ${describeConnectionLoss(err)}`,
						);
						return;
					}
					// ssh2 may emit a plain object (e.g. { code: 3 }) rather than an Error
					// instance when hostVerifier returns false. Normalise to a proper Error
					// so callers (and vitest .rejects.toThrow()) always receive an Error.
					if (keyVerification.revoked) {
						const { file, line } = keyVerification.revoked;
						rejectOnce(
							Object.assign(
								new Error(
									`This host's key is marked @revoked in ${file}:${line}. Refusing to connect.`,
								),
								{ keyVerification },
							),
						);
						return;
					}
					if (differentDaemonKey(keyVerification.capturedFingerprint)) {
						rejectOnce(
							new Error("This SSH server differs from the one holding the saved terminals."),
						);
						return;
					}
					if (keyVerification.tofu) {
						// TOFU rejection — caller will prompt user for first-connect trust decision.
						rejectOnce(new Error("SSH_TOFU"));
						return;
					}
					if (keyVerification.mismatch) {
						rejectOnce(
							new Error(
								`Host key mismatch: expected ${storedFingerprint}, got ${keyVerification.capturedFingerprint}`,
							),
						);
						return;
					}
					// The server refused the password, or the agent did not sign with
					// the key: `start` asks for the password or the key's passphrase,
					// and dials again (#815, #876).
					rejectOnce(
						passwordRefusal(connectConfig, err) ??
							agentSignerFailure(connectConfig) ??
							(err instanceof Error ? err : new Error(String(err))),
					);
				});

				client.on("close", () => {
					// Closed before the agent answered (#1034). Before authentication,
					// after its banner, ssh2 says nothing else and the attempt would wait
					// for ever. After it, ssh2 fails the requests and channels still
					// pending just after this event, with errors that say more: those
					// settle it first, and this only if none did.
					const closedEarly = (): void =>
						rejectOnce(new Error("The SSH server closed the connection before it was ready"));
					if (authenticated) setImmediate(closedEarly);
					else closedEarly();
					// A connection whose password was refused, closed after the next
					// one began: its end is not that one's (#815).
					if (this.client !== null && this.client !== client) return;
					this.client = null;
					this.channelOpen = false;
					// The bastion carried this connection and nothing else: it ends
					// with it, whatever ended it — the hub, the host, the network, or
					// an attempt that failed. Nobody closes an agent whose connection
					// was lost, so no other place would (#609). What ended it is left
					// as it was: a loss stays a loss in the security log.
					this.endJumpRoute();
					this.emit("close", undefined);
				});

				client.on("ready", () => {
					authenticated = true;
					console.error("[lasterm-ssh] SSH ready");
					this.detail?.step("ssh_ready");
					this.keySigner = keySignerOf(connectConfig);
					// SEC-014: zero credentials immediately after successful auth
					if (connectConfig.password) connectConfig.password = "";
					if (connectConfig.passphrase) connectConfig.passphrase = "";
					// If aborted between TCP connect and the 'ready' event, tear down and bail.
					if (signal?.aborted) {
						this.cleanup();
						rejectOnce(Object.assign(new Error("SSH connect aborted"), { name: "AbortError" }));
						return;
					}
					this.authenticatedPeer = { username, fingerprint: keyVerification.capturedFingerprint };
					// Whether the server offers SFTP is asked once, now, beside the
					// deploy's first commands (#722). An upload waits for the answer, and
					// so does the agent's start: the host's status carries it as soon as
					// this connection is the host's, before any terminal is asked for.
					const sftpProbe = probeSftp(client).then((support) => {
						if (this.client === client) this.sftpSupport = support;
						console.error(
							support.offered
								? "[lasterm-ssh] SFTP: offered"
								: `[lasterm-ssh] SFTP: not offered (${support.reason}); the agent travels over the SSH command channel`,
						);
						return support;
					});
					// The deploy replaced the agent on disk. What that means is only
					// known once this connection has reached an agent: a daemon that was
					// already running still runs the one the upload replaced, and saying
					// "updated to the current version" then contradicted the host's
					// "outdated agent" ring beside it (#559). So it is said here, once,
					// with what was reached, and said all the same if nothing was.
					let replacedAgent = false;
					const announceReplacedAgent = (): void => {
						if (!replacedAgent) return;
						replacedAgent = false;
						this.deployOptions?.onAgentUpdated?.(this.host.id, {
							besideRunningDaemon: this.reachedRunningDaemon,
						});
					};
					const rejectForDecision = async (decision: AgentBinaryDecisionNeeded): Promise<void> => {
						console.error("[lasterm-ssh] agent binary needs a decision; closing the connection");
						await this.closeForDecision(client);
						rejectOnce(decision);
					};
					// Attach stream handler — called after deploy (or immediately if no deploy needed).
					const runAgent = (
						agentPath: string,
						os: HostOs | null,
						daemonPath?: string,
						arch = this.host.arch,
					): void => {
						const hostOs = os ?? this.host.os;
						this.remoteOs = hostOs;
						const helloTimeoutMs =
							(connectTimeoutMs ??
								(hostOs === "windows" ? WINDOWS_HELLO_TIMEOUT_MS : HELLO_TIMEOUT_MS)) +
							(shellStartAllowance(client) ?? 0);
						// A stdio agent is the command of the account's shell, which may
						// print before it starts (#749): its frames start at HELLO, and
						// what came before is skipped. Null once HELLO is found, and for a
						// daemon, whose stream carries frames alone.
						let seeker: HelloSeeker | null = daemonPath === undefined ? new HelloSeeker() : null;
						/** `what`, with what the shell printed before the agent, if it did. */
						const beforeHello = (what: string): Error =>
							new Error(
								seeker !== null && seeker.bytes > 0
									? `${what}: ${shellPreludeReason(seeker.bytes, username, hostOs)}`
									: what,
							);
						// The HELLO clock starts once there is a stream to say it on. Not
						// earlier: TOFU binary verification prompts (up to 30s) must not
						// race it, and neither may a daemon being launched, which has its
						// own deadline and, past it, says why — the daemon's own words from
						// its log. Started with the launch, this 5 s timer fired first and
						// replaced that with "Agent HELLO timeout", which says nothing.
						let helloTimeout: ReturnType<typeof setTimeout> | undefined;
						const pauseTransportTimeout = () => clearTimeout(helloTimeout);
						const startTransportTimeout = () => {
							helloTimeout = setTimeout(() => {
								// Still a bound on reaching the agent at all, well past the
								// daemon's own deadline so that its diagnosis comes first.
								const error = timedOut(new Error("The remote agent could not be reached"));
								if (this.interruptRelayStaging !== undefined) {
									// Stop the upload without closing the connection its cleanup needs.
									this.interruptRelayStaging(error);
									return;
								}
								this.cleanup();
								rejectOnce(error);
							}, connectTimeoutMs ?? TRANSPORT_TIMEOUT_MS);
						};
						startTransportTimeout();
						const startHelloClock = (): void => {
							clearTimeout(helloTimeout);
							helloTimeout = setTimeout(() => {
								this.cleanup();
								rejectOnce(timedOut(beforeHello("Agent HELLO timeout")));
							}, helloTimeoutMs);
						};

						// Either the agent is this connection's child, and dies with it,
						// or it is a daemon this connection merely reaches. Everything
						// after the stream is the same both ways: the protocol does not
						// know what carries it.
						const openTransport = (
							onStream: (stream: ClientChannel) => void,
							onError: (err: Error) => void,
						): void => {
							const execStdio = (why: (err: Error) => Error = (err) => err): void => {
								client.exec(agentPath, (err, stream) => {
									if (err) {
										onError(why(err));
										return;
									}
									// Read, and dropped: nobody else reads it, and once full it would
									// hold back the terminals of the same channel (#1339).
									stream.stderr.on("error", () => {});
									stream.stderr.resume();
									this.detail?.step("agent_started");
									onStream(stream);
								});
							};
							if (daemonPath === undefined) {
								this.reachedThrough = "stdio";
								execStdio();
								return;
							}
							this.reachRemoteDaemon(
								{
									conn: client,
									agentPath: daemonPath,
									logLevel: this.loggingConfig.logLevel,
									...(connectTimeoutMs !== undefined && { connectTimeoutMs }),
									logFormat: this.loggingConfig.logFormat,
									...(this.loggingConfig.logFilesKept !== undefined && {
										logFilesKept: this.loggingConfig.logFilesKept,
									}),
									...(this.daemonOnly && { launch: false }),
									...(this.deployOptions?.relayFirst?.(this.host) === true && {
										route: "relay" as const,
									}),
									...(this.daemonOnly && { relay: this.daemonOnlyRelay(hostname, hostOs, arch) }),
									os: hostOs,
								},
								arch,
								hostname,
								port,
								pauseTransportTimeout,
								startTransportTimeout,
								signal,
							)
								.then((attachment) => {
									this.usedRemoteDaemon = true;
									this.remoteDaemonPaths = attachment.paths;
									this.reachedThrough = attachment.reachedThrough;
									this.reachedRunningDaemon = !attachment.started;
									if (attachment.started) this.detail?.step("agent_started");
									if (attachment.refusalProven) {
										this.socketForwardingRefused = true;
										this.deployOptions?.onSocketForwardingRefused?.(this.host);
										console.error(`[lasterm-ssh] ${SOCKET_FORWARDING_REFUSED_MESSAGE}`);
									}
									console.error(
										`[lasterm-ssh] reached the remote daemon on ${attachment.paths.socket}` +
											(!attachment.started
												? " (already running)"
												: attachment.placement === null
													? " (started it)"
													: ` (started it ${describeRemoteDaemonPlacement(attachment.placement)})`) +
											(attachment.reachedThrough === "relay" ? " through the relay" : ""),
									);
									onStream(attachment.stream as unknown as ClientChannel);
								})
								.catch((err: unknown) => {
									// The Windows host forbids what would keep a daemon: the
									// agent runs on stdio, and the host says why (#755).
									// Nothing listened before the launch, so no daemon there
									// holds anything a stdio agent would start over.
									if (err instanceof RemoteDaemonUnavailable) {
										this.remoteDaemonUnavailable = err.reason;
										this.reachedThrough = "stdio";
										// A stdio agent is the shell's command, which
										// may print first (#749): seek its HELLO.
										seeker = new HelloSeeker();
										console.error(
											`[lasterm-ssh] ${err.message} The agent runs on stdio on this connection, and its terminals end with it.`,
										);
										execStdio();
										return;
									}
									onError(err instanceof Error ? err : new Error(String(err)));
								});
						};

						openTransport(
							(stream) => {
								announceReplacedAgent();
								startHelloClock();
								this.channel = stream;
								this.channelOpen = true;
								const rejectStagedRelayHandshake = (error: Error) => rejectOnce(error);
								if (this.assertStagedRelayCurrent !== undefined) {
									this.once("error", rejectStagedRelayHandshake);
								}

								// Set once the shell printed too much: nothing after it is read.
								let givenUp = false;
								// A malformed frame closes the connection (#763); before
								// HELLO has resolved start(), it is also why start() fails.
								const feed = (frames: Buffer): void => {
									this.handleData(frames);
									if (this.malformedFrame !== null) {
										clearTimeout(helloTimeout);
										rejectOnce(this.malformedFrame);
									}
								};
								stream.on("data", (data: Buffer) => {
									if (givenUp) return;
									if (seeker === null) {
										feed(data);
										return;
									}
									const seek = seeker.push(data);
									if (seek.found) {
										seeker = null;
										if (seek.prelude > 0) {
											console.error(
												`[lasterm-ssh] skipped ${seek.prelude} bytes the remote shell printed before the agent's HELLO`,
											);
										}
										feed(seek.frames);
									} else if (seek.given) {
										givenUp = true;
										clearTimeout(helloTimeout);
										rejectOnce(beforeHello("Agent HELLO not found"));
										this.cleanup();
									}
								});

								// A relay hands its channel over paused, its HELLO put back in
								// front (#755): reading starts here.
								stream.resume();

								stream.on("close", () => {
									this.off("error", rejectStagedRelayHandshake);
									clearTimeout(helloTimeout);
									this.sendQueue.clear();
									this.channel = null;
									this.channelOpen = false;
									client.end();
									// If the channel closed before the agent HELLO arrived, the remote
									// command exited (e.g. binary missing / immediate failure). Reject so
									// start() fails fast instead of hanging. rejectOnce is settled-once, so
									// this is a no-op once HELLO has already resolved the normal path.
									rejectOnce(beforeHello("Agent channel closed before HELLO"));
								});

								stream.on("error", (streamErr: Error) => {
									this.emit("error", streamErr);
								});

								this.sendQueue.attach(stream);

								// Wait for HELLO — emitted by AgentConnection.handleData once HELLO decoded
								this.once("ready", (msg: HelloMessage) => {
									this.off("error", rejectStagedRelayHandshake);
									console.error("[lasterm-ssh] agent HELLO received");
									clearTimeout(helloTimeout);
									resolveOnce(msg);
								});
							},
							async (err) => {
								announceReplacedAgent();
								clearTimeout(helloTimeout);
								if (err instanceof AgentBinaryDecisionNeeded) {
									await rejectForDecision(err);
									return;
								}
								// Nothing reached an agent: the connection, and the bastion
								// it went through, go with the attempt (#755).
								this.cleanup();
								rejectOnce(err);
							},
						);
					};

					if (this.deployOptions && !this.daemonOnly) {
						// Auto-deploy is best-effort: if it fails, we still try to run the agent
						// (the user may have installed it manually in a non-standard path).
						// DeployError (user-initiated rejection) propagates; infrastructure failures fall back.
						console.error("[lasterm-ssh] deploy phase starting");
						Promise.all([
							deployAgentIfNeeded(client, this.host, {
								...toDeployOptions(this.deployOptions, this.host, hostname),
								onAgentUpdated: () => {
									replacedAgent = true;
								},
								sftp: sftpProbe,
							}),
							sftpProbe,
						])
							.then(([result]) => {
								this.deployedThisSession = result.deployed;
								this.remoteMatchesHubVersionCache = result.remoteMatchesHubVersionCache;
								// Notify caller if new OS/arch info was detected (either via deploy or detection)
								if (result.os && result.arch) {
									this.deployOptions?.onOsDetected?.(this.host.id, result.os, result.arch);
								}
								// Check abort after the deploy await — deploy can take tens of seconds.
								if (signal?.aborted) {
									announceReplacedAgent();
									this.cleanup();
									rejectOnce(
										Object.assign(new Error("SSH connect aborted"), { name: "AbortError" }),
									);
									return;
								}
								console.error(
									`[lasterm-ssh] deploy result: remotePath=${result.remotePath} os=${result.os ?? "unknown"} arch=${result.arch ?? "unknown"}`,
								);
								console.error("[lasterm-ssh] exec lasterm-agent...");
								if (result.deployed) this.detail?.step("agent_deployed");
								this.remoteAgentPath = result.remotePath;
								runAgent(
									buildAgentCommandForDeployResult(result, this.loggingConfig),
									result.os,
									this.daemonBinary(result.remotePath),
								);
							})
							.catch(async (deployErr: unknown) => {
								announceReplacedAgent();
								// A binary nobody has approved: the question belongs to a
								// person, and nothing of ours stays open on the remote
								// machine while it is being answered. The caller asks and
								// comes again (#444).
								if (deployErr instanceof AgentBinaryDecisionNeeded) {
									await rejectForDecision(deployErr);
									return;
								}
								// User-initiated rejections must propagate — no fallback.
								if (deployErr instanceof DeployError) {
									console.error(
										`[lasterm-ssh] deploy result: rejected by user (${deployErr.code})`,
									);
									this.cleanup();
									rejectOnce(deployErr);
									return;
								}
								// SECURITY: do NOT fall back to running a possibly-unverified binary after a
								// deploy/replacement failure. The deployer may have detected a mismatched or
								// unverifiable remote agent (the binary the replacement was meant to overwrite);
								// exec'ing whatever `lasterm-agent` is on PATH would bypass the integrity/update
								// policy on first-use and unpinned hosts. Reject with a clear error. (A best-effort
								// fallback for manually-installed agents was considered but rejected — running an
								// unverified binary is the larger risk. See #43.)
								const deployErrMsg =
									deployErr instanceof Error ? deployErr.message : String(deployErr);
								console.error(`[lasterm-ssh] deploy result: failed — ${deployErrMsg}`);
								console.warn(
									`[ssh-agent] auto-deploy failed for host ${this.host.id}: ${deployErrMsg}`,
								);
								this.cleanup();
								rejectOnce(new AgentDeploymentFailed(deployErrMsg));
							});
					} else {
						void sftpProbe.then(async () => {
							// Aborted, or the connection failed, while the probe ran.
							if (resolved) return;
							console.error("[lasterm-ssh] exec lasterm-agent...");
							try {
								const system =
									this.daemonOnly && this.host.os === null
										? await detectRemoteOsArch(client, connectTimeoutMs)
										: null;
								if (resolved) return;
								this.detectedDaemonPlatform = system;
								const os = system?.os ?? this.host.os;
								runAgent(
									buildAgentCommand("lasterm-agent", os, this.loggingConfig, false),
									os,
									this.daemonBinary("lasterm-agent"),
									system?.arch ?? this.host.arch,
								);
							} catch (err) {
								this.cleanup();
								rejectOnce(err instanceof Error ? err : new Error(String(err)));
							}
						});
					}
				});

				connectWithoutDelay(client, connectConfig);
			},
		);
	}

	/** Send a protocol message to the remote agent via the SSH channel stdin (with backpressure). */
	send(msg: ProtocolMessage): void {
		if (!this.channel || !this.channelOpen) {
			throw new Error("SSH agent not connected");
		}
		this.detail?.sent(msg);
		this.sendQueue.send(Buffer.from(encodeFrame(msg)));
	}

	/**
	 * Run a command on this host, over the connection already open.
	 *
	 * Reusing it matters: opening another would ask for a password again, for a
	 * machine this hub is already talking to.
	 */
	async execOnHost(command: string): Promise<{ stdout: string; exitCode: number }> {
		const client = this.client;
		if (client === null) throw new Error("SSH agent not connected");
		const { sshExec } = await import("./ssh-exec.js");
		const { stdout, exitCode } = await sshExec(client, command);
		return { stdout, exitCode };
	}

	/**
	 * How to run the agent installed on this host for its logs, over this
	 * connection (#1339): the program at the path it deployed to, checked or
	 * started its agent from, whatever is there now; on a connection that
	 * deploys nothing for want of settings, the one of the PATH, as it is
	 * started; else the installed one, if its hash is `keptSha256`, the one this
	 * hub keeps for the host. Null when there is none. Nothing is downloaded,
	 * installed or asked.
	 *
	 * It reads the folder the agent reached named, or that of its channel.
	 */
	async logExportCommand(client: Client, keptSha256: string | null): Promise<string | null> {
		const os = this.remoteOs ?? this.host.os;
		// As the agent named it: one a page would not show is still its folder.
		const folder = this.helloMessage?.logsDir || null;
		// An agent on stdio is started without a channel.
		const channel = this.reachedThrough === "stdio" ? "release" : this.remoteDaemonChannel;
		const program =
			this.remoteAgentPath ??
			this.relayAgentPath ??
			(this.deployOptions === undefined
				? "lasterm-agent"
				: await this.vouchedAgent(client, os, keptSha256));
		return program === null ? null : logExportCommand(program, os, channel, folder);
	}

	/** The agent on the host whose hash this hub knows, where this connection deployed none. */
	private async vouchedAgent(
		client: Client,
		knownOs: HostOs | null,
		keptSha256: string | null,
	): Promise<string | null> {
		const os = knownOs ?? (await detectRemoteOsArch(client))?.os ?? null;
		if (os === null) return null;
		const { paths, binarySha256 } = this.daemonSelection ?? {};
		if (os === "linux" && paths && binarySha256) {
			const path = `${paths.dir}/lasterm-agent`;
			if ((await getRemoteSha256(client, path, os)) === binarySha256) return path;
		}
		if (keptSha256 === null) return null;
		const { existing } = await selectRemoteAgentPath(client, os);
		if (existing === null) return null;
		return (await getRemoteSha256(client, existing, os)) === keptSha256 ? existing : null;
	}

	async verifiedDaemonControlBinary(): Promise<string | null> {
		if (!this.client || !this.deployOptions) return null;
		const { hostname } = parseSshHost(this.host.sshHost ?? this.host.label);
		const checked = await this.checkDaemonBinary(
			this.client,
			this.remoteOs,
			this.host.arch,
			hostname,
		);
		return checked.kind === "verified" ? checked.path : null;
	}

	/** Close the SSH channel and the underlying SSH connection. */
	/** Open on the final SSH client, which can retain an unanswered request until it closes. */
	openTcpPort(host: string, port: number, signal: AbortSignal): Promise<ClientChannel> {
		const client = this.client;
		if (!client || !this.connected || signal.aborted)
			return Promise.reject(new SshTcpOpenError("other"));
		if (this.pendingTcpOpens >= 32) return Promise.reject(new SshTcpOpenError("busy"));
		this.pendingTcpOpens++;
		return new Promise((resolve, reject) => {
			let settled = false;
			const cancel = () => fail("other");
			const timer = setTimeout(() => fail("timeout"), 5_000);
			timer.unref();
			function finish(): boolean {
				if (settled) return false;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", cancel);
				return true;
			}
			function fail(code: SshPortDiagnostic): void {
				if (finish()) reject(new SshTcpOpenError(code));
			}
			signal.addEventListener("abort", cancel, { once: true });
			try {
				client.forwardOut("127.0.0.1", 0, host, port, (error, stream) => {
					this.pendingTcpOpens--;
					if (error || !stream) {
						const reason = (error as (Error & { reason?: number }) | undefined)?.reason;
						fail(
							reason === 1 ? "forwarding_denied" : reason === 2 ? "destination_failed" : "other",
						);
					} else if (finish()) {
						resolve(stream);
					} else {
						stream.destroy();
					}
				});
			} catch {
				this.pendingTcpOpens--;
				fail("other");
			}
		});
	}

	async close(): Promise<void> {
		this.closedByHub = true;
		this.cleanup();
	}

	get connected(): boolean {
		return this.client !== null && this.channelOpen;
	}

	get idle(): boolean {
		return this.sendQueue.idle;
	}

	/**
	 * The SSH connection to this host while the agent is reached over it, for
	 * the hub's own requests on the host: browsing its files (#832). Reusing it
	 * matters, as for `execOnHost`: another would ask for a password again.
	 */
	get sshConnection(): Client | null {
		return this.connected ? this.client : null;
	}

	protected describeAgent(): string {
		return `The agent on ${this.host.label || this.host.sshHost || this.host.id}`;
	}

	protected logWarning(message: string): void {
		console.warn(`[lasterm-ssh] ${message}`);
	}

	/**
	 * Log out of the bastion this connection travels through, if it does.
	 *
	 * A bastion left logged in with nothing going through it is this
	 * connection's leftover, not someone else's problem.
	 */
	private endJumpRoute(): void {
		const route = this.jumpRoute;
		if (route === null) return;
		this.jumpRoute = null;
		try {
			route.close();
		} catch {
			// ignore errors during cleanup
		}
	}

	private async closeForDecision(client: Client): Promise<void> {
		if (this.client !== client) return;
		const closed = new Promise<void>((resolve) => client.once("close", resolve));
		this.cleanup();
		await closed;
	}

	private cleanup(): void {
		this.sendQueue.clear();
		this.endJumpRoute();
		if (this.channel) {
			try {
				this.channel.close();
			} catch {
				// ignore errors during cleanup
			}
			this.channel = null;
			this.channelOpen = false;
		}
		if (this.client) {
			try {
				this.client.end();
			} catch {
				// ignore errors during cleanup
			}
			this.client = null;
		}
	}
}
