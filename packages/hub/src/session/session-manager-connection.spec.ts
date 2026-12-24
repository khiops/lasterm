import { sshAddress, targetRoute } from "../ssh-route.js";
/**
 * A host's Connect, Reconnect and Disconnect, asked for from its menu (#648),
 * against a mock SSH server: the agent on stdio, or a daemon reached over its
 * socket that keeps its terminals across connections.
 *
 * Every connection the hub opens is counted by the server, so a reconnect the
 * hub was not asked for is seen.
 */

import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import websocket from "@fastify/websocket";
import {
	type AgentSpawnMessage,
	type AuthPromptMessage,
	decodeMessage,
	encodeFrame,
	encodeMessage,
	FrameReader,
	generateId,
	type HelloMessage,
	type Host,
	type HostVerifyMessage,
	PROTOCOL_VERSION,
	type ProtocolMessage,
	type UiAttachOkMessage,
} from "@lasterm/shared";
import Fastify from "fastify";
import ssh2, { Server } from "ssh2";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { registerChannelRoutes } from "../api/channels.js";
import { registerConfigRoutes } from "../api/config.js";
import { registerFileArchiveRoutes } from "../api/file-archive.js";
import { registerHostConnectionRoutes, transfersText } from "../api/host-connection.js";
import { registerHostRoutes } from "../api/hosts.js";
import { registerSessionRoutes } from "../api/sessions.js";
import { createToken, upsertPrimaryToken } from "../auth.js";
import { HUB_VERSION } from "../build-version.js";
import { ConfigResolver } from "../config.js";
import { DownloadTickets } from "../files/download-tickets.js";
import { takeArchiveTickets } from "../files/read-host.fixture.js";
import { discardingSecurityLog } from "../logging/security-log.js";
import { createRestBearerCheck } from "../rest-bearer.js";
import { openDatabases, openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { registerWsRoutes } from "../ws/ws-handler.js";
import { AgentRefusedHub } from "./agent-connection.js";
import {
	deployAgentIfNeeded,
	getBinaryCacheDir,
	stageRecoveryAgent,
	WINDOWS_ARCH_COMMANDS,
	WINDOWS_REPLY_MARKER,
	windowsFindAgentScript,
	windowsHashScript,
} from "./agent-deployer.js";
import * as agentLauncher from "./agent-launcher.js";
import type { ChannelLifecycleManager } from "./channel-lifecycle-manager.js";
import { LastermAgent } from "./lasterm-agent.js";
import { fixturePosixCommand, fixturePosixReply } from "./posix-reply.fixture.js";
import { socketForwardingRefusedOn } from "./remote-daemon.js";
import {
	type SessionState,
	type SharedSessionContext,
	trustedOnceFor,
	trustOnce,
} from "./session-context.js";
import { SessionManager, type WsClient } from "./session-manager.js";
import { SshAgent } from "./ssh-agent.js";
import type { SshConnectionManager } from "./ssh-connection-manager.js";
import { sshDaemonRoute } from "./ssh-daemon-selection.js";
import { encodedPowerShell } from "./ssh-file-transport.js";

// The mock host already runs its agent: nothing to upload, nothing to check.
vi.mock("./agent-deployer.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./agent-deployer.js")>()),
	deployAgentIfNeeded: vi.fn().mockResolvedValue({
		deployed: false,
		remoteMatchesHubVersionCache: false,
		remotePath: "lasterm-agent",
		os: null,
		arch: null,
	}),
	stageRecoveryAgent: vi.fn().mockResolvedValue("a".repeat(64)),
}));

function rsaPem(): string {
	return generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "pkcs1", format: "pem" },
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
	}).privateKey;
}

const HOST_KEY = rsaPem();
const KEY_DIR = makeTempDir("lasterm-host-connection-");
const CLIENT_KEY_PATH = join(KEY_DIR, "client.pem");
writeFileSync(CLIENT_KEY_PATH, rsaPem(), { mode: 0o600 });
/** A key that needs its passphrase (#860). */
const ENCRYPTED_KEY_PATH = join(KEY_DIR, "encrypted.pem");
writeFileSync(
	ENCRYPTED_KEY_PATH,
	generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "pkcs1", format: "pem" },
		privateKeyEncoding: {
			type: "pkcs1",
			format: "pem",
			cipher: "aes-256-cbc",
			passphrase: "not-a-real-secret",
		},
	}).privateKey,
	{ mode: 0o600 },
);

const HOST_FINGERPRINT = (() => {
	const parsed = ssh2.utils.parseKey(HOST_KEY);
	if (parsed instanceof Error) throw parsed;
	const key = Array.isArray(parsed) ? parsed[0] : parsed;
	return `SHA256:${createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
})();

afterAll(async () => {
	await removeTempDir(KEY_DIR);
});

// ─── The mock host ───────────────────────────────────────────────────────────

type Stream = NodeJS.ReadWriteStream & { exit?: (code: number) => void };

interface MockHost {
	withholdHello: boolean;
	helloShells?: string[];
	port: number;
	/** SSH connections it accepted. */
	connections: number;
	disconnections: number;
	authentications: number;
	tcpDestinations: Array<{ host: string; port: number }>;
	holdingStreamClosed: boolean;
	/** The one SSH destination this server carries while acting as a bastion. */
	proxyTarget?: { host: string; port: number };
	holdsAuthentication: boolean;
	releaseAuthentication: (() => void) | null;
	/** Times its daemon's socket was reached. */
	socketOpens: number;
	socketAttempts: string[];
	refuseStreamLocal?: boolean;
	/** The terminals its daemon holds, reported alive on every connection. */
	held: string[];
	stops: boolean[];
	/** Daemons launched, and stopped through `--stop`, where it refuses socket forwarding. */
	daemonLaunches: number;
	daemonStops: number;
	/** Relays the hub ran that reached the daemon (#755). */
	relays: number;
	/** The hash `sha256sum` reports for an agent `which` finds on PATH, or none. */
	installedAgentSha: string | null;
	/**
	 * What a Windows host's `--daemon --detach` says (#755): started, or its
	 * SSH session's job forbids breaking away.
	 */
	detach: "started" | "breakaway-refused";
	/** The arguments of every Windows launch the hub ran there, decoded (#755). */
	windowsArgs: string[];
	/** The installed agent predates `--attach`: clap's usage error, no marker. */
	relayPredates: boolean;
	/** Where that agent is: on PATH at /usr/local/bin, or off PATH under ~/.local/bin. */
	installedOffPath: boolean;
	/** `sha256sum` fails on the installed agent. */
	installedHashUnreadable: boolean;
	relayStage?: {
		bytes?: Buffer;
		corrupt?: boolean;
		digestReads?: number;
		refuseAllocation?: boolean;
		holdInstalledHash?: boolean;
		releaseInstalledHash?: () => void;
		holdFinalHash?: boolean;
		releaseFinalHash?: () => void;
		holdRelayHello?: boolean;
		releaseRelayHello?: () => void;
		interruptUpload?: "close" | "stall";
		cleanup?: "pending" | "refused";
	};
	/** Every command run over SSH, in order, before anything answers it (#701). */
	execs: string[];
	/**
	 * A daemon host's socket, when no daemon answers on it: `silent`, nothing
	 * listens; `unknown`, the host cannot say; `refusing`, it listens and the
	 * channel still fails. `running` (the default) answers (#701).
	 */
	daemonSocket: "running" | "silent" | "unknown" | "refusing";
	onlyDaemonSocket?: string;
	dropsOnLaunch?: boolean;
	stateDir: string;
	recoveryRelayExit?: number;
	/** Its daemon says `stop-accepted`, and answers a STOP with STOP_ACCEPTED (#700). */
	acknowledgesStop: boolean;
	/** With `acknowledgesStop`: the link drops after STOP, before any STOP_ACCEPTED. */
	dropsOnStop: boolean;
	/** Another hub starts a terminal after the empty inventory, so the daemon refuses STOP. */
	refusesStopForOtherHub: boolean;
	/** Its daemon refuses this hub's AUTH (#701). */
	refusesAuth: boolean;
	/** Its daemon's list waits for `releaseList` (#701). */
	holdsList: boolean;
	releaseList: () => void;
	/** Its daemon never sends its list (#701). */
	neverLists: boolean;
	/** The daemon connection whose list is held, to say things before it. */
	listStream: Stream | null;
	/** The latest authenticated daemon stream, including when its list was sent. */
	lastDaemonStream: Stream | null;
	/** The version its agent says in HELLO. */
	agentVersion: string;
	protocolVersion?: number;
	/** Its daemon takes LOG_DETAIL, and what it was sent (#1339). */
	logDetail: boolean;
	wishes: string[];
	authRequests: number;
	/** How many more socket channels fail before one opens (#701). */
	rejectsOpens: number;
	/** SPAWNs answered, and whether the next SPAWN_OK waits for `releaseSpawn`. */
	spawns: number;
	inputs: { channelId: string; text: string }[];
	attaches: string[];
	echoHeldInput: boolean;
	answerHeldAttach: boolean;
	holdAttachReply?: (release: () => void) => void;
	attachReplyDelayMs?: number;
	holdsSpawn: boolean;
	rejectsSpawn?: boolean;
	releaseSpawn: () => void;
	/** The channels its daemon was told to DESTROY. */
	destroys: string[];
	/** Terminal commands in the order the daemon received them. */
	terminalCommands: { type: "SPAWN" | "DESTROY"; channelId: string }[];
	/** Its daemon reports the end (137) of a terminal it is told to destroy, before what follows (#1113). */
	exitsOnDestroy: boolean;
	/** End every SSH connection it holds, leaving it listening. */
	dropLinks: () => void;
	close: () => Promise<void>;
}

/** What a Windows agent says when its SSH session's job forbids breaking away. */
const BREAKAWAY_REFUSED =
	"this SSH session's job does not allow a process to break away; the daemon would end with the connection";

const ENCODED_POWERSHELL = "powershell -NoProfile -NonInteractive -EncodedCommand ";
const WINDOWS_AGENT_PATH = "C:\\Users\\pi\\bin\\lasterm-agent.exe";

/** The arguments a Windows launch of the agent passes, decoded; null for any other command. */
function windowsLaunchArgs(command: string): string | null {
	if (!command.startsWith(ENCODED_POWERSHELL)) return null;
	const script = Buffer.from(command.slice(ENCODED_POWERSHELL.length), "base64").toString(
		"utf16le",
	);
	const encoded =
		/\$a=\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']*)'\)\)/.exec(
			script,
		)?.[1];
	return encoded === undefined ? null : Buffer.from(encoded, "base64").toString("utf8");
}

function hello(
	daemon = false,
	acknowledgesStop = false,
	agentVersion = HUB_VERSION,
	availableShells?: string[],
	version = PROTOCOL_VERSION,
	logDetail = false,
): Buffer {
	return Buffer.from(
		encodeFrame({
			type: "HELLO",
			version,
			agentVersion,
			...(availableShells !== undefined && { availableShells }),
			capabilities: [
				"multiplex",
				"snapshot",
				"resize",
				...(daemon ? ["hub-identity"] : []),
				...(daemon && acknowledgesStop ? ["stop-accepted"] : []),
				...(logDetail ? ["log-detail"] : []),
			],
		}),
	);
}

/** What a daemon lists after AUTH: its terminals, then the end. */
function listHeld(stream: Stream, remote: MockHost): void {
	for (const channelId of remote.held) {
		stream.write(
			Buffer.from(
				encodeFrame({
					type: "AGENT_CHANNEL_STATE",
					channelId,
					title: "bash",
					pid: 4242,
					alive: true,
				}),
			),
		);
	}
	stream.write(Buffer.from(encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 })));
}

/** An agent: HELLO, then a SPAWN_OK for every SPAWN, under the id asked for or a new one. */
function serveAgent(stream: Stream, remote?: MockHost, deferSpawnReply = false): void {
	const reader = new FrameReader();
	stream.on("data", (data: Buffer) => {
		for (const msg of reader.push(data)) {
			if (msg.type === "AUTH" && remote) {
				remote.authRequests++;
				remote.lastDaemonStream = stream;
				if (remote.refusesAuth) {
					stream.write(
						Buffer.from(
							encodeFrame({ type: "ERROR", code: "AUTH_INVALID", message: "not this hub" }),
						),
					);
					stream.end();
					continue;
				}
				if (remote.neverLists) {
					remote.listStream = stream;
					continue;
				}
				if (remote.holdsList) {
					remote.listStream = stream;
					// A daemon that refuses says so when it answers, whenever that is.
					remote.releaseList = () => {
						if (!remote.refusesAuth) return listHeld(stream, remote);
						stream.write(
							Buffer.from(
								encodeFrame({ type: "ERROR", code: "AUTH_INVALID", message: "not this hub" }),
							),
						);
						stream.end();
					};
					continue;
				}
				listHeld(stream, remote);
				continue;
			}
			if (msg.type === "LOG_DETAIL" && remote) {
				remote.wishes.push(msg.level);
				continue;
			}
			if (msg.type === "STOP" && remote) {
				remote.stops.push(msg.force === true);
				if (remote.refusesStopForOtherHub) {
					stream.write(
						Buffer.from(
							encodeFrame({
								type: "ERROR",
								code: "OTHER_HUBS_HOLD_CHANNELS",
								message: "other hubs hold channels here",
								otherOwnerChannels: 1,
							}),
						),
					);
					continue;
				}
				if (remote.acknowledgesStop && !remote.dropsOnStop) {
					stream.write(Buffer.from(encodeFrame({ type: "STOP_ACCEPTED" })));
				}
				stream.end();
				continue;
			}
			if (msg.type === "DESTROY" && remote) {
				const { channelId } = msg as { channelId: string };
				remote.destroys.push(channelId);
				remote.terminalCommands.push({ type: "DESTROY", channelId });
				if (remote.exitsOnDestroy) {
					stream.write(
						Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId, exitCode: 137 })),
					);
				}
				continue;
			}
			if (msg.type === "INPUT" && remote) {
				remote.inputs.push({ channelId: msg.channelId, text: Buffer.from(msg.data).toString() });
				if (remote.echoHeldInput && remote.held.includes(msg.channelId)) {
					stream.write(
						Buffer.from(
							encodeFrame({
								type: "OUTPUT",
								channelId: msg.channelId,
								seq: 2,
								ts: "",
								data: msg.data,
							}),
						),
					);
				}
				continue;
			}
			if (msg.type === "ATTACH" && "requestId" in msg && remote) {
				remote.attaches.push(msg.channelId);
				if (remote.answerHeldAttach && remote.held.includes(msg.channelId)) {
					const answer = () =>
						stream.write(
							Buffer.from(
								encodeFrame({
									type: "ATTACH_OK",
									channelId: msg.channelId,
									requestId: msg.requestId,
									snapshot: {
										serialized: "daemon screen",
										cols: 80,
										rows: 24,
										cursorX: 0,
										cursorY: 0,
									},
									lastSeq: 0,
								}),
							),
						);
					if (remote.holdAttachReply) remote.holdAttachReply(answer);
					else if (remote.attachReplyDelayMs) setTimeout(answer, remote.attachReplyDelayMs).unref();
					else answer();
				}
				continue;
			}
			if (msg.type !== "SPAWN") continue;
			const spawn = msg as AgentSpawnMessage;
			const channelId = spawn.channelId ?? generateId();
			const answer = (): void => {
				stream.write(
					Buffer.from(
						encodeFrame({
							type: "SPAWN_OK",
							requestId: spawn.requestId,
							channelId,
						}),
					),
				);
			};
			if (remote) {
				remote.spawns++;
				remote.terminalCommands.push({ type: "SPAWN", channelId });
			}
			if (remote?.holdsSpawn) {
				remote.releaseSpawn = answer;
				continue;
			}
			if (remote?.rejectsSpawn) {
				stream.write(
					Buffer.from(
						encodeFrame({
							type: "SPAWN_ERR",
							requestId: spawn.requestId,
							code: "SHELL_NOT_FOUND",
							message: "Shell not found",
						}),
					),
				);
				continue;
			}
			if (deferSpawnReply) setImmediate(answer);
			else answer();
		}
	});
	if (!remote?.withholdHello) {
		stream.write(
			hello(
				remote !== undefined,
				remote?.acknowledgesStop === true,
				remote?.agentVersion,
				remote?.helloShells,
				remote?.protocolVersion,
				remote?.logDetail,
			),
		);
	}
}

/**
 * An SSH server that lets anyone in. Its agent runs on stdio for any command,
 * or, `daemon`, is a daemon already running: its state directory is where the
 * hub looks, and its socket says what it holds.
 *
 * `refusesForwarding` is an sshd with `AllowStreamLocalForwarding no` (#765):
 * every socket channel fails as one to an empty socket does, while the
 * daemon a launch starts listens until its `--stop`, and `--stdio` runs.
 */
function mockHost(
	daemon: boolean,
	refusesForwarding = false,
	windowsHost = false,
	hostKey = HOST_KEY,
	port = 0,
): Promise<MockHost> {
	const ends: Array<() => void> = [];
	const result: MockHost = {
		withholdHello: false,
		port: 0,
		connections: 0,
		disconnections: 0,
		authentications: 0,
		tcpDestinations: [],
		holdingStreamClosed: false,
		holdsAuthentication: false,
		releaseAuthentication: null,
		socketOpens: 0,
		socketAttempts: [],
		held: [],
		stops: [],
		daemonLaunches: 0,
		daemonStops: 0,
		relays: 0,
		detach: "started",
		windowsArgs: [],
		installedAgentSha: null,
		relayPredates: false,
		installedOffPath: false,
		installedHashUnreadable: false,
		execs: [],
		daemonSocket: "running",
		stateDir: "/home/pi/.local/state/lasterm",
		acknowledgesStop: false,
		dropsOnStop: false,
		refusesStopForOtherHub: false,
		refusesAuth: false,
		holdsList: false,
		releaseList: () => {},
		neverLists: false,
		listStream: null,
		lastDaemonStream: null,
		agentVersion: HUB_VERSION,
		logDetail: false,
		wishes: [],
		authRequests: 0,
		rejectsOpens: 0,
		spawns: 0,
		inputs: [],
		attaches: [],
		echoHeldInput: false,
		answerHeldAttach: false,
		holdsSpawn: false,
		releaseSpawn: () => {},
		destroys: [],
		terminalCommands: [],
		exitsOnDestroy: false,
		dropLinks: () => {
			for (const end of ends.splice(0)) end();
		},
		close: async () => {},
	};
	let listening = false;
	/**
	 * The relay (#755): the daemon itself once it listens, else what the relay
	 * says on stderr, with the 1 a PowerShell shell would leave.
	 */
	const answerRelay = (stream: Stream, listens: boolean, absentExit = 1): void => {
		const relay = stream as Stream & { stderr: NodeJS.WritableStream };
		if (result.relayPredates) {
			relay.stderr.write("error: unexpected argument '--attach' found\n");
			stream.exit?.(2);
			stream.end();
			return;
		}
		relay.stderr.write("lasterm-attach: start\n");
		if (listens) {
			result.relays++;
			if (result.relayStage?.holdRelayHello) {
				result.relayStage.releaseRelayHello = () => serveAgent(stream, result);
			} else serveAgent(stream, result);
			return;
		}
		relay.stderr.write("lasterm-attach: nothing-listens\n");
		stream.exit?.(absentExit);
		stream.end();
	};
	/**
	 * What a Windows host answers (#755): each command a PowerShell launch of
	 * the agent, with exit status 1 for every failure, as PowerShell leaves it.
	 */
	const answerWindows = (stream: Stream, args: string): void => {
		const relay = stream as Stream & { stderr: NodeJS.WritableStream };
		if (args === "--stdio") {
			serveAgent(stream);
			return;
		}
		if (args.startsWith("--attach")) {
			answerRelay(stream, result.daemonSocket === "running");
			return;
		}
		if (args.startsWith("--daemon --detach")) {
			result.daemonLaunches++;
			if (result.detach === "started") {
				result.daemonSocket = "running";
				relay.stderr.write("lasterm-detach: started\n");
				stream.exit?.(0);
			} else {
				relay.stderr.write(`lasterm-detach: breakaway-refused\n${BREAKAWAY_REFUSED}\n`);
				stream.exit?.(1);
			}
			stream.end();
			return;
		}
		if (args === "--stop") {
			result.daemonStops++;
			result.daemonSocket = "silent";
			stream.write("stopped\n");
			stream.exit?.(0);
			stream.end();
			return;
		}
		stream.exit?.(1);
		stream.end();
	};
	/** What a host that refuses the forwarding answers. */
	const answerRefusing = (stream: Stream, command: string): void => {
		if (command.includes("--stdio")) {
			serveAgent(stream);
			return;
		}
		if (command.includes("--attach")) {
			answerRelay(stream, listening);
			return;
		}
		if (command.includes("/proc/net/unix")) {
			stream.write(`lasterm-socket: ${listening ? "listening" : "silent"}\n`);
		} else if (command.includes("--daemon")) {
			result.daemonLaunches++;
			listening = true;
		} else if (command.includes("--stop")) {
			result.daemonStops++;
			listening = false;
			stream.write("stopped\n");
		}
		stream.exit?.(0);
		stream.end();
	};
	const server = new Server({ hostKeys: [hostKey] }, (conn) => {
		result.connections++;
		ends.push(() => conn.end());
		conn.on("close", () => result.disconnections++);
		conn.on("error", () => {});
		conn.on("authentication", (ctx) => {
			result.authentications++;
			if (result.holdsAuthentication) result.releaseAuthentication = () => ctx.accept();
			else ctx.accept();
		});
		conn.on("ready", () => {
			conn.on("tcpip", (accept, reject, info) => {
				result.tcpDestinations.push({ host: info.destIP, port: info.destPort });
				if (result.proxyTarget) {
					if (
						info.destIP !== result.proxyTarget.host ||
						info.destPort !== result.proxyTarget.port
					) {
						reject();
						return;
					}
					const stream = accept();
					const target = net.createConnection(result.proxyTarget.port, "127.0.0.1");
					stream.on("error", () => target.destroy());
					target.on("error", () => stream.destroy());
					stream.once("close", () => target.destroy());
					target.once("close", () => stream.destroy());
					stream.pipe(target).pipe(stream);
					return;
				}
				if (info.destIP === "holding.example" && info.destPort === 5522) {
					const stream = accept();
					stream.once("close", () => {
						result.holdingStreamClosed = true;
					});
					stream.write("holding the TCP connection open");
					stream.resume();
					return;
				}
				if (info.destIP !== "service.example" || info.destPort !== 5522) {
					reject();
					return;
				}
				const stream = accept();
				let request = "";
				stream.on("data", (chunk: Buffer) => {
					request += chunk.toString();
				});
				stream.on("end", () => stream.end(`service: ${request}`));
			});
			conn.on("session", (accept) => {
				const session = accept();
				// An ordinary OpenSSH host: it offers the SFTP the hub asks about once connected (#722).
				session.on("sftp", (acceptSftp, rejectSftp) => {
					if (result.relayStage !== undefined) rejectSftp();
					else acceptSftp();
				});
				session.on("exec", (acceptExec, _reject, info) => {
					const stream = acceptExec() as Stream;
					const posix = fixturePosixCommand(info.command);
					result.execs.push(posix ?? info.command);
					if (info.command.startsWith("rm -f -- /tmp/lasterm-relay.")) {
						const cleanup = result.relayStage?.cleanup;
						if (cleanup === "pending") return;
						if (cleanup === "refused") {
							stream.exit?.(1);
							stream.end();
							return;
						}
					}
					// What a connection test reads of the system once connected (#1228).
					if (posix === "uname -sm") {
						if (!windowsHost) stream.write(fixturePosixReply("Linux x86_64\n", "loading fzf "));
						stream.exit?.(windowsHost ? 1 : 0);
						stream.end();
						return;
					}
					if (windowsHost && info.command === WINDOWS_ARCH_COMMANDS[0]) {
						stream.write(`${WINDOWS_REPLY_MARKER}AMD64\n`);
						stream.exit?.(0);
						stream.end();
						return;
					}
					const windows = windowsLaunchArgs(info.command);
					if (windows !== null) {
						result.windowsArgs.push(windows);
						answerWindows(stream, windows);
						return;
					}
					if (windowsHost) {
						let answer: string | null = null;
						if (info.command === encodedPowerShell(windowsFindAgentScript())) {
							answer = result.installedAgentSha
								? Buffer.from(WINDOWS_AGENT_PATH, "utf8").toString("base64")
								: "";
						} else if (info.command === encodedPowerShell(windowsHashScript(WINDOWS_AGENT_PATH))) {
							answer = result.installedAgentSha;
						}
						if (answer !== null) stream.write(`${WINDOWS_REPLY_MARKER}\n${answer}\n`);
						stream.exit?.(answer === null ? 1 : 0);
						stream.end();
						return;
					}
					if (posix !== null) {
						const relay = result.relayStage;
						const staged = "/tmp/lasterm-relay.AbC123/lasterm-agent";
						if (relay && posix.startsWith(`umask 077; cat > ${staged} `)) {
							if (relay.interruptUpload) {
								stream.once("data", (data: Buffer) => {
									relay.bytes = data.subarray(0, 3);
									if (relay.interruptUpload === "close") {
										stream.exit?.(1);
										stream.end();
									}
								});
								return;
							}
							const chunks: Buffer[] = [];
							stream.on("data", (data: Buffer) => chunks.push(data));
							stream.once("end", () => {
								const bytes = Buffer.concat(chunks);
								relay.bytes = bytes;
								stream.write(fixturePosixReply(String(bytes.length), "loading fzf "));
								stream.exit?.(0);
								stream.end();
							});
							return;
						}
						const installed = result.installedOffPath
							? "/home/pi/.local/bin/lasterm-agent"
							: "/usr/local/bin/lasterm-agent";
						let answer: string | null = null;
						if (posix.includes("XDG_STATE_HOME")) answer = result.stateDir;
						else if (posix === 'printf %s "$HOME"') answer = "/home/pi";
						else if (posix.includes("mktemp -d -- /tmp/lasterm-relay.XXXXXX")) {
							answer = relay?.refuseAllocation ? null : "/tmp/lasterm-relay.AbC123";
						} else if (posix === `sha256sum '${staged}'` && relay?.bytes !== undefined) {
							relay.digestReads = (relay.digestReads ?? 0) + 1;
							if (relay.corrupt && relay.digestReads === 2)
								relay.bytes = Buffer.alloc(relay.bytes.length, 45);
							answer = `${createHash("sha256").update(relay.bytes).digest("hex")}  ${staged}\n`;
						} else if (posix.includes("mktemp -d")) {
							const template = /mktemp -d (\/[a-zA-Z0-9._/-]+)XXXXXX\)/.exec(posix)?.[1];
							if (template !== undefined) answer = `${template}AbC123`;
						} else if (
							posix.startsWith("sha256sum ") &&
							posix.includes("/r-AbC123/lasterm-agent")
						) {
							answer = `${"a".repeat(64)}  fixture-agent\n`;
						} else if (result.installedAgentSha) {
							if (
								result.installedOffPath
									? posix.startsWith('test -x "$HOME/.local/bin/lasterm-agent"')
									: posix === "which lasterm-agent"
							) {
								answer = `${installed}\n`;
							} else if (posix === `sha256sum '${installed}'` && !result.installedHashUnreadable) {
								answer = `${result.installedAgentSha}  ${installed}\n`;
							}
						}
						const sendAnswer = () => {
							if (answer !== null) stream.write(fixturePosixReply(answer, "loading fzf "));
							stream.exit?.(answer === null ? 1 : 0);
							stream.end();
						};
						if (relay?.holdInstalledHash && posix === `sha256sum '${installed}'`) {
							relay.holdInstalledHash = false;
							relay.releaseInstalledHash = sendAnswer;
						} else if (
							relay?.holdFinalHash &&
							posix === `sha256sum '${staged}'` &&
							relay.digestReads === 2
						) {
							relay.releaseFinalHash = sendAnswer;
						} else sendAnswer();
						return;
					}
					if (!daemon || info.command.includes("--stdio")) {
						serveAgent(stream);
						return;
					}
					if (refusesForwarding) {
						answerRefusing(stream, info.command);
						return;
					}
					if (info.command.includes("--attach")) {
						const selected =
							result.onlyDaemonSocket === undefined ||
							info.command.includes(result.onlyDaemonSocket);
						answerRelay(
							stream,
							selected && (result.daemonSocket === "running" || result.daemonSocket === "refusing"),
							result.recoveryRelayExit,
						);
						return;
					}
					if (info.command.includes("/proc/net/unix")) {
						// The socket table: what a host that cannot read it prints is nothing.
						const outside =
							result.onlyDaemonSocket !== undefined &&
							!info.command.includes(result.onlyDaemonSocket);
						if (outside || result.daemonSocket === "silent")
							stream.write("lasterm-socket: silent\n");
						else if (result.daemonSocket === "refusing" || result.daemonSocket === "running")
							stream.write("lasterm-socket: listening\n");
					} else if (info.command.includes("--daemon")) {
						result.daemonLaunches++;
						if (result.dropsOnLaunch) {
							conn.end();
							return;
						}
						result.daemonSocket = "running";
					}
					stream.exit?.(0);
					stream.end();
				});
			});
			(
				conn as unknown as {
					on: (
						event: "openssh.streamlocal",
						listener: (
							accept: () => Stream,
							reject: () => void,
							info: { socketPath: string },
						) => void,
					) => void;
				}
			).on("openssh.streamlocal", (accept, reject, info) => {
				result.socketAttempts.push(info.socketPath);
				if (
					!daemon ||
					refusesForwarding ||
					result.refuseStreamLocal ||
					result.daemonSocket !== "running" ||
					(result.onlyDaemonSocket !== undefined && result.onlyDaemonSocket !== info.socketPath)
				) {
					reject();
					return;
				}
				if (result.rejectsOpens > 0) {
					result.rejectsOpens--;
					reject();
					return;
				}
				result.socketOpens++;
				// HELLO; what it holds once AUTH says who asks (#127).
				serveAgent(accept(), result);
			});
		});
	});
	server.on("error", () => {});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", reject);
			result.port = (server.address() as net.AddressInfo).port;
			result.close = () => {
				for (const end of ends) end();
				return new Promise((done) => server.close(() => done()));
			};
			resolve(result);
		});
	});
}

/** Waits for `condition`, and fails saying what was awaited if it does not come. */
async function until(what: string, condition: () => boolean, withinMs = 8_000): Promise<void> {
	const deadline = performance.now() + withinMs;
	while (!condition()) {
		if (performance.now() > deadline)
			throw new Error(`still waiting after ${withinMs} ms: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

// ─── The hub ─────────────────────────────────────────────────────────────────

interface Harness {
	sm: SessionManager;
	ctx: SharedSessionContext;
	metaDal: MetaDAL;
	dbManager: ReturnType<typeof openTestDatabases>;
	sshMgr: SshConnectionManager;
	host: Host;
	remote: MockHost;
	/** A window, and everything the hub sent it. */
	window: WsClient;
	heard: ProtocolMessage[];
	restart: (channelId: string) => Promise<{ statusCode: number; json(): unknown }>;
	hostAction: (action: "connect" | "reconnect") => Promise<{ statusCode: number }>;
}

const lifecycleOf = (h: Harness): ChannelLifecycleManager =>
	(h.sm as unknown as { lifecycle: ChannelLifecycleManager }).lifecycle;

const cleanups: Array<() => Promise<void> | void> = [];
/** Every SSH agent a test started, in order. */
const SshAgentsSeen = new Set<SshAgent>();

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function hubWith(
	options: {
		daemon: boolean;
		pinned?: boolean;
		windowId?: string;
		pin?: string;
		/** The pin as 0.14.3 wrote it, padded, then migration 022 as an upgrade runs it. */
		pinnedBy0143?: boolean;
		refusesForwarding?: boolean;
		/** The key the hub signs in with; one that needs no passphrase by default. */
		keyPath?: string;
		/** The host's stored daemon setting, when not `daemon` (#701). */
		stored?: boolean | null;
		daemonDefault?: boolean;
		/** The host's stored OS; unknown by default. */
		os?: "linux" | "darwin" | "windows" | null;
		/** Keep detailed logs, and give its agent the capability (#1339). */
		logDetail?: boolean;
		/** A Windows SSH server that rejects Unix commands during OS detection. */
		strictWindows?: boolean;
	} = {
		daemon: false,
	},
): Promise<Harness> {
	const remote = await mockHost(options.daemon, options.refusesForwarding, options.strictWindows);
	const dbManager = openTestDatabases();
	const metaDal = new MetaDAL(dbManager.meta);
	remote.logDetail = options.logDetail === true;
	const logsDir = options.logDetail ? makeTempDir("lasterm-connection-logs-") : undefined;
	if (logsDir !== undefined) cleanups.push(() => removeTempDir(logsDir));
	const config =
		options.daemonDefault === undefined && !options.logDetail
			? undefined
			: new ConfigResolver(metaDal);
	if (config !== undefined && options.daemonDefault !== undefined) {
		const configDir = makeTempDir("lasterm-connection-config-");
		cleanups.push(() => removeTempDir(configDir));
		config.loadFromFile(configDir);
		await config.saveGlobalKey("ssh", "remoteDaemon", options.daemonDefault);
	}
	const sm = new SessionManager(
		dbManager,
		undefined,
		undefined,
		config,
		undefined,
		undefined,
		logsDir,
	);
	const internals = sm as unknown as { ctx: SharedSessionContext; sshMgr: SshConnectionManager };
	const { ctx } = internals;
	const host = ctx.metaDal.createHost({
		type: "ssh",
		label: options.daemon ? "pi" : "box",
		sshHost: "127.0.0.1",
		sshPort: remote.port,
		sshAuth: "key",
		sshKeyPath: options.keyPath ?? CLIENT_KEY_PATH,
		sshRemoteDaemon: options.stored === undefined ? options.daemon : options.stored,
		...(options.os !== undefined && { os: options.os }),
	});
	if (options.pinned !== false)
		ctx.metaDal.updateHostFingerprint(
			host.id,
			HOST_FINGERPRINT,
			targetRoute(host, (id) => sshAddress(ctx.metaDal.getHost(id))),
		);

	sm.logDetail?.hostsChanged();

	if (options.pin !== undefined)
		dbManager.meta
			.prepare("UPDATE hosts SET ssh_fingerprint = ? WHERE id = ?")
			.run(options.pin, host.id);
	if (options.pinnedBy0143) {
		dbManager.meta
			.prepare("UPDATE hosts SET ssh_fingerprint = ? WHERE id = ?")
			.run(`${HOST_FINGERPRINT}=`, host.id);
		const migration = readFileSync(
			new URL("../storage/migrations/meta/022-unpadded-ssh-pins.sql", import.meta.url),
			"utf-8",
		);
		dbManager.meta.exec(migration.replace(/INSERT INTO schema_version[^;]*;/, ""));
	}

	const heard: ProtocolMessage[] = [];
	const window: WsClient = {
		id: options.windowId ?? "c-window",
		send: (msg) => heard.push(msg),
		attachedChannels: new Set(),
	};
	sm.addClient(window);

	// Every connection a test starts is seen to end before the hub goes.
	const closed: Array<Promise<unknown>> = [];
	const start = SshAgent.prototype.start;
	const tracking = vi.spyOn(SshAgent.prototype, "start").mockImplementation(function (
		this: SshAgent,
		...args: Parameters<SshAgent["start"]>
	) {
		closed.push(new Promise<void>((resolve) => this.once("close", resolve)));
		SshAgentsSeen.add(this);
		return start.apply(this, args);
	});
	cleanups.push(async () => {
		await remote.close();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all(closed),
			new Promise((resolve) => {
				timer = setTimeout(resolve, 5_000);
			}),
		]);
		clearTimeout(timer);
		sm.beginQuit();
		await sm.shutdown();
		dbManager.close();
		tracking.mockRestore();
	});
	const restart = async (channelId: string) => {
		const server = Fastify({ logger: false });
		try {
			registerChannelRoutes(server, metaDal, sm);
			return await server.inject({ method: "POST", url: `/api/channels/${channelId}/restart` });
		} finally {
			await server.close();
		}
	};
	const hostAction = async (action: "connect" | "reconnect") => {
		const server = Fastify({ logger: false });
		try {
			registerHostConnectionRoutes(server, metaDal, sm);
			return await server.inject({ method: "POST", url: `/api/hosts/${host.id}/${action}` });
		} finally {
			await server.close();
		}
	};
	return {
		sm,
		ctx,
		metaDal,
		dbManager,
		sshMgr: internals.sshMgr,
		host,
		remote,
		window,
		heard,
		restart,
		hostAction,
	};
}

/** Its agent, when connected. */
function agentOf(h: Harness): SshAgent | undefined {
	const agent = h.ctx.agents.get(h.host.id);
	return agent instanceof SshAgent && agent.connected ? agent : undefined;
}

/** Connect the host as its menu's Connect does, and wait for it. */
async function connected(h: Harness): Promise<SshAgent> {
	const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
	if (outcome.kind !== "connecting") throw new Error(`not connecting: ${outcome.kind}`);
	await expect(outcome.done).resolves.toBe(true);
	const agent = agentOf(h);
	if (agent === undefined) throw new Error("no agent after connecting");
	return agent;
}

async function unusedLoopbackPort(): Promise<number> {
	const address = net.createServer();
	address.listen(0, "127.0.0.1");
	await once(address, "listening");
	const port = (address.address() as net.AddressInfo).port;
	await new Promise<void>((resolve) => address.close(() => resolve()));
	return port;
}

function sshPortsApi(h: Harness) {
	const api = Fastify({ logger: false });
	cleanups.push(() => api.close());
	registerHostConnectionRoutes(api, h.metaDal, h.sm);
	registerHostRoutes(api, h.metaDal, h.sm);
	const host = `/api/hosts/${h.host.id}`;
	return { api, host, url: `${host}/ssh-ports` };
}

async function connectWindow(h: Harness) {
	const api = Fastify({ logger: false });
	cleanups.push(() => api.close());
	await api.register(websocket);
	await registerWsRoutes(api, h.sm);
	await api.ready();
	const known = new Set(h.ctx.clients.keys());
	const socket = await api.injectWS("/ws");
	cleanups.push(() => socket.terminate());
	const messages: ProtocolMessage[] = [];
	socket.on("message", (data: Buffer) => {
		const frame = decodeMessage(new Uint8Array(data));
		messages.push(frame);
		h.heard.push(frame);
	});
	const clientId = [...h.ctx.clients.keys()].find((id) => !known.has(id));
	if (clientId === undefined) throw new Error("no WebSocket client added");
	return { socket, clientId, messages };
}

it("forwards an enabled SSH port over the existing connection", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	await connected(h);
	const originalConnections = h.remote.connections;
	const { api, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();

	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode, created.body).toBe(201);
	let status = await api.inject({ method: "GET", url });
	for (let attempt = 0; status.json()[0]?.status !== "listening" && attempt < 20; attempt++) {
		await delay(25);
		status = await api.inject({ method: "GET", url });
	}
	expect(status.json()[0]).toMatchObject({ status: "listening", local_port: port });
	for (const request of ["one", "two"]) {
		const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
		try {
			await once(socket, "connect");
			socket.end(request);
			const chunks: Buffer[] = [];
			for await (const chunk of socket) chunks.push(chunk as Buffer);
			expect(Buffer.concat(chunks).toString()).toBe(`service: ${request}`);
		} finally {
			socket.destroy();
		}
	}
	const { id } = created.json<{ id: string }>();
	const nextPort = await unusedLoopbackPort();
	const edited = await api.inject({
		method: "PATCH",
		url: `${url}/${id}`,
		payload: { local_port: nextPort },
	});
	expect(edited.statusCode, edited.body).toBe(200);
	expect(edited.json()).toMatchObject({ id, local_port: nextPort, status: "starting" });
	await vi.waitFor(async () => {
		const listing = await api.inject({ method: "GET", url });
		expect(listing.json()[0]).toMatchObject({ id, local_port: nextPort, status: "listening" });
	});
	const moved = net.createConnection({ host: "127.0.0.1", port: nextPort, allowHalfOpen: true });
	try {
		await once(moved, "connect");
		moved.end("after the port change");
		const chunks: Buffer[] = [];
		for await (const chunk of moved) chunks.push(chunk as Buffer);
		expect(Buffer.concat(chunks).toString()).toBe("service: after the port change");
	} finally {
		moved.destroy();
	}
	const retired = net.createConnection(port, "127.0.0.1");
	try {
		await expect(once(retired, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
	} finally {
		retired.destroy();
	}
	expect(h.remote.connections).toBe(originalConnections);
});

it("forwards a saved port on the final SSH host through its bastion", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	const bastion = await mockHost(false);
	cleanups.push(() => bastion.close());
	bastion.proxyTarget = { host: "127.0.0.1", port: h.remote.port };
	const jump = h.metaDal.createHost({
		type: "ssh",
		label: "Bastion",
		sshHost: "127.0.0.1",
		sshPort: bastion.port,
		sshAuth: "key",
		sshKeyPath: CLIENT_KEY_PATH,
	});
	h.metaDal.updateHostFingerprint(
		jump.id,
		HOST_FINGERPRINT,
		targetRoute(jump, (id) => sshAddress(h.metaDal.getHost(id))),
	);
	h.metaDal.updateHost(h.host.id, { sshProxyHostId: jump.id });
	const routedHost = h.metaDal.getHost(h.host.id);
	if (!routedHost) throw new Error("Missing target host");
	h.metaDal.updateHostFingerprint(
		routedHost.id,
		HOST_FINGERPRINT,
		targetRoute(routedHost, (id) => sshAddress(h.metaDal.getHost(id))),
	);
	const { api, host, url } = sshPortsApi(h);
	expect((await api.inject({ method: "POST", url: `${host}/connect` })).statusCode).toBe(202);
	await until(
		"the SSH connection through the bastion is accepted",
		() => agentOf(h) !== undefined && !h.ctx.acquisitions.has(h.host.id),
	);
	const port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode).toBe(201);
	await vi.waitFor(async () => {
		const view = await api.inject({ method: "GET", url });
		expect(view.json()[0]?.status).toBe("listening");
	});
	const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
	try {
		await once(socket, "connect");
		socket.end("through the bastion");
		const reply = await (async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of socket) chunks.push(chunk as Buffer);
			return Buffer.concat(chunks).toString();
		})().then(
			(data) => ({ data }),
			(error: unknown) => ({ error }),
		);
		expect(bastion.tcpDestinations).toEqual([{ host: "127.0.0.1", port: h.remote.port }]);
		expect(h.remote.tcpDestinations).toEqual([{ host: "service.example", port: 5522 }]);
		expect(reply).toEqual({ data: "service: through the bastion" });
	} finally {
		socket.destroy();
	}
	expect(bastion.connections).toBe(1);
	expect(h.remote.connections).toBe(1);
});

it("closes a live forwarded flow and frees its port while the hub shuts down", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	const agent = await connected(h);
	const { api, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "holding.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode).toBe(201);
	await vi.waitFor(async () => {
		const view = await api.inject({ method: "GET", url });
		expect(view.json()[0]?.status).toBe("listening");
	});
	const socket = net.createConnection(port, "127.0.0.1");
	let localClosed = false;
	socket.once("close", () => {
		localClosed = true;
	});
	const close = agent.close.bind(agent);
	let allowClose!: () => void;
	const holdClose = new Promise<void>((resolve) => {
		allowClose = resolve;
	});
	let channelClosedAtTeardown: boolean | undefined;
	const closingAgent = vi.spyOn(agent, "close").mockImplementation(async () => {
		channelClosedAtTeardown = h.remote.holdingStreamClosed;
		await holdClose;
		await close();
	});
	let shutdown: Promise<void> | undefined;
	try {
		const [data] = await once(socket, "data");
		expect(String(data)).toBe("holding the TCP connection open");
		expect(localClosed).toBe(false);
		expect(h.remote.holdingStreamClosed).toBe(false);
		h.sm.beginQuit();
		shutdown = h.sm.shutdown();
		await until("shutdown reaches SSH teardown", () => closingAgent.mock.calls.length > 0);
		expect(channelClosedAtTeardown).toBe(true);
		expect(agent.connected).toBe(true);
		await until(
			"the TCP client closes while the SSH transport is still alive",
			() => localClosed,
			1_000,
		);
		await until(
			"the service channel closes before SSH teardown",
			() => h.remote.holdingStreamClosed,
			1_000,
		);
		const replacement = net.createServer();
		try {
			replacement.listen(port, "127.0.0.1");
			await once(replacement, "listening");
		} finally {
			await new Promise<void>((resolve) => replacement.close(() => resolve()));
		}
	} finally {
		socket.destroy();
		allowClose();
		await shutdown;
		closingAgent.mockRestore();
	}
});

it("keeps a forwarded response queued on the local socket when the SSH channel closes", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	await connected(h);
	const { api, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();
	const saved = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(saved.statusCode).toBe(201);
	let view = await api.inject({ method: "GET", url });
	for (let attempt = 0; view.json()[0]?.status === "starting" && attempt < 20; attempt++) {
		await delay(25);
		view = await api.inject({ method: "GET", url });
	}
	expect(view.json()[0]?.status).toBe("listening");
	const write = net.Socket.prototype._write;
	let queuedWrite: (() => void) | undefined;
	let forwardingSocket: net.Socket | undefined;
	const slowLocalWrite = vi.spyOn(net.Socket.prototype, "_write").mockImplementation(function (
		this: net.Socket,
		chunk,
		encoding,
		callback,
	) {
		if (this.localPort === port) {
			forwardingSocket = this;
			queuedWrite = () => write.call(this, chunk, encoding, callback);
			return;
		}
		write.call(this, chunk, encoding, callback);
	});
	const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
	try {
		await once(socket, "connect");
		socket.end("pending local write");
		await until("the forwarded data is waiting to be written", () => queuedWrite !== undefined);
		await until(
			"the SSH channel ended with a local write pending",
			() => forwardingSocket?.writableEnded === true || forwardingSocket?.destroyed === true,
		);
		queuedWrite?.();
		const chunks: Buffer[] = [];
		for await (const chunk of socket) chunks.push(chunk as Buffer);
		expect(Buffer.concat(chunks).toString()).toBe("service: pending local write");
	} finally {
		slowLocalWrite.mockRestore();
		socket.destroy();
	}
});

it("keeps SSH ports available if an older daemon refuses automatic retirement", async () => {
	const h = await hubWith({ daemon: true, os: "linux" });
	h.remote.agentVersion = "0.25.0";
	h.remote.acknowledgesStop = true;
	h.remote.refusesStopForOtherHub = true;
	const { api, url } = sshPortsApi(h);
	const agent = await connected(h);
	await until("the hub asks the older daemon to stop", () => h.remote.stops.length > 0);
	const terminal = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
	expect(terminal).not.toBeNull();
	expect(agentOf(h)).toBe(agent);
	const port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode).toBe(201);
	let response = await api.inject({ method: "GET", url });
	for (let attempt = 0; response.json()[0]?.status === "starting" && attempt < 20; attempt++) {
		await delay(25);
		response = await api.inject({ method: "GET", url });
	}
	expect(response.json()[0]).toMatchObject({
		enabled: true,
		status: "listening",
		local_port: port,
	});
	const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
	try {
		await once(socket, "connect");
		socket.end("after retirement refusal");
		const chunks: Buffer[] = [];
		for await (const chunk of socket) chunks.push(chunk as Buffer);
		expect(Buffer.concat(chunks).toString()).toBe("service: after retirement refusal");
	} finally {
		socket.destroy();
	}
});

it("restores enabled ports with their SSH session", { timeout: 15_000 }, async () => {
	const h = await hubWith({ daemon: false, os: "linux", windowId: generateId() });
	const { api, host, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode, created.body).toBe(201);
	const { id } = created.json<{ id: string }>();
	const status = async (value: string) => {
		const response = await api.inject({ method: "GET", url });
		expect(response.json()).toEqual([
			expect.objectContaining({ id, local_port: port, status: value }),
		]);
	};
	const waitFor = (value: string) => vi.waitFor(() => status(value), { timeout: 6_000 });
	const notices = () =>
		h.heard.filter((msg) => "code" in msg && msg.code === "SSH_PORTS_ROUTE_CHANGED");
	await status("waiting");
	const original = await connected(h);
	await waitFor("listening");
	const open = net.createConnection(port, "127.0.0.1");
	try {
		await once(open, "connect");
		const ended = once(open, "close");
		open.resume();
		h.remote.dropLinks();
		await ended;
		await until("automatic SSH reconnect adopts another agent", () => {
			const agent = agentOf(h);
			return agent !== undefined && agent !== original;
		});
		await waitFor("listening");
	} finally {
		open.destroy();
	}
	expect(notices()).toEqual([]);

	const renamed = await api.inject({ method: "PUT", url: host, payload: { label: "Renamed" } });
	expect(renamed.statusCode).toBe(200);
	await status("listening");
	const beforeEdit = net.createConnection(port, "127.0.0.1");
	cleanups.push(() => {
		beforeEdit.destroy();
	});
	await once(beforeEdit, "connect");
	beforeEdit.resume();
	const routeClosed = once(beforeEdit, "close");
	const updated = await api.inject({
		method: "PUT",
		url: host,
		payload: { ssh_user: "other-account" },
	});
	expect(updated.statusCode, updated.body).toBe(200);
	await routeClosed;
	await status("reconnect_required");
	expect(notices()).toHaveLength(1);
	const oldAgent = agentOf(h);
	h.remote.dropLinks();
	await until("the automatic transport changes account", () => {
		const agent = agentOf(h);
		return (
			agent !== undefined &&
			agent !== oldAgent &&
			agent.authenticatedPeer?.username === "other-account"
		);
	});
	await status("reconnect_required");
	const probe = await api.inject({ method: "POST", url: `${url}/${id}/test` });
	expect(probe.json()).toMatchObject({ result: "unavailable", diagnostic: "reconnect_required" });
	const alreadyConnected = await api.inject({ method: "POST", url: `${host}/connect` });
	expect(alreadyConnected.statusCode).toBe(200);
	await status("reconnect_required");
	expect(notices()).toHaveLength(1);
	const connection = await api.inject({
		method: "POST",
		url: `${host}/reconnect`,
		payload: { client_id: h.window.id },
	});
	expect(connection.statusCode, connection.body).toBe(202);
	await waitFor("listening");
	expect(notices()).toHaveLength(1);
	const stopped = await api.inject({
		method: "PATCH",
		url: `${url}/${id}`,
		payload: { enabled: false },
	});
	expect(stopped.json()).toMatchObject({ enabled: false, status: "disabled" });
	await status("disabled");
});

it("keeps the previous forwarding authority when reconnecting from a terminal", async () => {
	const h = await hubWith({ daemon: false, os: "linux", windowId: generateId() });
	await connected(h);
	const { api, host, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();
	const saved = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(saved.statusCode, saved.body).toBe(201);
	const expectPort = async (status: string) => {
		const response = await api.inject({ method: "GET", url });
		expect(response.json()[0]).toMatchObject({ local_port: port, enabled: true, status });
	};
	await vi.waitFor(() => expectPort("listening"));
	const disconnected = await api.inject({ method: "POST", url: `${host}/disconnect` });
	expect(disconnected.statusCode, disconnected.body).toBe(200);
	await until("the original SSH connection is gone", () => agentOf(h) === undefined);
	const edited = await api.inject({
		method: "PUT",
		url: host,
		payload: { ssh_user: "changed-account" },
	});
	expect(edited.statusCode, edited.body).toBe(200);
	const resumed = await api.inject({
		method: "POST",
		url: `${host}/connect`,
		payload: { client_id: h.window.id, resume_terminal: true },
	});
	expect(resumed.statusCode, resumed.body).toBe(202);
	await until(
		"the terminal reconnect obtains its SSH transport",
		() => agentOf(h)?.authenticatedPeer?.username === "changed-account",
	);
	await expectPort("reconnect_required");
	const accepted = await api.inject({
		method: "POST",
		url: `${host}/reconnect`,
		payload: { client_id: h.window.id },
	});
	expect(accepted.statusCode, accepted.body).toBe(202);
	await vi.waitFor(() => expectPort("listening"));
});

it.each(["Connect", "Reconnect"] as const)(
	"keeps ports suspended when a %s retry uses a route saved after the request",
	async (action) => {
		const replacingInventory = action === "Reconnect";
		const h = await hubWith({ daemon: replacingInventory, os: "linux", windowId: generateId() });
		const { api, host, url } = sshPortsApi(h);
		const port = await unusedLoopbackPort();
		const created = await api.inject({
			method: "POST",
			url,
			payload: {
				local_port: port,
				remote_host: "service.example",
				remote_port: 5522,
				enabled: true,
			},
		});
		expect(created.statusCode).toBe(201);
		const { id } = created.json<{ id: string }>();
		const saveAccount = (ssh_user: string) =>
			api.inject({ method: "PUT", url: host, payload: { ssh_user } });
		expect((await saveAccount("requested-account")).statusCode).toBe(200);
		let saveRetriedRoute = async () => {
			expect((await saveAccount("retried-account")).statusCode).toBe(200);
		};
		let usedRetriedRoute = () => agentOf(h)?.authenticatedPeer?.username === "retried-account";
		if (replacingInventory) {
			const bastion = await mockHost(false);
			const replacement = await mockHost(false);
			for (const server of [bastion, replacement]) {
				cleanups.push(() => server.close());
				server.proxyTarget = { host: "127.0.0.1", port: h.remote.port };
			}
			const jump = h.metaDal.createHost({
				type: "ssh",
				label: "Bastion",
				sshHost: "127.0.0.1",
				sshPort: bastion.port,
				sshAuth: "key",
				sshKeyPath: CLIENT_KEY_PATH,
			});
			h.metaDal.updateHost(h.host.id, { sshProxyHostId: jump.id });
			const trustRoutes = () => {
				for (const hostId of [jump.id, h.host.id]) {
					const current = h.metaDal.getHost(hostId);
					if (!current) throw new Error("Missing host");
					h.metaDal.updateHostFingerprint(
						hostId,
						HOST_FINGERPRINT,
						targetRoute(current, (key) => sshAddress(h.metaDal.getHost(key))),
					);
				}
			};
			trustRoutes();
			saveRetriedRoute = async () => {
				const response = await api.inject({
					method: "PUT",
					url: `/api/hosts/${jump.id}`,
					payload: { ssh_port: replacement.port },
				});
				expect(response.statusCode).toBe(200);
				trustRoutes();
			};
			usedRetriedRoute = () => replacement.connections === 1 && agentOf(h)?.connected === true;
			h.remote.holdsList = true;
			expect(
				(
					await api.inject({
						method: "POST",
						url: `${host}/connect`,
						payload: { client_id: h.window.id },
					})
				).statusCode,
			).toBe(202);
			await until(
				"the old published daemon is reading inventory",
				() => h.remote.listStream !== null && agentOf(h)?.connected === true,
			);
		}
		const connector = h.sm as unknown as {
			_connectSshAgent(hostId: string, host: Host, ...args: unknown[]): Promise<unknown>;
		};
		const dial = connector._connectSshAgent.bind(h.sm);
		let reached = false;
		let retry!: () => void;
		const allowRetry = new Promise<void>((resolve) => {
			retry = resolve;
		});
		// Simulate the retry's new route resolution after a paused binary approval.
		// The transport itself still connects to a real SSH server.
		const paused = vi
			.spyOn(connector, "_connectSshAgent")
			.mockImplementationOnce(async (hostId, _, ...args) => {
				reached = true;
				await allowRetry;
				const latest = h.metaDal.getHost(hostId);
				if (!latest) throw new Error("Host disappeared during the simulated retry");
				return dial(hostId, latest, ...args);
			});
		try {
			const answer = await api.inject({
				method: "POST",
				url: `${host}/${action.toLowerCase()}`,
				payload: { client_id: h.window.id },
			});
			expect(answer.statusCode, answer.body).toBe(202);
			await until("the admitted request starts a new SSH dial", () => reached);
			await saveRetriedRoute();
		} finally {
			h.remote.holdsList = false;
			retry();
			paused.mockRestore();
		}
		await until(
			"the retried SSH connection is accepted",
			() => !h.ctx.acquisitions.has(h.host.id) && usedRetriedRoute(),
		);
		const pending = await api.inject({ method: "GET", url });
		expect(pending.json()[0]).toMatchObject({ enabled: true, status: "reconnect_required" });
		const refused = await api.inject({ method: "POST", url: `${url}/${id}/test` });
		expect(refused.json()).toMatchObject({
			result: "unavailable",
			diagnostic: "reconnect_required",
		});
	},
);

it("tests the saved SSH destination without changing the listener", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	const { api, url } = sshPortsApi(h);
	const local_port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port, remote_host: "service.example", remote_port: 5522, enabled: false },
	});
	expect(created.statusCode).toBe(201);
	const { id } = created.json<{ id: string }>();
	const test = () => api.inject({ method: "POST", url: `${url}/${id}/test` });
	expect((await test()).json()).toMatchObject({ result: "unavailable" });
	await connected(h);
	expect((await test()).json()).toMatchObject({
		result: "connected",
		checked_at: expect.any(String),
	});
	const changed = await api.inject({
		method: "PATCH",
		url: `${url}/${id}`,
		payload: { remote_port: 5523 },
	});
	expect(changed.json()).toMatchObject({
		id,
		status: "disabled",
		enabled: false,
		remote_port: 5523,
	});
	expect((await test()).json()).toMatchObject({
		result: "failed",
		diagnostic: "destination_failed",
	});
	expect((await api.inject({ method: "GET", url })).json()).toEqual([
		expect.objectContaining({ id, status: "disabled", enabled: false }),
	]);
});

describe("detailed logging and a connection being taken over (#1339)", () => {
	async function takenOver(): Promise<{ h: Harness; settle: () => Promise<unknown> }> {
		const h = await hubWith({ daemon: true, stored: true, os: "linux", logDetail: true });
		h.sm.logDetail?.switchMachine(h.host.id, true);
		h.remote.holdsList = true;
		const connect = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (connect.kind !== "connecting") throw new Error(connect.kind);
		await until("the daemon inventory is pending", () => h.remote.listStream !== null);
		return { h, settle: () => connect.done };
	}
	const aWhile = () => new Promise((resolve) => setTimeout(resolve, 200));

	it("asks its agent only once its terminals are known", async () => {
		const { h, settle } = await takenOver();
		await aWhile();
		expect(h.remote.wishes).toEqual([]);
		h.remote.releaseList();
		await settle();
		await until("the wish", () => h.remote.wishes.length > 0);
		expect(h.remote.wishes).toEqual(["debug"]);
	});

	it("sends nothing to an agent whose host became a local one meanwhile", async () => {
		const { h, settle } = await takenOver();
		h.metaDal.updateHost(h.host.id, { type: "local" });
		h.sm.logDetail?.hostsChanged();
		h.remote.releaseList();
		await settle().catch(() => {});
		await aWhile();
		expect(h.remote.wishes).toEqual([]);
		// Its connection ends as a local host's does, before the databases close.
		h.remote.dropLinks();
		await until("its session is over", () => !h.ctx.sessions.has(h.host.id));
	});

	it("its host is not deleted meanwhile, and stays on", async () => {
		const { h, settle } = await takenOver();
		expect(h.sm.deleteHost(h.host.id)).toMatchObject({ kind: "refused", code: "HOST_BUSY" });
		h.remote.releaseList();
		await settle();
		await until("the wish", () => h.remote.wishes.length > 0);
		expect(h.remote.wishes).toEqual(["debug"]);
	});

	it.each([
		["trace", "info"],
		["debug", "info"],
		["warn", "warn"],
		["error", "error"],
	] as const)("with the hub at %s, launches a remote daemon at %s", async (level, launched) => {
		const h = await hubWith({ daemon: true, stored: true, os: "linux", logDetail: true });
		h.ctx.agentConfig = { ...h.ctx.agentConfig, logLevel: level };
		h.remote.daemonSocket = "silent";
		const connect = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (connect.kind !== "connecting") throw new Error(connect.kind);
		await connect.done.catch(() => {});
		const launches = h.remote.execs.filter((command) => /--daemon/.test(command));
		expect(launches.length).toBeGreaterThan(0);
		for (const command of launches) {
			expect(command).toMatch(new RegExp(`--log-level '?${launched}'?( |$)`));
		}
	});

	const detailOf = (h: Harness): Record<string, unknown>[] => {
		const logsDir = h.sm.logDetail?.state().machines[0]?.logsDir as string;
		// A line still being written has no line feed yet.
		return readdirSync(logsDir)
			.filter((name) => name.startsWith("hub-detail."))
			.flatMap((name) => readFileSync(join(logsDir, name), "utf8").split("\n").slice(0, -1))
			.map((line) => JSON.parse(line));
	};

	it("says why a daemon that refuses this hub was not taken up", async () => {
		const { h, settle } = await takenOver();
		h.remote.refusesAuth = true;
		h.remote.releaseList();
		await settle().catch(() => {});
		const failures = () => detailOf(h).filter(({ step }) => step === "failed");
		await until("the failure", () => failures().length > 0);
		expect(failures()).toEqual([
			expect.objectContaining({ hostId: h.host.id, category: "agent_refused_hub" }),
		]);
		expect(h.remote.wishes).toEqual([]);
	});

	it("says why one that left before its list was not taken up", async () => {
		const { h, settle } = await takenOver();
		h.remote.listStream?.end();
		await settle().catch(() => {});
		const ends = () => detailOf(h).filter(({ step }) => step === "failed" || step === "closed");
		await until("its end", () => ends().length > 0);
		expect(ends()).toEqual([expect.objectContaining({ step: "failed", category: "inventory" })]);
	});

	it("says that a daemon never listed its terminals", async () => {
		const { h, settle } = await takenOver();
		await settle().catch(() => {});
		await until("the line", () =>
			detailOf(h).some(
				({ msg, hostId }) => msg === "its terminals are not known" && hostId === h.host.id,
			),
		);
	}, 15_000);

	it("sends nothing to a connection given up before its list ended", async () => {
		const { h, settle } = await takenOver();
		h.sm.disconnectHost(h.host.id);
		h.remote.releaseList();
		await settle().catch(() => {});
		h.sm.logDetail?.switchMachine(h.host.id, false);
		h.sm.logDetail?.switchMachine(h.host.id, true);
		await aWhile();
		expect(h.remote.wishes).toEqual([]);
	});
});

it("keeps an enabled SSH port waiting while daemon authentication is unresolved", async () => {
	const h = await hubWith({ daemon: true, stored: true, os: "linux", windowId: generateId() });
	h.remote.holdsList = true;
	const { api, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode).toBe(201);
	const { id } = created.json<{ id: string }>();
	const connect = h.sm.connectHost(h.host.id, { clientId: h.window.id });
	if (connect.kind !== "connecting") throw new Error(connect.kind);
	await until("the daemon inventory is pending", () => h.remote.listStream !== null);
	try {
		const pending = await api.inject({ method: "GET", url });
		expect(pending.json()[0]).toMatchObject({ status: "waiting" });
		const test = await api.inject({ method: "POST", url: `${url}/${id}/test` });
		expect(test.json()).toMatchObject({ result: "unavailable" });
		const local = net.createConnection(port, "127.0.0.1");
		await expect(once(local, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
	} finally {
		h.remote.refusesAuth = true;
		h.remote.releaseList();
	}
	await expect(connect.done).resolves.toBe(false);
	expect((await api.inject({ method: "GET", url })).json()[0]).toMatchObject({ status: "waiting" });
});

it("refuses invalid or cross-host SSH port requests", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	const { api, url } = sshPortsApi(h);
	const other = h.metaDal.createHost({ type: "ssh", label: "Other", sshHost: "example.com" });
	const local = h.metaDal.createHost({ type: "local", label: "Local" });
	const ports = { local_port: 5522, remote_host: "::1", remote_port: 443, enabled: true };
	const created = await api.inject({ method: "POST", url, payload: ports });
	expect(created.statusCode).toBe(201);
	const { id } = created.json<{ id: string }>();
	const detail = `${url}/${id}`;
	for (const bad of [
		{ local_port: "5522" },
		{ remote_port: 65536 },
		{ remote_port: 0.1 },
		{ remote_host: "service:3000" },
		{ remote_host: "user@service" },
		{ bind: "0.0.0.0" },
		{},
	]) {
		const result = await api.inject({ method: "PATCH", url: detail, payload: bad });
		expect(result.statusCode, result.body).toBe(400);
	}
	const override = await api.inject({
		method: "POST",
		url: `${detail}/test`,
		payload: { remote_host: "elsewhere" },
	});
	expect(override.statusCode).toBe(400);
	const foreign = await api.inject({
		method: "DELETE",
		url: `/api/hosts/${other.id}/ssh-ports/${id}`,
	});
	expect(foreign.statusCode).toBe(404);
	const wrongType = await api.inject({
		method: "POST",
		url: `/api/hosts/${local.id}/ssh-ports/${id}/test`,
	});
	expect(wrongType.statusCode).toBe(409);
	const duplicate = await api.inject({
		method: "POST",
		url: `/api/hosts/${other.id}/ssh-ports`,
		payload: ports,
	});
	expect(duplicate.json()).toMatchObject({ error: { code: "SSH_PORT_CLAIMED" } });
	expect((await api.inject({ method: "GET", url })).json()).toEqual([
		{ id, ...ports, status: "waiting" },
	]);
	expect(h.remote.connections).toBe(0);
});

it("keeps a still-owned SSH transport eligible after restoring a host converted to Local", async () => {
	const h = await hubWith({ daemon: false, os: "linux" });
	const agent = await connected(h);
	const { api, host, url } = sshPortsApi(h);
	const port = await unusedLoopbackPort();
	const created = await api.inject({
		method: "POST",
		url,
		payload: { local_port: port, remote_host: "service.example", remote_port: 5522, enabled: true },
	});
	expect(created.statusCode).toBe(201);
	const { id } = created.json<{ id: string }>();
	let view = await api.inject({ method: "GET", url });
	for (let attempt = 0; view.json()[0]?.status === "starting" && attempt < 20; attempt++) {
		await delay(25);
		view = await api.inject({ method: "GET", url });
	}
	expect(view.json()[0]?.status).toBe("listening");
	const local = await api.inject({
		method: "PUT",
		url: host,
		payload: { type: "local", ssh_host: null, ssh_auth: null },
	});
	expect(local.statusCode, local.body).toBe(200);
	expect((await api.inject({ method: "GET", url })).statusCode).toBe(409);
	const refused = net.createConnection(port, "127.0.0.1");
	await expect(once(refused, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
	const ssh = await api.inject({
		method: "PUT",
		url: host,
		payload: {
			type: "ssh",
			ssh_host: h.host.sshHost,
			ssh_port: h.host.sshPort,
			ssh_user: h.host.sshUser,
			ssh_auth: h.host.sshAuth,
		},
	});
	expect(ssh.statusCode, ssh.body).toBe(200);
	expect(agentOf(h)).toBe(agent);
	expect((await api.inject({ method: "GET", url })).json()[0]).toMatchObject({
		id,
		enabled: false,
		status: "disabled",
	});
	const probe = await api.inject({ method: "POST", url: `${url}/${id}/test` });
	expect(probe.json()).toMatchObject({ result: "connected" });
});

it("releases an SSH port when a saved rule or host is removed", async () => {
	const h = await hubWith({ daemon: false, os: "linux", windowId: generateId() });
	await connected(h);
	const { api, host, url } = sshPortsApi(h);
	const occupied = net.createServer();
	occupied.listen(0, "127.0.0.1");
	await once(occupied, "listening");
	const port = (occupied.address() as net.AddressInfo).port;
	cleanups.push(() => {
		if (!occupied.listening) return;
		return new Promise<void>((resolve) => occupied.close(() => resolve()));
	});
	const create = () =>
		api.inject({
			method: "POST",
			url,
			payload: {
				local_port: port,
				remote_host: "service.example",
				remote_port: 5522,
				enabled: true,
			},
		});
	const first = await create();
	expect(first.statusCode).toBe(201);
	const { id } = first.json<{ id: string }>();
	const waitFor = (value: string) =>
		vi.waitFor(async () => {
			const listing = await api.inject({ method: "GET", url });
			expect(listing.json()[0]).toMatchObject({ local_port: port, status: value });
		});
	await waitFor("port_in_use");
	expect(occupied.listening).toBe(true);
	await new Promise<void>((resolve) => occupied.close(() => resolve()));
	const setEnabled = (enabled: boolean) =>
		api.inject({
			method: "PATCH",
			url: `${url}/${id}`,
			payload: { enabled },
		});
	expect((await setEnabled(false)).statusCode).toBe(200);
	expect((await setEnabled(true)).statusCode).toBe(200);
	await waitFor("listening");
	expect((await api.inject({ method: "DELETE", url: `${url}/${id}` })).statusCode).toBe(204);
	expect((await create()).statusCode).toBe(201);
	await waitFor("listening");
	const socket = net.createConnection(port, "127.0.0.1");
	try {
		await once(socket, "connect");
		socket.resume();
		const closed = once(socket, "close");
		const removed = await api.inject({ method: "DELETE", url: host });
		expect(removed.statusCode, removed.body).toBe(204);
		await closed;
		const refused = net.createConnection(port, "127.0.0.1");
		await expect(once(refused, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
	} finally {
		socket.destroy();
	}
});

/** The fingerprint of a key different from the first mock host's. */
function otherFingerprint(key = rsaPem()): string {
	const parsed = ssh2.utils.parseKey(key);
	if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("invalid key");
	return `SHA256:${createHash("sha256").update(parsed.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
}

/** The target route a host is reached by, as the hub computes it. */
function routeOf(h: Harness, host: Host): string | null {
	return targetRoute(host, (id) => sshAddress(h.ctx.metaDal.getHost(id)));
}

/** Answer every host key question the window gets with `action`; the questions, as they come. */
function answerKeyQuestions(
	h: Harness,
	action: "trust_once" | "trust_permanent" | "reject",
): HostVerifyMessage[] {
	const asked: HostVerifyMessage[] = [];
	h.window.send = (msg) => {
		h.heard.push(msg);
		if (msg.type === "HOST_VERIFY") {
			asked.push(msg as HostVerifyMessage);
			queueMicrotask(() =>
				h.sm.handleHostVerifyResponse((msg as HostVerifyMessage).promptId, action, h.window.id),
			);
		}
	};
	return asked;
}

/** Terminals of the host's session, running there, which its daemon (if any) holds. */
function terminalsOn(h: Harness, count: number): string[] {
	const session = h.ctx.sessions.get(h.host.id);
	if (session === undefined) throw new Error("no session");
	const ids = Array.from({ length: count }, () => generateId());
	for (const id of ids) {
		h.ctx.metaDal.createChannel({ id, sessionId: session.id, status: "live", shell: "bash" });
		h.ctx.channels.set(id, {
			sessionId: session.id,
			hostId: h.host.id,
			status: "live",
			clients: new Set(),
			shell: "bash",
			cols: 80,
			rows: 24,
			dynamicTitle: null,
			processTitle: null,
			displayTitle: "bash",
		});
	}
	h.remote.held = ids;
	return ids;
}

type HeardSessionState = {
	status: string;
	disconnectedByUser?: boolean;
	socketForwardingRefused?: boolean;
	remoteDaemonUnavailable?: string;
};

function sessionStates(h: Harness): HeardSessionState[] {
	return h.heard
		.filter((m) => m.type === "SESSION_STATE" && m.hostId === h.host.id)
		.map((m) => m as HeardSessionState);
}

function endsOf(h: Harness, channelId: string): ProtocolMessage[] {
	return h.heard.filter(
		(m) => m.type === "CHANNEL_STATE" && m.channelId === channelId && m.status === "dead",
	);
}

function sessionOf(h: Harness): SessionState | undefined {
	return h.ctx.sessions.get(h.host.id);
}

// ─── Connect ─────────────────────────────────────────────────────────────────

describe("Connect (#648)", { timeout: 20_000 }, () => {
	it("connects without a prompt to a host 0.14.3 pinned, once migration 022 ran (#717)", async () => {
		const h = await hubWith({ daemon: false, pinnedBy0143: true });
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint).toBe(HOST_FINGERPRINT);
		await connected(h);
		expect(h.heard.some((m) => m.type === "HOST_VERIFY")).toBe(false);
	});

	it("reports both fingerprints when the host presents another key than its pin", async () => {
		const parsed = ssh2.utils.parseKey(rsaPem());
		if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("invalid key");
		const old = `SHA256:${createHash("sha256").update(parsed.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
		const h = await hubWith({ daemon: false, pin: old });
		// Another key trusted once for this host: a refusal leaves it (#1228).
		const route = routeOf(h, h.host)!;
		trustOnce(h.ctx.trustedOnceFingerprints, h.host.id, route, "SHA256:trusted-before");
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "HOST_VERIFY") {
				expect(msg).toMatchObject({
					fingerprint: HOST_FINGERPRINT,
					oldFingerprint: old,
				});
				queueMicrotask(() =>
					h.sm.handleHostVerifyResponse((msg as HostVerifyMessage).promptId, "reject", h.window.id),
				);
			}
		};
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await expect(outcome.done).resolves.toBe(false);
		expect(h.heard.filter((m) => m.type === "HOST_VERIFY")).toHaveLength(1);
		expect(trustedOnceFor(h.ctx.trustedOnceFingerprints, h.host.id, route)).toBe(
			"SHA256:trusted-before",
		);
	});

	// A "Trust once" answer is kept for the host it was given for, on its route,
	// and for nothing else (#1228).
	it.each([
		["pinned to another key", true],
		["with no pin", false],
	])(
		"asks about its key on a host %s, whatever another host on its route was trusted once with",
		async (_, pinned) => {
			const h = await hubWith({ daemon: false, pinned: false });
			const other = otherFingerprint();
			const twin = h.ctx.metaDal.createHost({
				type: "ssh",
				label: "twin",
				sshHost: "127.0.0.1",
				sshPort: h.remote.port,
				sshAuth: "key",
				sshKeyPath: CLIENT_KEY_PATH,
				sshRemoteDaemon: false,
			});
			if (pinned) h.ctx.metaDal.updateHostFingerprint(twin.id, other, routeOf(h, twin));

			const asked = answerKeyQuestions(h, "trust_once");
			await connected(h);
			expect(asked).toEqual([expect.objectContaining({ hostId: h.host.id, firstConnect: true })]);
			expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint ?? null).toBeNull();

			const twinAsked = answerKeyQuestions(h, "reject");
			const outcome = h.sm.connectHost(twin.id, { clientId: h.window.id });
			if (outcome.kind !== "connecting") throw new Error(`not connecting: ${outcome.kind}`);
			await expect(outcome.done).resolves.toBe(false);
			expect(twinAsked).toHaveLength(1);
			expect(twinAsked[0]).toMatchObject({ hostId: twin.id, fingerprint: HOST_FINGERPRINT });
			if (pinned) {
				expect(twinAsked[0]?.oldFingerprint).toBe(other);
				expect(twinAsked[0]?.firstConnect).toBeUndefined();
			} else {
				expect(twinAsked[0]?.firstConnect).toBe(true);
			}
			expect(h.ctx.metaDal.getHost(twin.id)?.sshFingerprint ?? null).toBe(pinned ? other : null);
			expect(h.ctx.agents.get(twin.id)?.connected ?? false).toBe(false);
		},
	);

	it.each([
		["with no pin", false],
		["pinned to another key", true],
	])("accepts again for a host %s the key trusted once for it", async (_, pinned) => {
		const other = otherFingerprint();
		const h = await hubWith(
			pinned ? { daemon: false, pin: other } : { daemon: false, pinned: false },
		);

		const asked = answerKeyQuestions(h, "trust_once");
		await connected(h);
		expect(asked).toEqual([
			expect.objectContaining(pinned ? { oldFingerprint: other } : { firstConnect: true }),
		]);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint ?? null).toBe(pinned ? other : null);

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
		const askedAgain = answerKeyQuestions(h, "reject");
		await connected(h);
		expect(askedAgain).toEqual([]);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint ?? null).toBe(pinned ? other : null);
	});

	it("accepts in a host's Connect the key trusted once in its connection test", async () => {
		const other = otherFingerprint();
		const h = await hubWith({ daemon: false, pin: other });

		const asked = answerKeyQuestions(h, "trust_once");
		await h.sm.handleTestConnect(h.window.id, {
			type: "TEST_CONNECT",
			hostId: h.host.id,
			hostname: "127.0.0.1",
			port: h.remote.port,
			sshAuth: "key",
			sshKeyPath: CLIENT_KEY_PATH,
			sshUser: "tester",
		});
		expect(asked).toEqual([
			expect.objectContaining({ fingerprint: HOST_FINGERPRINT, oldFingerprint: other }),
		]);
		expect(h.heard).toContainEqual(expect.objectContaining({ type: "TEST_CONNECT_OK" }));

		const askedByConnect = answerKeyQuestions(h, "reject");
		await connected(h);
		expect(askedByConnect).toEqual([]);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint).toBe(other);
	});

	it("prompts and writes an unpadded pin on first connection", async () => {
		const h = await hubWith({ daemon: false, pinned: false });
		// Another key trusted once for this host: a pin write leaves it (#1228).
		const route = routeOf(h, h.host)!;
		trustOnce(h.ctx.trustedOnceFingerprints, h.host.id, route, "SHA256:trusted-before");
		const write = vi.spyOn(h.ctx.metaDal, "updateHostFingerprint");
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "HOST_VERIFY") {
				expect(msg).toMatchObject({ fingerprint: HOST_FINGERPRINT, firstConnect: true });
				queueMicrotask(() =>
					h.sm.handleHostVerifyResponse(
						(msg as HostVerifyMessage).promptId,
						"trust_permanent",
						h.window.id,
					),
				);
			}
		};
		await connected(h);
		expect(h.heard.filter((m) => m.type === "HOST_VERIFY")).toHaveLength(1);
		expect(write).toHaveBeenCalledWith(h.host.id, HOST_FINGERPRINT, expect.any(String));
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint).toBe(HOST_FINGERPRINT);
		expect(trustedOnceFor(h.ctx.trustedOnceFingerprints, h.host.id, route)).toBe(
			"SHA256:trusted-before",
		);
		write.mockRestore();
	});

	it("refuses a pinned revoked key without prompting or changing the pin", async () => {
		const h = await hubWith({ daemon: false });
		const home = makeTempDir("lasterm-revoked-session-");
		cleanups.push(() => {
			vi.unstubAllEnvs();
			removeTempDir(home);
		});
		mkdirSync(join(home, ".ssh"));
		const key = ssh2.utils.parseKey(HOST_KEY);
		if (key instanceof Error || Array.isArray(key)) throw new Error("invalid mock key");
		const file = join(home, ".ssh", "known_hosts");
		writeFileSync(
			file,
			`@revoked [127.0.0.1]:${h.remote.port} ${key.type} ${key.getPublicSSH().toString("base64")}\n`,
		);
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		expect(outcome.kind).toBe("connecting");
		if (outcome.kind !== "connecting") throw new Error("expected connecting");
		await expect(outcome.done).resolves.toBe(false);
		expect(h.heard).toContainEqual(
			expect.objectContaining({
				type: "ERROR",
				code: "SSH_HOST_KEY_REVOKED",
				message: `This host's key is marked @revoked in ${file}:1. Refusing to connect.`,
			}),
		);
		expect(h.heard.some((m) => m.type === "HOST_VERIFY")).toBe(false);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshFingerprint).toBe(HOST_FINGERPRINT);
	});

	it("reaches the host and readies its agent, and starts no terminal", async () => {
		const h = await hubWith({ daemon: false });

		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });

		expect(outcome.kind).toBe("connecting");
		if (outcome.kind !== "connecting") return;
		await expect(outcome.done).resolves.toBe(true);
		expect(agentOf(h)).toBeDefined();
		expect(sessionOf(h)?.status).toBe("active");
		expect([...h.ctx.channels.values()].filter((c) => c.hostId === h.host.id)).toEqual([]);
		expect(h.heard.some((m) => m.type === "SPAWN_OK" || m.type === "CHANNEL_CREATED")).toBe(false);
		// The rail shows it being reached, then reached.
		expect(sessionStates(h).map((s) => s.status)).toEqual(["starting", "active"]);
		expect(h.remote.connections).toBe(1);
	});

	it("asks again when the binary changes under the question, ahead of the saved pin", async () => {
		const cached = join(getBinaryCacheDir(), `lasterm-agent-linux-x64-${HUB_VERSION}`);
		rmSync(cached, { force: true });
		cleanups.push(() => rmSync(cached, { force: true }));
		const actual =
			await vi.importActual<typeof import("./agent-deployer.js")>("./agent-deployer.js");
		const deploy = vi.mocked(deployAgentIfNeeded);
		deploy.mockImplementation(actual.deployAgentIfNeeded);
		cleanups.push(() => {
			deploy.mockResolvedValue({
				deployed: false,
				remoteMatchesHubVersionCache: false,
				remotePath: "lasterm-agent",
				os: null,
				arch: null,
			});
		});
		const h = await hubWith({ daemon: true, pinned: false, os: "linux" });
		h.ctx.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
		const first = "a".repeat(64);
		const second = "b".repeat(64);
		h.remote.installedAgentSha = first;
		const binaryQuestions = () =>
			h.heard.filter((m) => m.type === "AGENT_BINARY_VERIFY") as unknown as Array<{
				promptId: string;
				remoteSha256: string;
				mismatch: boolean;
				pinnedSha256?: string;
				previousSha256?: string;
			}>;
		let transportsClosed = 0;
		const originalEmit = SshAgent.prototype.emit;
		const emit = vi.spyOn(SshAgent.prototype, "emit").mockImplementation(function (
			this: SshAgent,
			event: string | symbol,
			...args: unknown[]
		) {
			if (event === "close") transportsClosed++;
			return originalEmit.call(this, event, ...args);
		});
		cleanups.push(() => emit.mockRestore());
		const closedAtBinaryPrompt: number[] = [];
		const send = h.window.send;
		h.window.send = (message) => {
			if (message.type === "AGENT_BINARY_VERIFY") {
				closedAtBinaryPrompt.push(transportsClosed);
			}
			send(message);
		};

		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await until("the host-key question", () => h.heard.some((m) => m.type === "HOST_VERIFY"));
		const hostQuestion = h.heard.find((m) => m.type === "HOST_VERIFY") as HostVerifyMessage;
		h.sm.handleHostVerifyResponse(hostQuestion.promptId, "trust_once", h.window.id);
		await until("the first binary question", () => binaryQuestions().length === 1);
		expect(binaryQuestions()[0]?.remoteSha256).toBe(first);
		// The host-key dial closed first; each binary question follows its own dial's close.
		expect(closedAtBinaryPrompt).toEqual([2]);

		// The resumed dial finds a different binary, which the saved pin already
		// trusts. Only the digest shown in this question may authorise this dial.
		h.remote.installedAgentSha = second;
		h.ctx.metaDal.updateHostAgentSha256(h.host.id, second);
		h.sm.handleAgentVerifyResponse(binaryQuestions()[0]?.promptId ?? "", "trust_once", h.window.id);
		await until("the changed binary is asked about again", () => binaryQuestions().length === 2);
		expect(closedAtBinaryPrompt).toEqual([2, 3]);
		expect(binaryQuestions()[1]).toMatchObject({
			remoteSha256: second,
			previousSha256: first,
			pinnedSha256: second,
			mismatch: false,
		});
		h.sm.handleAgentVerifyResponse(binaryQuestions()[1]?.promptId ?? "", "trust_once", h.window.id);

		await expect(outcome.done).resolves.toBe(true);
		expect(binaryQuestions().map((q) => q.remoteSha256)).toEqual([first, second]);
		expect(h.remote.connections).toBe(4);
	});

	it("says it is connected already, and opens nothing more", async () => {
		const h = await hubWith({ daemon: false });
		await connected(h);

		expect(h.sm.connectHost(h.host.id).kind).toBe("connected");
		expect(h.remote.connections).toBe(1);
	});

	it("asks its questions of the window that asked, as a terminal's first connection does", async () => {
		// "c-b" sorts after "c-a": the one named, not the first there is, is asked.
		const h = await hubWith({ daemon: false, pinned: false, windowId: "c-b" });
		const other: ProtocolMessage[] = [];
		h.sm.addClient({ id: "c-a", send: (m) => other.push(m), attachedChannels: new Set() });
		const asked = new Promise<HostVerifyMessage>((resolve) => {
			h.window.send = (msg) => {
				h.heard.push(msg);
				if (msg.type === "HOST_VERIFY") resolve(msg as HostVerifyMessage);
			};
		});

		const outcome = h.sm.connectHost(h.host.id, { clientId: "c-b" });
		const question = await asked;
		expect(question.firstConnect).toBe(true);
		h.sm.handleHostVerifyResponse(question.promptId, "trust_once", "c-b");

		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await expect(outcome.done).resolves.toBe(true);
		expect(other.some((m) => m.type === "HOST_VERIFY")).toBe(false);
	});

	it("says why it failed, to the window that asked, and leaves no session behind", async () => {
		const h = await hubWith({ daemon: false, pinned: false });
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "HOST_VERIFY") {
				const { promptId } = msg as HostVerifyMessage;
				queueMicrotask(() => h.sm.handleHostVerifyResponse(promptId, "reject", h.window.id));
			}
		};

		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);

		await expect(outcome.done).resolves.toBe(false);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ERROR", code: "SSH_HOST_KEY_REJECTED" }),
		);
		expect(sessionOf(h)).toBeUndefined();
		expect(sessionStates(h).at(-1)?.status).toBe("closed");
	});

	it("has nothing to do on the local host", async () => {
		const h = await hubWith({ daemon: false });
		const local = h.ctx.metaDal.createHost({ type: "local", label: "local" });

		expect(h.sm.connectHost(local.id).kind).toBe("not-ssh");
		expect(h.sm.reconnectHost(local.id).kind).toBe("not-ssh");
		expect(h.sm.disconnectHost(local.id).kind).toBe("not-ssh");
	});
});

// ─── Reconnect ───────────────────────────────────────────────────────────────

describe("Reconnect (#648)", { timeout: 20_000 }, () => {
	it.each([
		{ first: "connect", action: "connect", transfers: false },
		{ first: "connect", action: "reconnect", transfers: true },
		{ first: "reconnect", action: "reconnect", transfers: false },
		{ first: "terminal open", action: "reconnect", transfers: false },
	])(
		"handles $action while $first reads published daemon inventory (#1260)",
		async ({ first, action, transfers }) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no daemon terminal");
			h.remote.held = [channelId];
			const { api, host } = sshPortsApi(h);
			const initiator = await connectWindow(h);
			const follower = await connectWindow(h);
			const requester = action === "reconnect" ? await connectWindow(h) : follower;
			const sendAction = (gesture: string, clientId: string, force = false) =>
				api.inject({
					method: "POST",
					url: `${host}/${gesture}`,
					payload: { client_id: clientId, force },
				});
			expect((await api.inject({ method: "POST", url: `${host}/disconnect` })).statusCode).toBe(
				200,
			);
			h.remote.holdsList = true;

			const requestId = generateId();
			if (first === "terminal open") {
				initiator.socket.send(encodeMessage({ type: "SPAWN", hostId: h.host.id, requestId }));
			} else {
				expect((await sendAction(first, initiator.clientId)).statusCode).toBe(202);
			}
			await until("the first acquisition starts inventory", () => h.remote.listStream !== null);
			const pending = agentOf(h);
			const stream = h.remote.listStream;
			if (!pending || !stream) throw new Error("the first daemon was not published");
			let closed = false;
			pending.on("close", () => {
				closed = true;
			});
			expect((await sendAction("connect", follower.clientId)).statusCode).toBe(202);

			const interruptOn = vi.fn();
			if (transfers) {
				h.sm.setTransfers({
					activeOn: () => (interruptOn.mock.calls.length === 0 ? 1 : 0),
					interruptOn,
				});
				const refused = await sendAction("reconnect", requester.clientId);
				expect(refused.statusCode).toBe(409);
				expect(refused.json()).toMatchObject({
					error: { code: "TRANSFERS_WOULD_STOP", transfers: 1 },
				});
				expect(pending.connected).toBe(true);
				expect(h.remote.connections).toBe(2);
				expect(interruptOn).not.toHaveBeenCalled();
				expect((await sendAction("connect", follower.clientId)).statusCode).toBe(202);
			}

			if (action === "reconnect") {
				expect((await sendAction(action, requester.clientId, transfers)).statusCode).toBe(202);
				await until(
					"the old link closes and the replacement starts inventory",
					() => closed && h.remote.listStream !== null && h.remote.listStream !== stream,
				);
				if (transfers) expect(interruptOn).toHaveBeenCalledExactlyOnceWith(h.host.id);
			}
			h.remote.holdsList = false;
			h.remote.releaseList();
			await until("the outstanding connection settles", () => !h.ctx.acquisitions.has(h.host.id));

			expect(sessionOf(h)?.status).toBe("active");
			expect(h.remote.connections).toBe(action === "connect" ? 2 : 3);
			expect((await sendAction("connect", follower.clientId)).statusCode).toBe(200);
			expect(h.remote.connections).toBe(action === "connect" ? 2 : 3);
			for (const window of [initiator, follower]) {
				window.socket.send(encodeMessage({ type: "PING" }));
				await until("the window's pending replies arrive", () =>
					window.messages.some((frame) => frame.type === "PONG"),
				);
			}
			expect(follower.messages.filter((frame) => frame.type === "ERROR")).toEqual([]);
			expect(initiator.messages.filter((frame) => frame.type === "ERROR")).toEqual(
				first === "terminal open"
					? [expect.objectContaining({ type: "ERROR", code: "SSH_CONNECT_FAILED", requestId })]
					: [],
			);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo kept\r"));
			await until("the original terminal receives input", () => h.remote.inputs.length === 1);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo kept\r" }]);
			expect(h.remote.destroys).toEqual([]);
		},
	);

	it.each(["Connect", "Reconnect", "terminal open"] as const)(
		"notifies each waiting window after the inventory link opened by %s is lost (#1260)",
		async (first) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			h.remote.holdsList = true;
			const initiator = await connectWindow(h);
			const follower = await connectWindow(h);
			const { api, host } = sshPortsApi(h);
			const request = (clientId: string, action = "connect") =>
				api.inject({
					method: "POST",
					url: `${host}/${action}`,
					payload: { client_id: clientId },
				});
			const waitingReconnect = first === "Connect" ? await connectWindow(h) : undefined;
			const displaced = first === "Reconnect" ? await connectWindow(h) : undefined;
			const displacedFollower = displaced ? await connectWindow(h) : undefined;
			const requestId = generateId();
			if (waitingReconnect) {
				h.remote.holdsAuthentication = true;
				expect((await request(initiator.clientId)).statusCode).toBe(202);
				await until(
					"the original Connect is still authenticating",
					() => h.remote.releaseAuthentication !== null,
				);
				expect((await request(waitingReconnect.clientId, "reconnect")).statusCode).toBe(202);
				expect(h.remote.connections).toBe(1);
				h.remote.holdsAuthentication = false;
				h.remote.releaseAuthentication?.();
			} else if (displaced && displacedFollower) {
				expect((await request(displaced.clientId)).statusCode).toBe(202);
				await until("the displaced link awaits inventory", () => h.remote.listStream !== null);
				expect((await request(displacedFollower.clientId)).statusCode).toBe(202);
				const oldStream = h.remote.listStream;
				expect((await request(initiator.clientId, "reconnect")).statusCode).toBe(202);
				await until(
					"the replacement link awaits inventory",
					() => h.remote.listStream !== null && h.remote.listStream !== oldStream,
				);
			} else {
				initiator.socket.send(encodeMessage({ type: "SPAWN", hostId: h.host.id, requestId }));
			}
			await until(
				"the daemon is published and reading its inventory",
				() => h.remote.listStream !== null && agentOf(h)?.connected === true,
			);
			expect((await request(initiator.clientId)).statusCode).toBe(202);
			expect((await request(follower.clientId)).statusCode).toBe(202);
			expect((await request(follower.clientId)).statusCode).toBe(202);
			const uploadWindow = await connectWindow(h);
			const upload = h.sm.connectForTransfer(h.host.id, uploadWindow.clientId);
			h.remote.dropLinks();
			await until("the failed acquisition settles", () => !h.ctx.acquisitions.has(h.host.id));
			await expect(upload).resolves.toEqual({ connected: false, reason: "host_unreachable" });
			for (const window of [
				initiator,
				follower,
				uploadWindow,
				waitingReconnect,
				displaced,
				displacedFollower,
			]) {
				if (!window) continue;
				window.socket.send(encodeMessage({ type: "PING" }));
				await until("the window's pending replies arrive", () =>
					window.messages.some((frame) => frame.type === "PONG"),
				);
			}
			const error = {
				type: "ERROR",
				code: "SSH_CONNECT_FAILED",
				message: "The agent connection closed while reading its terminals.",
				hostId: h.host.id,
			};
			expect(follower.messages.filter((frame) => frame.type === "ERROR")).toEqual([error]);
			const initiatorErrors = initiator.messages.filter((frame) => frame.type === "ERROR");
			expect(initiatorErrors).toHaveLength(first === "terminal open" ? 2 : 1);
			expect(initiatorErrors).toContainEqual(error);
			if (first === "terminal open")
				expect(initiatorErrors).toContainEqual({ ...error, requestId });
			if (waitingReconnect)
				expect(waitingReconnect.messages.filter((frame) => frame.type === "ERROR")).toEqual([
					error,
				]);
			if (displaced)
				expect(displaced.messages.filter((frame) => frame.type === "ERROR")).toEqual([]);
			if (displacedFollower)
				expect(displacedFollower.messages.filter((frame) => frame.type === "ERROR")).toEqual([]);
			expect(uploadWindow.messages.filter((frame) => frame.type === "ERROR")).toEqual([]);
			expect(h.remote.spawns).toBe(0);
		},
	);

	it("cancels the first terminal open when Reconnect takes over its daemon inventory (#1260)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.holdsList = true;
		const opening = await connectWindow(h);
		const reconnecting = await connectWindow(h);
		const { api, host } = sshPortsApi(h);
		const requestId = generateId();
		opening.socket.send(encodeMessage({ type: "SPAWN", hostId: h.host.id, requestId }));
		await until(
			"the first terminal open publishes the daemon and awaits inventory",
			() => h.remote.listStream !== null && agentOf(h)?.connected === true,
		);
		const previous = h.remote.listStream;
		const response = await api.inject({
			method: "POST",
			url: `${host}/reconnect`,
			payload: { client_id: reconnecting.clientId },
		});
		expect(response.statusCode).toBe(202);
		await until(
			"Reconnect reads inventory on a fresh SSH link",
			() => h.remote.listStream !== null && h.remote.listStream !== previous,
		);
		h.remote.holdsList = false;
		h.remote.releaseList();
		await until("the replacement settles", () => !h.ctx.acquisitions.has(h.host.id));
		opening.socket.send(encodeMessage({ type: "PING" }));
		await until("the terminal open receives its result", () =>
			opening.messages.some((frame) => frame.type === "PONG"),
		);
		expect(opening.messages.filter((frame) => frame.type === "ERROR")).toEqual([
			expect.objectContaining({ type: "ERROR", code: "SSH_CONNECT_FAILED", requestId }),
		]);
		expect(sessionOf(h)?.status).toBe("active");
		expect(h.remote.connections).toBe(2);
		expect(h.remote.spawns).toBe(0);
	});

	it("ignores an omitted terminal in inventory completed on a replaced manual link (#1260)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!channelId) throw new Error("no daemon terminal");
		h.sm.recorder.startAutomatic({
			channelId,
			hostId: h.host.id,
			hostLabel: h.host.label,
			cols: 80,
			rows: 24,
		});
		const recordingId = h.sm.recordingIdOf(channelId);
		if (!recordingId) throw new Error("no recording");
		const { api, host } = sshPortsApi(h);
		expect((await api.inject({ method: "POST", url: `${host}/disconnect` })).statusCode).toBe(200);
		h.remote.held = [];
		h.remote.holdsList = true;

		// Let SSH deliver the empty list but hold its application until after takeover.
		const waitForList = SshAgent.prototype.waitForChannelState;
		let applyOldList!: () => void;
		const delayApplication = new Promise<void>((resolve) => {
			applyOldList = resolve;
		});
		let oldListRead = false;
		const delayed = vi
			.spyOn(SshAgent.prototype, "waitForChannelState")
			.mockImplementationOnce(async function (this: SshAgent, timeoutMs) {
				const inventory = await waitForList.call(this, timeoutMs);
				oldListRead = true;
				await delayApplication;
				return inventory;
			});
		try {
			expect((await api.inject({ method: "POST", url: `${host}/connect` })).statusCode).toBe(202);
			await until("the old daemon link awaits inventory", () => h.remote.listStream !== null);
			const oldStream = h.remote.listStream;
			h.remote.releaseList();
			await until("the old empty list reached the hub", () => oldListRead);
			h.remote.held = [channelId];
			expect((await api.inject({ method: "POST", url: `${host}/reconnect` })).statusCode).toBe(202);
			await until(
				"the replacement awaits its own inventory",
				() => h.remote.listStream !== null && h.remote.listStream !== oldStream,
			);
			applyOldList();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(h.sm.recordingIdOf(channelId)).toBe(recordingId);
			expect(h.remote.destroys).toEqual([]);
			h.remote.holdsList = false;
			h.remote.releaseList();
			await until("the replacement settles", () => !h.ctx.acquisitions.has(h.host.id));
			expect(h.remote.spawns).toBe(1);
		} finally {
			applyOldList();
			delayed.mockRestore();
		}
	});

	it("with a daemon: a new connection, and the terminals it holds are taken up, alive", async () => {
		const h = await hubWith({ daemon: true });
		const first = await connected(h);
		const [a, b] = terminalsOn(h, 2);
		const sessionId = sessionOf(h)?.id;

		const outcome = h.sm.reconnectHost(h.host.id, { clientId: h.window.id });

		expect(outcome).toMatchObject({ kind: "connecting", ended: 0 });
		if (outcome.kind !== "connecting") return;
		await expect(outcome.done).resolves.toBe(true);
		const second = agentOf(h);
		expect(second).toBeDefined();
		expect(second).not.toBe(first);
		expect(first.connected).toBe(false);
		expect(first.closedByHub).toBe(true);
		expect(h.remote.socketOpens).toBe(2);
		for (const id of [a, b] as string[]) {
			expect(h.ctx.channels.get(id)?.status).toBe("live");
			expect(endsOf(h, id)).toEqual([]);
		}
		expect(sessionOf(h)).toMatchObject({ id: sessionId, status: "active" });
	});

	it("without one: says how many terminals would end, and does nothing until told", async () => {
		const h = await hubWith({ daemon: false });
		const first = await connected(h);
		const ids = terminalsOn(h, 2);

		expect(h.sm.reconnectHost(h.host.id)).toEqual({ kind: "terminals-would-end", terminals: 2 });
		expect(agentOf(h)).toBe(first);
		for (const id of ids) expect(h.ctx.channels.get(id)?.status).toBe("live");
		expect(h.remote.connections).toBe(1);
	});

	it("without one, told: the terminals end with the old connection, and a new one opens", async () => {
		const h = await hubWith({ daemon: false });
		const first = await connected(h);
		const ids = terminalsOn(h, 2);

		const outcome = h.sm.reconnectHost(h.host.id, { clientId: h.window.id, force: true });

		expect(outcome).toMatchObject({ kind: "connecting", ended: 2 });
		if (outcome.kind !== "connecting") return;
		await expect(outcome.done).resolves.toBe(true);
		expect(agentOf(h)).not.toBe(first);
		expect(first.closedByHub).toBe(true);
		expect(h.remote.connections).toBe(2);
		for (const id of ids) {
			expect(h.ctx.channels.has(id)).toBe(false);
			expect(endsOf(h, id)).toEqual([expect.objectContaining({ endReason: "stopped" })]);
		}
		expect(sessionOf(h)?.status).toBe("active");
	});
});

// ─── A Windows host that keeps its daemon (#755) ────────────────────────────

describe("a Windows host that keeps its daemon (#755)", { timeout: 30_000 }, () => {
	/** The deploy says what a real one detects there: Windows. */
	function deployFindsWindows(): void {
		const deploy = vi.mocked(deployAgentIfNeeded);
		const remotePath = "C:UserspiAppDataLocallastermlasterm-agent.exe";
		deploy.mockResolvedValue({
			deployed: false,
			remoteMatchesHubVersionCache: false,
			remotePath,
			os: "windows",
			arch: "x64",
		});
		cleanups.push(() => {
			deploy.mockResolvedValue({
				deployed: false,
				remoteMatchesHubVersionCache: false,
				remotePath: "lasterm-agent",
				os: null,
				arch: null,
			});
		});
	}

	it("reaches it through the relay, started with --detach", async () => {
		deployFindsWindows();
		const h = await hubWith({ daemon: true, os: "windows" });
		h.remote.daemonSocket = "silent";

		const agent = await connected(h);

		expect(agent.usedRemoteDaemon).toBe(true);
		expect(agent.reachedThrough).toBe("relay");
		expect(h.remote.windowsArgs).toEqual([
			"--attach --wait 0",
			expect.stringMatching(/^--daemon --detach .* --idle-timeout 1800 /),
			expect.stringMatching(/^--attach --wait [1-9]\d*$/),
		]);
		expect(h.remote.execs.filter((c) => !c.startsWith(ENCODED_POWERSHELL))).toEqual([]);
		expect(sessionStates(h).at(-1)?.remoteDaemonUnavailable).toBeUndefined();
	});

	it("asks about the changed relay binary when a saved terminal is explicitly resumed", async () => {
		deployFindsWindows();
		const h = await hubWith({
			daemon: true,
			os: "windows",
			strictWindows: true,
			windowId: generateId(),
		});
		const pinned = "a".repeat(64);
		const changed = "b".repeat(64);
		h.remote.installedAgentSha = pinned;
		h.metaDal.updateHostAgentSha256(h.host.id, pinned);
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (sessionId === undefined || channelId === null) throw new Error("no terminal to resume");
		h.remote.held = [channelId];
		h.remote.answerHeldAttach = true;
		const { api, host } = sshPortsApi(h);
		const disconnected = await api.inject({ method: "POST", url: `${host}/disconnect` });
		expect(disconnected.statusCode, disconnected.body).toBe(200);
		await until("the original SSH connection closed", () => h.remote.disconnections === 1);

		h.remote.installedAgentSha = changed;
		const resumed = await api.inject({
			method: "POST",
			url: `${host}/connect`,
			payload: { client_id: h.window.id, resume_terminal: true },
		});
		expect(resumed.statusCode, resumed.body).toBe(202);
		const questions = () => h.heard.filter((m) => m.type === "AGENT_BINARY_VERIFY");
		await until("the relay binary is asked about", () => questions().length === 1, 4_000);
		const first = questions()[0];
		if (first === undefined) throw new Error("no binary question");
		expect(first).toMatchObject({ remoteSha256: changed, pinnedSha256: pinned, mismatch: true });
		await until("the unapproved probe closed", () => h.remote.disconnections === 2);
		expect(h.remote.windowsArgs).toEqual(["--attach --wait 0"]);

		// Even a saved pin cannot stand in for the fingerprint just shown.
		h.remote.installedAgentSha = pinned;
		h.sm.handleAgentVerifyResponse(first.promptId, "trust_once", h.window.id);
		await until(
			"the binary changed during approval is asked about",
			() => questions().length === 2,
		);
		const second = questions()[1];
		if (second === undefined) throw new Error("no question about the changed binary");
		expect(second).toMatchObject({
			remoteSha256: pinned,
			previousSha256: changed,
			mismatch: false,
		});
		expect(h.remote.windowsArgs).toEqual(["--attach --wait 0"]);
		h.sm.handleAgentVerifyResponse(second.promptId, "trust_once", h.window.id);

		await until(
			"the daemon lists the original terminal",
			() => agentOf(h)?.daemonInventory?.listed.has(channelId) === true,
		);
		await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ATTACH_OK", channelId, cached: false }),
		);
		expect(sessionOf(h)?.id).toBe(sessionId);
		expect(h.remote.windowsArgs).toEqual(["--attach --wait 0", "--attach --wait 0"]);
		expect(h.remote.spawns).toBe(1);
	});

	// AC-W2. Mutation: a field left out of the announcement condition, or a
	// field that outlives the connection that set it.
	it("runs on stdio where breakaway is refused, says why while that connection lasts, and forgets it", async () => {
		deployFindsWindows();
		const h = await hubWith({ daemon: true, os: "windows" });
		h.remote.daemonSocket = "silent";
		h.remote.detach = "breakaway-refused";

		const agent = await connected(h);

		expect(agent.reachedThrough).toBe("stdio");
		expect(h.remote.windowsArgs.at(-1)).toBe("--stdio");
		await until(
			"the host says why it keeps no daemon",
			() => sessionStates(h).at(-1)?.remoteDaemonUnavailable === BREAKAWAY_REFUSED,
		);
		expect(sessionStates(h).at(-1)).toMatchObject({ status: "active" });
		expect(h.sm.getStateSnapshot().sessions).toEqual([
			expect.objectContaining({ hostId: h.host.id, remoteDaemonUnavailable: BREAKAWAY_REFUSED }),
		]);

		// Disconnected: the field goes.
		expect(h.sm.disconnectHost(h.host.id)).toMatchObject({ kind: "disconnected" });
		expect(sessionStates(h).at(-1)?.remoteDaemonUnavailable).toBeUndefined();
		expect(
			h.sm.getStateSnapshot().sessions.filter((s) => s.remoteDaemonUnavailable !== undefined),
		).toEqual([]);

		// A later connection that reaches a daemon says nothing of it either.
		h.remote.detach = "started";
		const again = await connected(h);
		expect(again.reachedThrough).toBe("relay");
		expect(sessionStates(h).at(-1)).toMatchObject({ status: "active" });
		expect(sessionStates(h).at(-1)?.remoteDaemonUnavailable).toBeUndefined();
		expect(h.sm.getStateSnapshot().sessions).toEqual([
			expect.not.objectContaining({ remoteDaemonUnavailable: expect.anything() }),
		]);
	});
	// The system the deploy detects picks the route, not the host as this
	// connection read it before (#755: `remoteOs` is the deploy's `os`, else
	// the host's). Mutation: the stored, still unknown, system used instead.
	it("takes the relay on a host whose system only the deploy detected", async () => {
		deployFindsWindows();
		const h = await hubWith({ daemon: true, os: null });
		h.remote.daemonSocket = "silent";

		const agent = await connected(h);

		expect(agent.reachedThrough).toBe("relay");
		expect(agent.remoteOs).toBe("windows");
		expect(h.remote.windowsArgs[0]).toBe("--attach --wait 0");
		expect(h.remote.execs.filter((c) => !c.startsWith(ENCODED_POWERSHELL))).toEqual([]);
	});

	// AC-W2 / cleared-by-daemon: the field goes with the daemon reach itself,
	// on the reconnect after a lost link, with no Disconnect in between.
	// Mutation: the reason kept per host and cleared only by a Disconnect.
	it("forgets why once the reconnect after a lost link reaches a daemon", async () => {
		deployFindsWindows();
		const h = await hubWith({ daemon: true, os: "windows" });
		h.remote.daemonSocket = "silent";
		h.remote.detach = "breakaway-refused";
		await connected(h);
		await until(
			"the host says why it keeps no daemon",
			() => sessionStates(h).at(-1)?.remoteDaemonUnavailable === BREAKAWAY_REFUSED,
		);

		h.remote.detach = "started";
		const launchesBefore = h.remote.daemonLaunches;
		h.remote.dropLinks();
		await until(
			"the reconnect reaches a daemon",
			() => agentOf(h)?.reachedThrough === "relay",
			15_000,
		);

		expect(h.remote.daemonLaunches).toBe(launchesBefore + 1);
		await until("the host says active again", () => sessionStates(h).at(-1)?.status === "active");
		expect(sessionStates(h).at(-1)?.remoteDaemonUnavailable).toBeUndefined();
		expect(
			h.sm.getStateSnapshot().sessions.filter((s) => s.remoteDaemonUnavailable !== undefined),
		).toEqual([]);
	});
});

// ─── A server that refuses socket forwarding ─────────────────────────────────

describe("a host whose SSH server refuses socket forwarding (#765)", { timeout: 30_000 }, () => {
	it("reaches the daemon through the relay, keeps it, and relays first until a person asks (#755)", async () => {
		const h = await hubWith({ daemon: true, refusesForwarding: true, os: "linux" });
		const relayHash = "c".repeat(64);
		h.remote.installedAgentSha = relayHash;
		h.ctx.metaDal.updateHostAgentSha256(h.host.id, relayHash);

		const first = await connected(h);

		expect(first.usedRemoteDaemon).toBe(true);
		expect(first.reachedThrough).toBe("relay");
		expect(first.socketForwardingRefused).toBe(true);
		// The daemon it started is kept, and reached through the relay.
		expect(h.remote.daemonLaunches).toBe(1);
		expect(h.remote.daemonStops).toBe(0);
		expect(h.remote.relays).toBe(1);
		expect(h.remote.execs.filter((c) => c.includes("--stdio"))).toEqual([]);
		expect(sessionStates(h).at(-1)).toMatchObject({
			status: "active",
			socketForwardingRefused: true,
		});
		expect(h.sm.getStateSnapshot().sessions).toEqual([
			expect.objectContaining({ hostId: h.host.id, socketForwardingRefused: true }),
		]);
		// Its terminals outlive the connection: a Disconnect ends none.
		terminalsOn(h, 2);
		expect(h.sm.disconnectHost(h.host.id)).toMatchObject({ kind: "disconnected", ended: 0 });

		// A terminal opened there connects through the relay at once.
		const probesBefore = h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length;
		const terminal = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (terminal === null) throw new Error("no terminal reached through the relay");
		h.remote.held = [terminal];
		expect(h.remote.connections).toBe(2);
		expect(agentOf(h)?.reachedThrough).toBe("relay");
		expect(h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length).toBe(probesBefore);
		expect(h.remote.daemonLaunches).toBe(1);
		expect(h.remote.relays).toBe(2);

		// Changing the saved preference asks the server about forwarding once again.
		const relaysBefore = h.remote.relays;
		const probesBeforeDrop = h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length;
		h.remote.dropLinks();
		await until("the lost link schedules a reconnect", () => h.ctx.reconnectTimers.has(h.host.id));
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		await until(
			"the reconnect reaches the daemon again",
			() => h.remote.relays > relaysBefore,
			15_000,
		);
		await until(
			"the reconnected agent is the host's",
			() => agentOf(h)?.connected === true,
			15_000,
		);
		expect(agentOf(h)?.reachedThrough).toBe("relay");
		expect(h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length).toBe(
			probesBeforeDrop + 1,
		);

		// Subsequent recovery under that same preference can go directly to the relay.
		const lastAgent = agentOf(h);
		h.remote.dropLinks();
		await until(
			"the automatic retry reaches the daemon again",
			() => agentOf(h)?.connected === true && agentOf(h) !== lastAgent,
		);
		expect(agentOf(h)?.reachedThrough).toBe("relay");
		expect(h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length).toBe(
			probesBeforeDrop + 1,
		);

		// A person's Reconnect asks the server again: the channel first, then
		// the relay to the same daemon.
		const probesBeforeManual = h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length;
		const outcome = h.sm.reconnectHost(h.host.id, { clientId: h.window.id, force: true });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await expect(outcome.done).resolves.toBe(true);
		expect(h.remote.execs.filter((c) => c.includes("/proc/net/unix")).length).toBe(
			probesBeforeManual + 1,
		);
		expect(agentOf(h)?.socketForwardingRefused).toBe(true);
		expect(h.remote.daemonLaunches).toBe(1);
		expect(h.remote.daemonStops).toBe(0);
	});
});

// ─── Disconnect ──────────────────────────────────────────────────────────────

describe("Disconnect (#648)", { timeout: 20_000 }, () => {
	it("with a daemon: its terminals keep running, and its session waits, marked", async () => {
		const h = await hubWith({ daemon: true });
		const agent = await connected(h);
		const [id] = terminalsOn(h, 1) as [string];

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });

		expect(agentOf(h)).toBeUndefined();
		expect(agent.closedByHub).toBe(true);
		expect(sessionOf(h)?.status).toBe("disconnected");
		expect(h.ctx.channels.get(id)?.status).toBe("live");
		expect(endsOf(h, id)).toEqual([]);
		expect(sessionStates(h).at(-1)).toMatchObject({
			status: "disconnected",
			disconnectedByUser: true,
		});
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toEqual([h.host.id]);
	});

	it("without one: says how many would end, then ends them once told", async () => {
		const h = await hubWith({ daemon: false });
		await connected(h);
		const ids = terminalsOn(h, 3);

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "terminals-would-end", terminals: 3 });
		expect(agentOf(h)).toBeDefined();

		expect(h.sm.disconnectHost(h.host.id, { force: true })).toEqual({
			kind: "disconnected",
			ended: 3,
		});
		expect(agentOf(h)).toBeUndefined();
		expect(sessionOf(h)).toBeUndefined();
		for (const id of ids) {
			expect(endsOf(h, id)).toEqual([expect.objectContaining({ endReason: "stopped" })]);
		}
		expect(sessionStates(h).at(-1)).toMatchObject({ status: "closed", disconnectedByUser: true });
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toEqual([h.host.id]);
	});

	it("is not undone by the hub: no reconnect for a lost link, an attach, or a start nobody asked for", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const [id] = terminalsOn(h, 1) as [string];
		h.sm.disconnectHost(h.host.id);
		const sessionId = sessionOf(h)?.id ?? "";

		// What a lost link does, once its close is heard.
		h.sshMgr.scheduleReconnect(h.host.id, sessionId, 0, Date.now());
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);

		// A window opening over its terminal: answered from what the hub remembers.
		await expect(h.sm.handleAttach(h.window.id, id)).resolves.toBe(true);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ATTACH_OK", channelId: id, cached: true }),
		);

		// A pane following "When a terminal ends": it waits for the host.
		await expect(
			h.sm.handleSpawn(h.window.id, {
				type: "SPAWN",
				hostId: h.host.id,
				automatic: true,
			}),
		).resolves.toBeNull();
		expect(h.heard).toContainEqual(
			expect.objectContaining({
				type: "ERROR",
				code: "HOST_UNREACHABLE",
				hostId: h.host.id,
				hostStatus: "disconnected",
			}),
		);

		// A second longer than the first backoff: nothing dialled meanwhile.
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(h.remote.connections).toBe(1);
		expect(agentOf(h)).toBeUndefined();
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toEqual([h.host.id]);
	});

	it("is undone by Connect, which takes up what the daemon kept", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const [id] = terminalsOn(h, 1) as [string];
		h.sm.disconnectHost(h.host.id);

		await connected(h);

		expect(h.remote.socketOpens).toBe(2);
		expect(h.ctx.channels.get(id)?.status).toBe("live");
		expect(sessionStates(h).at(-1)).toEqual(expect.objectContaining({ status: "active" }));
		expect(sessionStates(h).at(-1)?.disconnectedByUser).toBeUndefined();
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toBeUndefined();
	});

	it("is undone by a terminal opened there, which brings it back; a restart nobody asked for waits", async () => {
		const h = await hubWith({ daemon: false });
		await connected(h);
		const [ended] = terminalsOn(h, 1) as [string];
		h.sm.disconnectHost(h.host.id, { force: true });

		// Its terminal, ended with the connection, brought back by the setting: refused.
		await expect(
			h.sm.handleSpawn(h.window.id, {
				type: "SPAWN",
				hostId: h.host.id,
				reuseChannelId: ended,
				automatic: true,
			}),
		).resolves.toBeNull();
		expect(h.heard).toContainEqual(
			expect.objectContaining({
				type: "ERROR",
				code: "HOST_UNREACHABLE",
				channelId: ended,
				hostStatus: "closed",
			}),
		);
		expect(h.remote.connections).toBe(1);

		// Someone opens a terminal there.
		const opened = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });

		expect(opened).not.toBeNull();
		expect(h.remote.connections).toBe(2);
		expect(agentOf(h)).toBeDefined();
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toBeUndefined();
	});

	it("has nothing to close on a host never connected, and marks nothing", async () => {
		const h = await hubWith({ daemon: false });

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toBeUndefined();
	});
});

// ─── A host that comes back on its own ───────────────────────────────────────

describe("a host its user did not disconnect", { timeout: 20_000 }, () => {
	const savedScreen = { serialized: "saved screen", cols: 80, rows: 24, cursorX: 0, cursorY: 0 };
	const savedTail = "saved tail";
	const recordedOutput = "recorded before the outage";
	const hubRelayBytes = "the current hub's verified Linux relay";
	const cleanStagedRelay =
		"rm -f -- /tmp/lasterm-relay.AbC123/lasterm-agent && rmdir -- /tmp/lasterm-relay.AbC123";

	async function relayUpgradeHost(devAfterUpgrade = false): Promise<{
		h: Harness;
		channelId: string;
		recordingId: string;
	}> {
		const h = await hubWith({ daemon: true, os: "linux", windowId: generateId() });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no original terminal");
		h.remote.held = [channelId];
		const recordingId = await saveTerminalOutput(h, channelId);
		const saved = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
		if (saved?.recovering !== 0) throw new Error("no ordinary saved endpoint");
		h.remote.onlyDaemonSocket = `${saved.dir}/agent.sock`;
		h.remote.daemonSocket = "refusing";
		h.remote.agentVersion = "0.27.1";
		h.remote.installedAgentSha = "2".repeat(64);
		h.remote.echoHeldInput = true;
		h.remote.relayStage = {};
		h.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
		h.metaDal.updateHostAgentSha256(h.host.id, h.remote.installedAgentSha);
		if (devAfterUpgrade) {
			vi.stubEnv("LASTERM_CHANNEL", "dev");
			cleanups.push(() => {
				vi.unstubAllEnvs();
			});
		}
		mkdirSync(getBinaryCacheDir(), { recursive: true });
		const path = join(getBinaryCacheDir(), `lasterm-agent-linux-x64-${HUB_VERSION}`);
		writeFileSync(path, hubRelayBytes);
		cleanups.push(() => rmSync(path, { force: true }));
		return { h, channelId, recordingId };
	}

	it.each(["connect", "banner", "reconnect"] as const)(
		"reattaches a held terminal through the hub relay after upgrade from %s",
		async (action) => {
			const { h, channelId, recordingId } = await relayUpgradeHost();
			const relay = h.remote.relayStage;
			if (relay === undefined) throw new Error("no relay upload fixture");
			if (action === "banner") relay.cleanup = "pending";
			if (action === "reconnect") relay.cleanup = "refused";
			h.sm.disconnectHost(h.host.id, { force: true });
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostConnectionRoutes(api, h.metaDal, h.sm);
			const url = `/api/hosts/${h.host.id}/${action === "banner" ? "connect" : action}`;
			const ack = await api.inject({
				method: "POST",
				url,
				payload: { client_id: h.window.id, ...(action === "banner" && { resume_terminal: true }) },
			});
			expect(ack.statusCode, ack.body).toBe(202);
			await until("the reconnect settled", () => !h.ctx.acquisitions.has(h.host.id));
			expect(agentOf(h)?.reachedThrough, JSON.stringify(errorsHeard(h))).toBe("relay");
			expect(h.remote.relayStage?.bytes?.toString()).toBe(hubRelayBytes);
			expect(h.remote.execs.filter((command) => command.includes("--attach"))).toEqual([
				`/tmp/lasterm-relay.AbC123/lasterm-agent --attach --socket ${h.remote.onlyDaemonSocket} --wait 0`,
			]);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo same shell\r"));
			await until(
				"the same shell responds",
				() => h.sm.recorder.exportPart(recordingId)?.body.includes("echo same shell") === true,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo same shell\r" }]);
			expect(h.remote.spawns).toBe(1);
			expect(h.remote.destroys).toEqual([]);
			expect(h.remote.stops).toEqual([]);
			expect(h.remote.daemonLaunches).toBe(0);
			await until("cleanup is requested for the exact staged file and its directory", () =>
				h.remote.execs.includes(cleanStagedRelay),
			);
		},
	);

	it.each([
		"success",
		"after hub restart",
		"banner only",
		"changed port route",
		"incomplete inventory",
		"corrupt upload",
		"revoked key",
		"unrelated refusal",
		"disconnect",
	] as const)("shares the verified relay retry among explicit reconnects (%s)", async (variant) => {
		const { h, channelId, recordingId } = await relayUpgradeHost(variant === "after hub restart");
		const relay = h.remote.relayStage;
		if (relay === undefined) throw new Error("no relay upload fixture");
		h.sm.disconnectHost(h.host.id, { force: true });
		if (variant === "after hub restart") {
			await h.sm.startup();
			expect(sessionOf(h)?.sshTerminalsKept).toBeUndefined();
			expect(h.metaDal.getChannel(channelId)?.status).toBe("orphan");
		}
		const beforeRetry = h.heard.length;
		relay.holdInstalledHash = true;
		relay.corrupt = variant === "corrupt upload";
		h.remote.holdsList = variant === "incomplete inventory";
		h.remote.installedHashUnreadable = variant === "unrelated refusal";
		const port = await unusedLoopbackPort();
		const { api, host: url, url: ports } = sshPortsApi(h);
		h.metaDal.sshPorts.create(
			h.host.id,
			{
				local_port: port,
				remote_host: "service.example",
				remote_port: 5522,
				enabled: true,
			},
			"previous forwarding route",
		);
		const first = await connectWindow(h);
		const second = await connectWindow(h);
		const spawnId = generateId();
		const opening = spawnFromWindow(h, spawnId);
		await until(
			"the implicit opening is checking the installed relay",
			() => relay.releaseInstalledHash !== undefined,
		);
		const banner = await api.inject({
			method: "POST",
			url: `${url}/connect`,
			payload: { client_id: first.clientId, resume_terminal: true },
		});
		const menu = await api.inject({
			method: "POST",
			url: `${url}/${variant === "banner only" ? "connect" : "reconnect"}`,
			payload: {
				client_id: second.clientId,
				...(variant === "banner only" && { resume_terminal: true }),
			},
		});
		expect(banner.statusCode, banner.body).toBe(202);
		expect(menu.statusCode, menu.body).toBe(202);
		expect(h.ctx.acquisitions.get(h.host.id)?.leases.size).toBe(3);
		if (variant === "changed port route") {
			h.metaDal.updateHost(h.host.id, { sshUser: "changed-account" });
		}
		if (variant === "revoked key") {
			const home = makeTempDir("lasterm-revoked-relay-");
			cleanups.push(() => {
				vi.unstubAllEnvs();
				removeTempDir(home);
			});
			mkdirSync(join(home, ".ssh"));
			const key = ssh2.utils.parseKey(HOST_KEY);
			if (key instanceof Error || Array.isArray(key)) throw new Error("invalid mock key");
			writeFileSync(
				join(home, ".ssh", "known_hosts"),
				`@revoked [127.0.0.1]:${h.remote.port} ${key.type} ${key.getPublicSSH().toString("base64")}\n`,
			);
			vi.stubEnv("HOME", home);
			vi.stubEnv("USERPROFILE", home);
		}
		if (variant === "disconnect") h.sm.disconnectHost(h.host.id, { force: true });
		else relay.releaseInstalledHash?.();
		await expect(opening).resolves.toBeNull();
		await until("all reconnect work settled", () => !h.ctx.acquisitions.has(h.host.id));
		const reserved = h.remote.execs.filter((command) =>
			command.includes("mktemp -d -- /tmp/lasterm-relay."),
		);
		const attached = h.remote.execs.filter((command) => command.includes("--attach"));
		const succeeded =
			variant === "success" ||
			variant === "after hub restart" ||
			variant === "banner only" ||
			variant === "incomplete inventory";
		const attempted = succeeded || variant === "corrupt upload";
		expect(reserved).toHaveLength(attempted ? 1 : 0);
		expect(attached).toHaveLength(succeeded ? 1 : 0);
		expect(h.remote.daemonLaunches).toBe(0);
		if (succeeded) {
			expect(agentOf(h)?.reachedThrough).toBe("relay");
			if (variant === "incomplete inventory") {
				expect(h.remote.listStream).not.toBeNull();
				expect(h.heard.slice(beforeRetry)).not.toContainEqual(
					expect.objectContaining({ type: "ATTACH_OK", channelId, cached: false }),
				);
				expectSavedOutput(h, channelId, recordingId);
				const beforeUnanswered = h.heard.length;
				await expect(
					h.sm.handleAttach(h.window.id, channelId, performance.now() + 1_000),
				).resolves.toBe(true);
				expect(h.remote.attaches).toEqual([channelId]);
				const unanswered = h.heard
					.slice(beforeUnanswered)
					.filter((message) => message.type === "ATTACH_OK" && message.channelId === channelId);
				expect(unanswered).toEqual([
					expect.objectContaining({
						cached: true,
						snapshot: savedScreen,
						tail: [Uint8Array.from(Buffer.from(savedTail))],
					}),
				]);
				const beforeAttach = h.heard.length;
				let releaseReply: (() => void) | undefined;
				h.remote.answerHeldAttach = true;
				h.remote.holdAttachReply = (answer) => {
					releaseReply = answer;
				};
				const attach = h.sm.handleAttach(h.window.id, channelId);
				await until("the daemon receives the individual Attach", () => releaseReply !== undefined);
				expect(h.remote.attaches).toEqual([channelId, channelId]);
				expect(h.heard.slice(beforeAttach)).not.toContainEqual(
					expect.objectContaining({ type: "ATTACH_OK", channelId }),
				);
				expectSavedOutput(h, channelId, recordingId);
				releaseReply?.();
				await expect(attach).resolves.toBe(true);
				expect(h.heard.slice(beforeAttach)).toContainEqual(
					expect.objectContaining({ type: "ATTACH_OK", channelId, cached: false }),
				);
				h.sm.handleInput(h.window.id, channelId, Buffer.from("echo individual attach\r"));
				await until("the confirmed terminal receives input", () =>
					h.remote.inputs.some(
						(input) => input.channelId === channelId && input.text === "echo individual attach\r",
					),
				);
			} else {
				h.sm.handleInput(h.window.id, channelId, Buffer.from("echo shared relay\r"));
				await until(
					"the original shell responds to input",
					() => h.sm.recorder.exportPart(recordingId)?.body.includes("echo shared relay") === true,
				);
			}
		} else {
			expect(agentOf(h)).toBeUndefined();
			expectSavedOutput(h, channelId, recordingId);
		}
		if (variant === "corrupt upload") {
			expect(relay.digestReads).toBe(2);
			expect(relay.bytes?.toString()).not.toBe(hubRelayBytes);
			expect(h.remote.spawns).toBe(1);
			expect(h.remote.stops).toEqual([]);
			expect(h.remote.destroys).toEqual([]);
		}
		if (variant === "corrupt upload" || variant === "after hub restart") {
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({
					requestId: spawnId,
					message: expect.stringContaining("a different version"),
				}),
			);
		}
		await vi.waitFor(async () => {
			const status = await api.inject({ method: "GET", url: ports });
			expect(status.json()[0]).toMatchObject({
				status: succeeded && variant !== "banner only" ? "listening" : "reconnect_required",
			});
		});
		for (const window of [first, second]) {
			const failures = () => window.messages.filter((frame) => frame.type === "ERROR");
			if (variant === "corrupt upload") {
				await until("the window receives the successor failure", () => failures().length > 0);
				expect(failures()).toEqual([
					expect.objectContaining({
						code: "DAEMON_UNREACHABLE",
						message: expect.stringContaining("temporary relay could not be prepared"),
					}),
				]);
			} else if (variant === "revoked key") {
				await until("the window receives the host-key refusal", () => failures().length > 0);
				expect(failures()).toEqual([expect.objectContaining({ code: "SSH_HOST_KEY_REVOKED" })]);
			} else expect(failures()).toEqual([]);
		}
	});

	it.each([
		"incompatible protocol",
		"complete absence",
		"incomplete absence",
		"interrupted upload",
		"upload deadline",
		"refused reservation",
	] as const)(
		"preserves the held terminal when a staged relay encounters %s",
		{ timeout: 35_000 },
		async (variant) => {
			const { h, channelId, recordingId } = await relayUpgradeHost();
			const auth = h.remote.authRequests;
			h.sm.disconnectHost(h.host.id, { force: true });
			if (variant === "incompatible protocol") h.remote.protocolVersion = PROTOCOL_VERSION + 1;
			else if (
				variant === "refused reservation" ||
				variant === "interrupted upload" ||
				variant === "upload deadline"
			) {
				if (h.remote.relayStage === undefined) throw new Error("no relay upload fixture");
				h.remote.relayStage.refuseAllocation = variant === "refused reservation";
				if (variant !== "refused reservation")
					h.remote.relayStage.interruptUpload =
						variant === "interrupted upload" ? "close" : "stall";
			} else {
				h.remote.daemonSocket = "unknown";
				h.remote.recoveryRelayExit = variant === "complete absence" ? 3 : 1;
			}
			const done = h.sm.connectHost(h.host.id, { clientId: h.window.id, resumeTerminal: true });
			if (done.kind !== "connecting") throw new Error(done.kind);
			await expect(done.done).resolves.toBe(false);
			const expected = {
				"incompatible protocol": "Protocol version mismatch",
				"complete absence": "No Lasterm agent is running",
				"incomplete absence": "the relay did not confirm the daemon's absence",
				"interrupted upload": "temporary relay could not be prepared",
				"upload deadline": "The remote agent could not be reached",
				"refused reservation": "could not reserve a private Lasterm relay directory",
			}[variant];
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({ message: expect.stringContaining(expected) }),
			);
			if (variant === "complete absence" || variant === "incomplete absence") {
				expect(errorsHeard(h)).toContainEqual(
					expect.objectContaining({
						code: variant === "complete absence" ? "NO_AGENT_RUNNING" : "DAEMON_UNREACHABLE",
					}),
				);
			}
			expect(h.remote.authRequests).toBe(auth);
			expect(h.remote.daemonLaunches).toBe(0);
			expect(h.remote.destroys).toEqual([]);
			expectSavedOutput(h, channelId, recordingId);
			if (variant === "refused reservation") {
				expect(
					h.remote.execs.filter(
						(command) =>
							command.includes("/tmp/lasterm-relay.AbC123") ||
							command.startsWith("rm -f -- /tmp/lasterm-relay."),
					),
				).toEqual([]);
			} else if (variant === "interrupted upload" || variant === "upload deadline") {
				expect(h.remote.relayStage?.bytes?.toString()).toBe("the");
				await until("cleanup is requested over SSH for the exact partial allocation", () =>
					h.remote.execs.includes(cleanStagedRelay),
				);
				expect(
					h.remote.execs.filter((command) => command.startsWith("rm -f -- /tmp/lasterm-relay.")),
				).toEqual([cleanStagedRelay]);
				expect(h.remote.execs.filter((command) => command.includes("--attach"))).toEqual([]);
			} else {
				expect(h.remote.execs.filter((command) => command.includes("--attach"))).toHaveLength(1);
			}
		},
	);

	async function saveTerminalOutput(h: Harness, channelId: string): Promise<string> {
		h.sm.recorder.startAutomatic({
			channelId,
			hostId: h.host.id,
			hostLabel: h.host.label,
			cols: 80,
			rows: 24,
		});
		const recordingId = h.sm.recordingIdOf(channelId);
		if (recordingId === null || !h.remote.lastDaemonStream) throw new Error("no recorded terminal");
		h.remote.lastDaemonStream.write(
			Buffer.from(
				encodeFrame({
					type: "OUTPUT",
					channelId,
					seq: 1,
					ts: "",
					data: Buffer.from(recordedOutput),
				}),
			),
		);
		await until(
			"the original output reaches the recording",
			() => h.sm.recorder.exportPart(recordingId)?.body.includes(recordedOutput) === true,
		);
		for (const [seq, kind, value] of [
			[10, "snapshot", JSON.stringify(savedScreen)],
			[11, "output", savedTail],
		] as const) {
			const dataBlob = Buffer.from(value);
			h.ctx.spoolDal.insertChunk({
				channelId,
				seq,
				kind,
				dataBlob,
				uncompressedLen: dataBlob.length,
			});
		}
		return recordingId;
	}

	function expectSavedOutput(
		h: Harness,
		channelId: string,
		recordingId: string,
		recordingActive = true,
	): void {
		expect(h.ctx.spoolDal.getLatestSnapshot(channelId)?.dataBlob.toString()).toBe(
			JSON.stringify(savedScreen),
		);
		expect(
			h.ctx.spoolDal
				.getChunksByChannel(channelId, { kind: "output", afterSeq: 10 })
				.map((chunk) => chunk.dataBlob.toString()),
		).toEqual([savedTail]);
		expect(h.sm.recordingIdOf(channelId)).toBe(recordingActive ? recordingId : null);
		expect(h.sm.recorder.exportPart(recordingId)?.body).toContain(recordedOutput);
	}

	async function saveGlobalDaemonPreference(h: Harness, remoteDaemon: boolean): Promise<void> {
		const config = h.ctx.configResolver;
		if (config === null) throw new Error("no configuration resolver");
		const api = Fastify({ logger: false });
		cleanups.push(() => api.close());
		registerConfigRoutes(api, h.metaDal, config);
		const saved = await api.inject({
			method: "PUT",
			url: "/api/config/ssh",
			payload: { remoteDaemon },
		});
		expect(saved.statusCode).toBe(200);
		expect(saved.json()).toMatchObject({ remoteDaemon });
	}

	async function saveHostDaemonPreference(h: Harness, remoteDaemon: boolean): Promise<void> {
		const api = Fastify({ logger: false });
		cleanups.push(() => api.close());
		registerHostRoutes(api, h.metaDal, h.sm);
		const saved = await api.inject({
			method: "PUT",
			url: `/api/hosts/${h.host.id}`,
			payload: { ssh_remote_daemon: remoteDaemon },
		});
		expect(saved.statusCode).toBe(200);
	}

	async function leaveStdioDisconnected(h: Harness): Promise<void> {
		h.remote.dropLinks();
		await until("the lost stdio link schedules recovery", () =>
			h.ctx.reconnectTimers.has(h.host.id),
		);
		h.remote.holdsAuthentication = true;
		const connect = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (connect.kind !== "connecting") throw new Error(connect.kind);
		try {
			await until(
				"Connect waits for SSH authentication",
				() => h.remote.releaseAuthentication !== null,
			);
			h.remote.dropLinks();
			await expect(connect.done).resolves.toBe(false);
		} finally {
			h.remote.holdsAuthentication = false;
		}
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
	}

	function mockLocalDaemon() {
		return vi.spyOn(agentLauncher, "connectOrLaunch").mockImplementation(() => {
			const [hub, daemon] = duplexPair();
			const ready = LastermAgent.overStream(hub);
			serveAgent(daemon, undefined, true);
			daemon.once("data", () => {
				daemon.write(
					Buffer.from(encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 })),
				);
			});
			return ready;
		});
	}

	async function spawnFromWindow(
		h: Harness,
		requestId: string,
		window?: Awaited<ReturnType<typeof connectWindow>>,
	): Promise<string | null> {
		const { socket, messages } = window ?? (await connectWindow(h));
		socket.send(encodeMessage({ type: "SPAWN", hostId: h.host.id, requestId }));
		const answer = () =>
			messages.find(
				(frame) =>
					(frame.type === "SPAWN_OK" || frame.type === "ERROR") && frame.requestId === requestId,
			);
		await until("the spawned terminal receives its answer", () => answer() !== undefined);
		const reply = answer();
		return reply?.type === "SPAWN_OK" ? reply.channelId : null;
	}

	it.each(["after the deadline", "while SSH is still connected"] as const)(
		"keeps SSH daemon terminals when its host is edited to local %s (#1233)",
		async (timing) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			if (timing === "after the deadline") await expireAfterRejectedReconnect(h);

			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			const url = `/api/hosts/${h.host.id}`;
			const edit = await api.inject({
				method: "PUT",
				url,
				payload: { type: "local", ssh_host: null, ssh_auth: null },
			});
			expect(edit.statusCode).toBe(200);
			const local = mockLocalDaemon();
			try {
				if (timing === "while SSH is still connected") {
					expect(agentOf(h)?.connected).toBe(true);
					await expect(spawnFromWindow(h, generateId())).resolves.toBeNull();
					expect((await h.restart(channelId)).statusCode).toBe(503);
					expect(h.remote.spawns).toBe(1);
					expect(h.remote.destroys).toEqual([]);
					expectSavedOutput(h, channelId, recordingId);
					h.remote.dropLinks();
					await until("the lost SSH link is released", () => !h.ctx.agents.has(h.host.id));
					expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
				}
				const started = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
				expect(h.ctx.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
				expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
				expectSavedOutput(h, channelId, recordingId);
				expect(started).toBeNull();
				expect((await h.restart(channelId)).statusCode).toBe(503);
				expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
				expect(h.ctx.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
				expectSavedOutput(h, channelId, recordingId);
				expect(local).not.toHaveBeenCalled();
			} finally {
				local.mockRestore();
			}
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({ code: "HOST_CHANGED", hostId: h.host.id }),
			);

			const restore = await api.inject({
				method: "PUT",
				url,
				payload: {
					type: "ssh",
					ssh_host: h.host.sshHost,
					ssh_auth: "key",
					ssh_key_path: CLIENT_KEY_PATH,
				},
			});
			expect(restore.statusCode).toBe(200);
			answerKeyQuestions(h, "trust_permanent");
			await connected(h);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo same process\r"));
			await until(
				"the original daemon terminal receives input",
				() => h.remote.inputs.length === 1,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo same process\r" }]);
			expect(h.remote.destroys).toEqual([]);
			expectSavedOutput(h, channelId, recordingId);
		},
	);

	it.each([
		"before allocation",
		"during final hash check",
		"while awaiting HELLO",
		"before publication",
	] as const)("refuses a staged relay whose saved binding changes %s", async (boundary) => {
		const { h, channelId, recordingId } = await relayUpgradeHost();
		const relay = h.remote.relayStage;
		const binding = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
		if (relay === undefined || binding === undefined)
			throw new Error("relay fixture is incomplete");
		h.sm.disconnectHost(h.host.id, { force: true });
		relay.holdInstalledHash = boundary === "before allocation";
		relay.holdFinalHash = boundary === "during final hash check";
		relay.holdRelayHello = boundary === "while awaiting HELLO";
		const next = { ...binding, dir: `${binding.dir}/changed` };
		const changeBinding = () => h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, next);
		if (boundary === "before publication") {
			const starting = vi.mocked(SshAgent.prototype.start);
			const start = starting.getMockImplementation();
			if (start === undefined) throw new Error("no SSH start tracker");
			starting.mockImplementationOnce(async function (
				this: SshAgent,
				...args: Parameters<SshAgent["start"]>
			) {
				const hello = await start.apply(this, args);
				changeBinding();
				return hello;
			});
		}
		const reached = h.sm.connectHost(h.host.id, { clientId: h.window.id, resumeTerminal: true });
		if (reached.kind !== "connecting") throw new Error(reached.kind);
		if (boundary !== "before publication") {
			await until(
				"the specified stage is waiting on the remote",
				() =>
					(relay.releaseInstalledHash ?? relay.releaseFinalHash ?? relay.releaseRelayHello) !==
					undefined,
			);
			changeBinding();
			(relay.releaseInstalledHash ?? relay.releaseFinalHash ?? relay.releaseRelayHello)?.();
		}
		await expect(reached.done).resolves.toBe(false);
		expect(agentOf(h)).toBeUndefined();
		expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)?.dir).toBe(next.dir);
		expect(
			h.remote.execs.filter((command) => command.includes("mktemp -d -- /tmp/lasterm-relay.")),
		).toHaveLength(boundary === "before allocation" ? 0 : 1);
		expect(h.remote.execs.filter((command) => command.includes("--attach"))).toHaveLength(
			boundary === "while awaiting HELLO" || boundary === "before publication" ? 1 : 0,
		);
		expectSavedOutput(h, channelId, recordingId);
	});

	it.each(["Keep", "isolated daemon"] as const)(
		"does not stage a relay for a retained terminal through %s",
		async (action) => {
			const { h, channelId, recordingId } = await relayUpgradeHost();
			h.sm.disconnectHost(h.host.id, { force: true });
			if (action === "isolated daemon") {
				const binding = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
				if (binding === undefined) throw new Error("missing saved binding");
				const dir = `${binding.dir}/r-AbC123`;
				h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, {
					...binding,
					dir,
					recovering: 2,
					binarySha256: "b".repeat(64),
				});
				h.remote.onlyDaemonSocket = `${dir}/agent.sock`;
			}
			const reached = h.sm.connectHost(h.host.id, {
				clientId: h.window.id,
				...(action === "Keep" ? { daemonOnly: true } : { resumeTerminal: true }),
			});
			if (reached.kind !== "connecting") throw new Error(reached.kind);
			await expect(reached.done).resolves.toBe(false);
			const reason =
				action === "Keep" ? "a different version" : "isolated agent binary could not be verified";
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({ message: expect.stringContaining(reason) }),
			);
			expect(
				h.remote.execs.filter(
					(command) => command.includes("/tmp/lasterm-relay.") || command.includes("--attach"),
				),
			).toEqual([]);
			expectSavedOutput(h, channelId, recordingId);
		},
	);

	it("Open uses Yes saved while automatic recovery reads the last terminal's inventory (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no started terminal");
		h.remote.holdsList = true;
		h.remote.dropLinks();
		await until("the lost link schedules recovery", () => h.ctx.reconnectTimers.has(h.host.id));
		h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		await until("the automatic retry requests inventory", () => h.remote.listStream !== null);
		const daemon = agentOf(h);
		const window = await connectWindow(h);
		const waiting = vi.spyOn(lifecycleOf(h), "adoptionSettled");
		const opened = spawnFromWindow(h, generateId(), window);
		try {
			await until("the requested Open waits for inventory", () => waiting.mock.calls.length > 0);
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			const saved = await api.inject({
				method: "PUT",
				url: `/api/hosts/${h.host.id}`,
				payload: { ssh_remote_daemon: true },
			});
			expect(saved.statusCode).toBe(200);
		} finally {
			waiting.mockRestore();
			h.remote.releaseList();
		}
		await expect(opened).resolves.not.toBeNull();
		expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
		expect(agentOf(h)).toBe(daemon);
		expect(h.remote.spawns).toBe(2);
	});

	it.each(["an automatic retry", "Connect"] as const)(
		"Restart waits for %s to reconcile the old stdio run before switching to No (#1233)",
		async (source) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no stdio terminal");
			h.remote.dropLinks();
			await until("the lost stdio link schedules recovery", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: true });
			h.remote.holdsList = true;
			if (source === "Connect") expect(h.sm.connectHost(h.host.id).kind).toBe("connecting");
			await until("the automatic retry requests inventory", () => h.remote.listStream !== null);
			const waiting = vi.spyOn(lifecycleOf(h), "adoptionSettled");
			const restarted = h.restart(channelId);
			try {
				await until("Restart is waiting for inventory", () => waiting.mock.calls.length > 0);
				const api = Fastify({ logger: false });
				cleanups.push(() => api.close());
				registerHostRoutes(api, h.metaDal, h.sm);
				const saved = await api.inject({
					method: "PUT",
					url: `/api/hosts/${h.host.id}`,
					payload: { ssh_remote_daemon: false },
				});
				expect(saved.statusCode).toBe(200);
				expect(h.remote.held).toEqual([]);
			} finally {
				waiting.mockRestore();
				h.remote.releaseList();
			}
			const response = await restarted;
			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ channel_id: channelId });
			expect(h.remote.destroys).toEqual([]);
			expect(h.remote.spawns).toBe(0);
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
		},
	);

	it.each([
		["connect", "an automatic retry"],
		["connect", "a prior Connect"],
		["connect", "a prior Open"],
		["reconnect", "a prior Connect"],
	] as const)(
		"starts a fresh stdio attempt for %s under No during inventory from %s (#1233)",
		async (action, source) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no stdio terminal");
			if (source === "a prior Open") {
				await leaveStdioDisconnected(h);
			} else {
				h.remote.dropLinks();
				await until("the lost stdio link schedules recovery", () =>
					h.ctx.reconnectTimers.has(h.host.id),
				);
			}
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			registerHostConnectionRoutes(api, h.metaDal, h.sm);
			registerSessionRoutes(api, h.metaDal, h.sm);
			const url = `/api/hosts/${h.host.id}`;
			const savePreference = (keepsDaemon: boolean) =>
				api.inject({ method: "PUT", url, payload: { ssh_remote_daemon: keepsDaemon } });
			expect((await savePreference(true)).statusCode).toBe(200);
			h.remote.holdsList = true;
			if (source === "a prior Connect") expect(h.sm.connectHost(h.host.id).kind).toBe("connecting");
			const open = source === "a prior Open" ? spawnFromWindow(h, generateId()) : undefined;
			await until("the daemon is asked for inventory", () => h.remote.listStream !== null);
			const sent = vi.spyOn(SshAgent.prototype, "send");
			try {
				expect((await savePreference(false)).statusCode).toBe(200);
				const response = await api.inject({ method: "POST", url: `${url}/${action}` });
				expect(response.statusCode).toBe(202);
				h.remote.releaseList();
				if (open !== undefined) await expect(open).resolves.toBeNull();
				await until(
					"the requested connection settles",
					() =>
						!h.ctx.acquisitions.has(h.host.id) && !h.ctx.reconnectAbortControllers.has(h.host.id),
				);
				expect(agentOf(h)?.reachedThrough).toBe("stdio");
				await until("the old stdio channel is started again", () =>
					sent.mock.calls.some(
						([frame]) =>
							frame.type === "SPAWN" && "channelId" in frame && frame.channelId === channelId,
					),
				);
				const sessions = await api.inject({
					method: "GET",
					url: `/api/sessions?host_id=${h.host.id}`,
				});
				expect(sessions.statusCode).toBe(200);
				expect(sessions.json()).toEqual([
					expect.objectContaining({ id: sessionId, status: "active" }),
				]);
				expect(h.metaDal.getChannel(channelId)).toMatchObject({ status: "live", sessionId });
				expect(h.remote.destroys).toEqual([]);
			} finally {
				h.remote.releaseList();
				sent.mockRestore();
			}
		},
	);

	it("keeps queued output from the same daemon across two SSH hosts (#1263)", async () => {
		const h = await hubWith({ daemon: true, stored: false, os: "linux" });
		expect((await connected(h)).reachedThrough).toBe("stdio");
		expect(
			await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
		).not.toBeNull();

		const api = Fastify({ logger: false });
		cleanups.push(() => api.close());
		registerHostRoutes(api, h.metaDal, h.sm);
		registerHostConnectionRoutes(api, h.metaDal, h.sm);
		const duplicate = await api.inject({
			method: "POST",
			url: `/api/hosts/${h.host.id}/duplicate`,
		});
		expect(duplicate.statusCode).toBe(201);
		const { id: daemonHostId, label: daemonHostLabel } = duplicate.json<{
			id: string;
			label: string;
		}>();
		const edited = await api.inject({
			method: "PUT",
			url: `/api/hosts/${daemonHostId}`,
			payload: { ssh_remote_daemon: true },
		});
		expect(edited.statusCode).toBe(200);
		answerKeyQuestions(h, "trust_permanent");
		const opened = h.sm.connectHost(daemonHostId, { clientId: h.window.id });
		if (opened.kind !== "connecting") throw new Error(opened.kind);
		await expect(opened.done).resolves.toBe(true);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: daemonHostId });
		if (channelId === null) throw new Error("no daemon terminal");
		h.remote.held = [channelId];
		h.sm.recorder.startAutomatic({
			channelId,
			hostId: daemonHostId,
			hostLabel: daemonHostLabel,
			cols: 80,
			rows: 24,
		});
		const recordingId = h.sm.recordingIdOf(channelId);
		if (recordingId === null) throw new Error("no recording");
		const disconnected = await api.inject({
			method: "POST",
			url: `/api/hosts/${daemonHostId}/disconnect`,
		});
		expect(disconnected.statusCode).toBe(200);
		expect(h.ctx.agents.has(daemonHostId)).toBe(false);

		await leaveStdioDisconnected(h);
		await saveHostDaemonPreference(h, true);
		h.remote.holdsList = true;
		const recovery = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (recovery.kind !== "connecting") throw new Error(recovery.kind);
		await until(
			"the daemon receives AUTH on the original host",
			() => h.remote.listStream !== null,
		);
		const stream = h.remote.listStream;
		if (!stream) throw new Error("no daemon stream");
		const queuedOutput = "from the daemon queue before inventory";
		const liveOutput = "output after inventory";
		const sendOutput = (data: string, seq: number) => {
			stream.write(
				Buffer.from(
					encodeFrame({ type: "OUTPUT", channelId, seq, ts: "", data: Buffer.from(data) }),
				),
			);
		};
		try {
			expect(agentOf(h)).toBeUndefined();
			sendOutput(queuedOutput, 1);
		} finally {
			h.remote.releaseList();
		}
		await expect(recovery.done).resolves.toBe(true);
		sendOutput(liveOutput, 2);
		const recording = () => h.sm.recorder.exportPart(recordingId)?.body ?? "";
		await until("the recording receives output after inventory", () =>
			recording().includes(liveOutput),
		);
		const recorded = recording();
		expect(recorded).toContain(queuedOutput);
		expect(recorded.split(queuedOutput)).toHaveLength(2);
		expect(recorded.split(liveOutput)).toHaveLength(2);
		expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
		expect(h.remote.destroys).not.toContain(channelId);
	});

	it.each([
		["the same window", "inventory times out"],
		["another window", "inventory times out"],
		["another window", "saving discovered shells fails"],
	] as const)(
		"answers Connect in %s when the Open it joins fails because %s (#1233)",
		async (destination, cause) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no stdio terminal");
			await leaveStdioDisconnected(h);
			await saveHostDaemonPreference(h, true);
			h.remote.holdsList = true;
			h.remote.helloShells = ["bash"];
			const openWindow = await connectWindow(h);
			const requestId = generateId();
			openWindow.socket.send(encodeMessage({ type: "SPAWN", hostId: h.host.id, requestId }));
			await until("the Open asks the daemon for inventory", () => h.remote.listStream !== null);
			const connectWindowClient =
				destination === "the same window" ? openWindow : await connectWindow(h);
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostConnectionRoutes(api, h.metaDal, h.sm);
			const response = await api.inject({
				method: "POST",
				url: `/api/hosts/${h.host.id}/connect`,
				payload: { client_id: connectWindowClient.clientId },
			});
			expect(response.statusCode).toBe(202);
			if (cause === "saving discovered shells fails") {
				const unavailable = vi
					.spyOn(h.ctx.metaDal, "updateHostDiscoveredShells")
					.mockImplementationOnce(() => {
						throw new Error("SQLITE_IOERR");
					});
				try {
					h.remote.releaseList();
					await until("the Open and Connect settle", () => !h.ctx.acquisitions.has(h.host.id));
					expect(unavailable).toHaveBeenCalledOnce();
				} finally {
					unavailable.mockRestore();
				}
			} else {
				await until("the Open and Connect settle", () => !h.ctx.acquisitions.has(h.host.id));
			}
			for (const window of new Set([openWindow, connectWindowClient])) {
				window.socket.send(encodeMessage({ type: "PING" }));
				await until("the window receives its PONG", () =>
					window.messages.some((frame) => frame.type === "PONG"),
				);
			}
			const failure = { type: "ERROR", code: "SSH_CONNECT_FAILED", hostId: h.host.id };
			expect(openWindow.messages.filter((frame) => frame.type === "ERROR")).toEqual([
				expect.objectContaining({ ...failure, requestId }),
			]);
			if (connectWindowClient !== openWindow) {
				expect(connectWindowClient.messages.filter((frame) => frame.type === "ERROR")).toEqual([
					expect.objectContaining(failure),
				]);
			}
			if (cause === "saving discovered shells fails") {
				for (const { messages } of [openWindow, connectWindowClient]) {
					expect(messages).toContainEqual(
						expect.objectContaining({
							...failure,
							message: "Could not finish connecting to the daemon. Connect again.",
						}),
					);
				}
			}
			expect(h.remote.spawns).toBe(0);
			expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
		},
	);

	it.each(["Connect", "the first Open"] as const)(
		"uses No for Opens waiting for %s to reconcile the old stdio run (#1233)",
		async (source) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const previous = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (previous === null) throw new Error("no stdio terminal");
			if (source === "Connect") {
				h.remote.dropLinks();
				await until("the lost stdio link schedules recovery", () =>
					h.ctx.reconnectTimers.has(h.host.id),
				);
			} else {
				await leaveStdioDisconnected(h);
			}
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			const savePreference = (keepsDaemon: boolean) =>
				api.inject({
					method: "PUT",
					url: `/api/hosts/${h.host.id}`,
					payload: { ssh_remote_daemon: keepsDaemon },
				});
			expect((await savePreference(true)).statusCode).toBe(200);
			h.remote.holdsList = true;
			const window = await connectWindow(h);
			const connect = source === "Connect" ? h.sm.connectHost(h.host.id) : undefined;
			if (connect !== undefined && connect.kind !== "connecting") throw new Error(connect.kind);
			const openedFirst = spawnFromWindow(h, generateId(), window);
			await until("the acquisition asks for inventory", () => h.remote.listStream !== null);
			const opened = Promise.all([openedFirst, spawnFromWindow(h, generateId(), window)]);
			try {
				await until(
					"both Opens are waiting",
					() => window.messages.filter(({ type }) => type === "HOST_CONNECTING").length === 2,
				);
				expect((await savePreference(false)).statusCode).toBe(200);
			} finally {
				h.remote.releaseList();
			}
			if (connect !== undefined) await expect(connect.done).resolves.toBe(true);
			const terminals = await opened;
			expect(terminals).toEqual([expect.any(String), expect.any(String)]);
			expect(new Set(terminals).size).toBe(2);
			expect(h.metaDal.getChannel(previous)?.status).toBe("dead");
			expect(h.remote.destroys).toEqual([]);
			expect(h.remote.spawns).toBe(0);
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
		},
	);

	it.each([
		["open", "stays connected"],
		["restart", "stays connected"],
		["restart", "drops"],
	] as const)(
		"can %s locally after the last SSH terminal exits and the SSH connection %s (#1233)",
		async (action, connection) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			h.metaDal.updateHost(h.host.id, { sshUser: "pi" });
			await connected(h);
			expect(sessionOf(h)?.sshDaemonPeer).toEqual({
				username: "pi",
				fingerprint: HOST_FINGERPRINT,
			});
			const spawn = () => h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			const channelId = await spawn();
			const stream = h.remote.lastDaemonStream;
			if (channelId === null || stream === null) throw new Error("no started terminal");
			stream.write(Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId, exitCode: 0 })));
			await until(
				"the last remote terminal exits",
				() => h.metaDal.getChannel(channelId)?.status === "dead",
			);
			expect(agentOf(h)?.connected).toBe(true);

			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			const edit = await api.inject({
				method: "PUT",
				url: `/api/hosts/${h.host.id}`,
				payload: { type: "local" },
			});
			expect(edit.statusCode).toBe(200);
			const local = mockLocalDaemon();
			try {
				if (connection === "drops") {
					h.remote.dropLinks();
					await until("the old SSH agent is removed", () => !(agentOf(h) instanceof SshAgent));
				}
				if (action === "open") await expect(spawn()).resolves.not.toBeNull();
				else expect((await h.restart(channelId)).statusCode).toBe(200);
				expect(local).toHaveBeenCalledOnce();
				expect(sessionOf(h)?.sshDaemonPeer).toBeUndefined();
				expect(sessionOf(h)?.sshTerminalsKept).toBeUndefined();
				await expect(spawn()).resolves.not.toBeNull();
				expect(local).toHaveBeenCalledTimes(1);
				expect(h.remote.spawns).toBe(1);
			} finally {
				local.mockRestore();
			}
		},
	);

	it.each(["saving the active status", "saving the discovered shells"] as const)(
		"expires the lost stdio terminals when a daemon retry fails while %s (#1233)",
		async (stage) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			const socketOpens = h.remote.socketOpens;
			const startingTime = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(startingTime);
			const updateStatus = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
			h.remote.helloShells = ["bash"];
			let disconnectionsAtFailure: number | undefined;
			const fail = (): never => {
				disconnectionsAtFailure = h.remote.disconnections;
				clock.mockReturnValue(startingTime + 300_000);
				throw new Error("SQLITE_IOERR");
			};
			const failure =
				stage === "saving the active status"
					? vi.spyOn(h.ctx.metaDal, "updateSessionStatus").mockImplementation((id, next) => {
							if (next === "active") fail();
							return updateStatus(id, next);
						})
					: vi.spyOn(h.ctx.metaDal, "updateHostDiscoveredShells").mockImplementationOnce(fail);
			try {
				h.remote.dropLinks();
				await until("the reconnect is queued", () => h.ctx.reconnectTimers.has(h.host.id));
				await saveHostDaemonPreference(h, true);
				await until(
					"the daemon preparation fails, closes its connection and exhausts the retry budget",
					() =>
						disconnectionsAtFailure !== undefined &&
						h.remote.disconnections > disconnectionsAtFailure &&
						!h.ctx.reconnectAbortControllers.has(h.host.id),
				);
				expect(h.remote.socketOpens).toBe(socketOpens + 1);
				expect(h.metaDal.getSession(sessionId)?.status).toBe("closed");
				expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
			} finally {
				failure.mockRestore();
				clock.mockRestore();
			}
		},
	);

	it.each([
		"lost link",
		"timeout",
		"complete inventory",
		"forced Disconnect",
		"publication failure",
	] as const)(
		"determines the transport of existing stdio terminals after daemon recovery with %s (#1233)",
		async (inventory) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			h.metaDal.updateHost(h.host.id, { sshUser: "pi" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const window = await connectWindow(h);
			const channelId = await spawnFromWindow(h, generateId(), window);
			const sessionId = sessionOf(h)?.id;
			if (channelId === null || sessionId === undefined) throw new Error("no started terminal");
			await until(
				"the window holds the terminal's write lock",
				() => h.ctx.getWriteLockHolder?.(channelId) === window.clientId,
			);
			const hostConnected = vi.fn();
			h.sm.setTransfers({ activeOn: () => 0, interruptOn: vi.fn(), hostConnected });
			h.remote.dropLinks();
			await until("the lost stdio link schedules recovery", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			registerHostConnectionRoutes(api, h.metaDal, h.sm);
			const edit = await api.inject({
				method: "PUT",
				url: `/api/hosts/${h.host.id}`,
				payload: { ssh_remote_daemon: true },
			});
			expect(edit.statusCode).toBe(200);
			h.remote.holdsList = true;
			const beforeRecovery = h.heard.length;
			const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			await until("the daemon is asked for inventory", () => h.remote.listStream !== null);
			expect(h.metaDal.getSession(sessionId)?.status).toBe("starting");
			expect(h.heard.slice(beforeRecovery)).not.toContainEqual(
				expect.objectContaining({ type: "SESSION_STATE", sessionId, status: "active" }),
			);
			expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "terminals-would-end", terminals: 1 });
			expect(hostConnected).not.toHaveBeenCalled();
			window.socket.send(encodeMessage({ type: "RESIZE", channelId, cols: 120, rows: 45 }));
			window.socket.send(
				encodeMessage({ type: "INPUT", channelId, data: Buffer.from("old terminal") }),
			);
			window.socket.send(encodeMessage({ type: "PING" }));
			await until("the hub processes the terminal commands", () =>
				window.messages.some((frame) => frame.type === "PONG"),
			);
			expect(h.metaDal.getChannel(channelId)).toMatchObject({ cols: 80, rows: 24 });
			expect(window.messages).not.toContainEqual(
				expect.objectContaining({ type: "CHANNEL_SIZE", channelId, cols: 120, rows: 45 }),
			);
			if (inventory === "complete inventory") {
				h.remote.releaseList();
				await expect(outcome.done).resolves.toBe(true);
				expect(h.metaDal.getSession(sessionId)?.status).toBe("active");
				expect(h.heard.slice(beforeRecovery)).toContainEqual(
					expect.objectContaining({ type: "SESSION_STATE", sessionId, status: "active" }),
				);
				expect(h.remote.inputs).toEqual([]);
				await until(
					"transfers learn that the daemon is ready",
					() => hostConnected.mock.calls.length > 0,
				);
				expect(hostConnected).toHaveBeenCalledExactlyOnceWith(h.host.id);
				expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
				const resumed = agentOf(h);
				expect(resumed?.usedRemoteDaemon).toBe(true);
				expect(sessionOf(h)?.sshDaemonPeer).toEqual({
					username: "pi",
					fingerprint: HOST_FINGERPRINT,
				});
				const next = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
				if (next === null) throw new Error("no daemon terminal");
				expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
				h.remote.held = [next];
				await connected(h);
				expect(h.metaDal.getChannel(next)?.status).toBe("live");
				return;
			}
			if (inventory === "forced Disconnect") {
				const response = await api.inject({
					method: "POST",
					url: `/api/hosts/${h.host.id}/disconnect`,
					payload: { force: true },
				});
				expect(response.statusCode).toBe(200);
				expect(response.json()).toMatchObject({ status: "disconnected", ended: 1 });
				const afterDisconnect = h.heard.length;
				await expect(outcome.done).resolves.toBe(false);
				expect(h.metaDal.getSession(sessionId)?.status).toBe("closed");
				expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
				expect(h.heard.slice(afterDisconnect)).not.toContainEqual(
					expect.objectContaining({ type: "SESSION_STATE", sessionId }),
				);
				return;
			}
			if (inventory === "lost link") h.remote.dropLinks();
			if (inventory === "publication failure") {
				const adopt = h.ctx.commits.adoptAgent.bind(h.ctx.commits);
				let failed = false;
				const publication = vi
					.spyOn(h.ctx.commits, "adoptAgent")
					.mockImplementationOnce((...args) => {
						const unreadable = vi.spyOn(h.ctx.metaDal, "getHost").mockImplementationOnce(() => {
							failed = true;
							throw new Error("SQLITE_IOERR");
						});
						try {
							adopt(...args);
						} finally {
							unreadable.mockRestore();
						}
					});
				try {
					h.remote.releaseList();
					await expect(outcome.done).resolves.toBe(false);
					expect(failed).toBe(true);
				} finally {
					publication.mockRestore();
				}
			}
			await expect(outcome.done).resolves.toBe(false);
			expect(agentOf(h)).toBeUndefined();
			expect(hostConnected).not.toHaveBeenCalled();
			expect(h.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(true);
			const disconnect = `/api/hosts/${h.host.id}/disconnect`;
			const refused = await api.inject({ method: "POST", url: disconnect });
			expect(refused.statusCode).toBe(409);
			expect(refused.json().error).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 1 });
			const confirmed = await api.inject({
				method: "POST",
				url: disconnect,
				payload: { force: true },
			});
			expect(confirmed.statusCode).toBe(200);
			expect(confirmed.json()).toMatchObject({ status: "disconnected", ended: 1 });
			expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
		},
	);

	it.each([
		"times out",
		"loses its link",
		"finishes its inventory",
		"cannot save the active status",
	] as const)(
		"settles a Connect that joined automatic recovery when the daemon %s (#1233)",
		async (failure) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			const sessionId = sessionOf(h)?.id;
			if (channelId === null || sessionId === undefined) throw new Error("no stdio terminal");
			const start = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(start);
			try {
				h.remote.dropLinks();
				await until("the lost stdio link schedules recovery", () =>
					h.ctx.reconnectTimers.has(h.host.id),
				);
				h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: true });
				h.remote.holdsList = true;
				await until("the retry requests inventory", () => h.remote.listStream !== null);
				const window = await connectWindow(h);
				const api = Fastify({ logger: false });
				cleanups.push(() => api.close());
				registerHostConnectionRoutes(api, h.metaDal, h.sm);
				const response = await api.inject({
					method: "POST",
					url: `/api/hosts/${h.host.id}/connect`,
					payload: { client_id: window.clientId },
				});
				expect(response.statusCode).toBe(202);
				const transfer = h.sm.connectForTransfer(h.host.id, h.window.id);
				if (failure === "finishes its inventory") {
					const ended = generateId();
					h.metaDal.createChannel({ id: ended, sessionId, status: "dead", cols: 80, rows: 24 });
					h.remote.held = [ended];
					h.remote.releaseList();
					await expect(transfer).resolves.toEqual({ connected: true });
					await until(
						"the daemon receives the ended channel cleanup",
						() => h.remote.destroys.length > 0,
					);
					expect(h.remote.destroys).toEqual([ended]);
					expect(agentOf(h)?.reachedThrough).toBe("streamlocal");
					expect(h.remote.connections).toBe(2);
					expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
					return;
				}
				clock.mockReturnValue(start + 300_000);
				if (failure === "cannot save the active status") {
					const updateStatus = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
					const unavailable = vi
						.spyOn(h.ctx.metaDal, "updateSessionStatus")
						.mockImplementation((id, status) => {
							if (status === "active") throw new Error("SQLITE_IOERR");
							return updateStatus(id, status);
						});
					try {
						h.remote.releaseList();
						await until(
							"the inventory attempt ends",
							() => !h.ctx.reconnectAbortControllers.has(h.host.id),
						);
						expect(unavailable).toHaveBeenCalledWith(sessionId, "active");
					} finally {
						unavailable.mockRestore();
					}
				}
				if (failure === "loses its link") h.remote.dropLinks();
				await until(
					"the inventory attempt ends",
					() => !h.ctx.reconnectAbortControllers.has(h.host.id),
				);
				await expect(transfer).resolves.toMatchObject({ connected: false });
				window.socket.send(encodeMessage({ type: "PING" }));
				await until("the requesting window processes the PING after the inventory attempt", () =>
					window.messages.some((frame) => frame.type === "PONG"),
				);
				expect(window.messages.filter((frame) => frame.type === "ERROR")).toEqual([
					expect.objectContaining({ type: "ERROR", code: "SSH_CONNECT_FAILED", hostId: h.host.id }),
				]);
				expect(agentOf(h)).toBeUndefined();
				expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
				expect(h.metaDal.getSession(sessionId)?.status).toBe("closed");
				expect(h.metaDal.getChannel(channelId)?.status).toBe("dead");
			} finally {
				clock.mockRestore();
			}
		},
	);

	it.each(["after Connect settles", "after Connect cannot save its disconnected status"] as const)(
		"answers both WebSocket opens when the daemon still does not list its terminals %s (#1233)",
		async (storage) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const original = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (original === null) throw new Error("no stdio terminal");
			h.remote.dropLinks();
			await until("the lost stdio link schedules recovery", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: true });
			h.remote.neverLists = true;
			const rejectedWrite = vi.fn();
			if (storage === "after Connect cannot save its disconnected status") {
				const update = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
				const unavailable = vi
					.spyOn(h.ctx.metaDal, "updateSessionStatus")
					.mockImplementation((id, status) => {
						if (status === "disconnected") {
							rejectedWrite(id);
							throw new Error("SQLITE_IOERR");
						}
						return update(id, status);
					});
				cleanups.push(() => {
					unavailable.mockRestore();
				});
			}
			const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			await expect(outcome.done).resolves.toBe(false);
			if (storage === "after Connect cannot save its disconnected status") {
				expect(rejectedWrite).toHaveBeenCalled();
			}
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({ code: "SSH_CONNECT_FAILED", hostId: h.host.id }),
			);

			const window = await connectWindow(h);
			const firstId = generateId();
			const secondId = generateId();
			const first = spawnFromWindow(h, firstId, window);
			await until("the first Open starts connecting", () =>
				window.messages.some(
					(frame) => frame.type === "HOST_CONNECTING" && frame.requestId === firstId,
				),
			);
			const second = spawnFromWindow(h, secondId, window);
			await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
			for (const requestId of [firstId, secondId]) {
				expect(
					window.messages.filter(
						(frame) => frame.type === "ERROR" && frame.requestId === requestId,
					),
				).toEqual([
					expect.objectContaining({ type: "ERROR", code: "SSH_CONNECT_FAILED", requestId }),
				]);
			}
			expect(h.remote.spawns).toBe(0);
			expect(h.metaDal.getChannel(original)?.status).toBe("live");
		},
	);

	it.each([
		"never",
		"once",
		"until after Open",
		"until a same-ID start",
		"until a same-ID restart acknowledges",
		"until a same-ID restart times out",
		"until a timed-out restart is confirmed absent",
		"until a same-ID restart is refused",
	] as const)("saves a terminal's end when an inventory write fails %s (#1262)", async (outage) => {
		const h = await hubWith({ daemon: true, stored: false, os: "linux" });
		expect((await connected(h)).reachedThrough).toBe("stdio");
		const old = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!old) throw new Error("no stdio terminal");
		const other = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!other) throw new Error("no second stdio terminal");
		await leaveStdioDisconnected(h);
		await saveHostDaemonPreference(h, true);
		const window = await connectWindow(h);
		const writeStatus = h.ctx.metaDal.updateChannelStatus.bind(h.ctx.metaDal);
		const timedOutRestart =
			outage === "until a same-ID restart times out" ||
			outage === "until a timed-out restart is confirmed absent";
		const replacesOld =
			outage === "until a same-ID start" ||
			outage === "until a same-ID restart acknowledges" ||
			timedOutRestart;
		let writesAvailable = outage === "never";
		const denied = vi.fn();
		const storage = vi
			.spyOn(h.ctx.metaDal, "updateChannelStatus")
			.mockImplementation((id, status, ...end) => {
				const held = id === old || (replacesOld && id === other);
				if (held && status === "dead" && !writesAvailable) {
					denied();
					if (outage === "once" || outage === "until after Open") h.remote.neverLists = true;
					if (outage === "once") writesAvailable = true;
					throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
				}
				writeStatus(id, status, ...end);
			});
		try {
			const requestId = generateId();
			window.socket.send(encodeMessage({ type: "SPAWN", hostId: h.host.id, requestId }));
			if (outage !== "never") {
				await vi.waitFor(() => expect(denied).toHaveBeenCalled());
			}
			const reply = () =>
				window.messages.find(
					(frame) =>
						(frame.type === "SPAWN_OK" || frame.type === "ERROR") && frame.requestId === requestId,
				);
			await vi.waitFor(
				() =>
					expect(reply(), `Old terminal is ${h.metaDal.getChannel(old)?.status}`).toMatchObject({
						type: "SPAWN_OK",
					}),
				{ timeout: 5000 },
			);
			const opened = reply();
			if (opened?.type !== "SPAWN_OK") throw new Error("no reply to Open");
			const fresh = opened.channelId;
			expect(h.metaDal.getChannel(fresh)?.status).toBe("live");
			if (outage === "until after Open" || replacesOld) {
				expect(h.metaDal.getChannel(old)?.status).toBe("live");
			}
			if (replacesOld) {
				if (outage === "until a same-ID restart acknowledges") {
					const titleWrite = vi
						.spyOn(h.ctx.metaDal, "clearRunTitles")
						.mockImplementationOnce(() => {
							throw Object.assign(new Error("saving the title failed"), { code: "SQLITE_IOERR" });
						});
					try {
						await expect(h.sm.restartChannel(old, h.window.id)).rejects.toThrow(
							"saving the title failed",
						);
						expect(titleWrite).toHaveBeenCalledWith(old);
					} finally {
						titleWrite.mockRestore();
					}
				} else if (timedOutRestart) {
					h.remote.holdsSpawn = true;
					const restart = h.sm.restartChannel(old, h.window.id);
					await until("the daemon receives the replacement start", () =>
						h.remote.terminalCommands.some((cmd) => cmd.type === "SPAWN" && cmd.channelId === old),
					);
					// An unanswered start leaves the hub to learn whether the daemon kept it.
					h.remote.held = outage === "until a same-ID restart times out" ? [old, fresh] : [fresh];
					await expect(restart).resolves.toBe(false);
					h.remote.holdsSpawn = false;
				} else {
					const reused = await h.sm.handleSpawn(h.window.id, {
						type: "SPAWN",
						hostId: h.host.id,
						reuseChannelId: old,
					});
					expect(reused).toBe(old);
				}
				writesAvailable = true;
				// The other denied write succeeding witnesses a retry tick
				// after the replacement's answer or timeout.
				await vi.waitFor(() => expect(h.metaDal.getChannel(other)?.status).toBe("dead"), {
					timeout: 5000,
				});
				expect(h.metaDal.getChannel(old)?.status).toBe("live");
				if (timedOutRestart) {
					const reconnection = h.sm.reconnectHost(h.host.id, { clientId: h.window.id });
					if (reconnection.kind !== "connecting") throw new Error(reconnection.kind);
					await expect(reconnection.done).resolves.toBe(true);
					if (outage === "until a timed-out restart is confirmed absent") {
						await vi.waitFor(
							() => {
								const ended = h.metaDal.getChannel(old);
								expect(ended?.status).toBe("dead");
								expect(ended?.endId).toEqual(expect.any(String));
								expect(window.messages).toContainEqual(
									expect.objectContaining({
										type: "CHANNEL_STATE",
										channelId: old,
										status: "dead",
										endId: ended?.endId,
									}),
								);
							},
							{ timeout: 5000 },
						);
						expect(h.metaDal.getChannel(fresh)?.status).toBe("live");
						return;
					}
					expect(h.ctx.channels.get(old)?.status).toBe("live");
				}
				expect(window.messages).not.toContainEqual(
					expect.objectContaining({ type: "CHANNEL_STATE", channelId: old, status: "dead" }),
				);
				expect(h.remote.destroys).toEqual([]);
				return;
			}
			if (outage === "until a same-ID restart is refused") {
				h.remote.rejectsSpawn = true;
				await expect(h.sm.restartChannel(old, h.window.id)).resolves.toBe(false);
				expect(h.remote.terminalCommands).toContainEqual({ type: "SPAWN", channelId: old });
			}
			expect(h.metaDal.getChannel(other)?.status).toBe("dead");
			writesAvailable = true;
			await vi.waitFor(() => expect(h.metaDal.getChannel(old)?.status).toBe("dead"), {
				timeout: 5000,
			});
			const endId = h.metaDal.getChannel(old)?.endId;
			expect(endId).toEqual(expect.any(String));
			await vi.waitFor(() =>
				expect(window.messages).toContainEqual(
					expect.objectContaining({
						type: "CHANNEL_STATE",
						channelId: old,
						status: "dead",
						endId,
					}),
				),
			);
			expect(h.metaDal.getChannel(fresh)?.status).toBe("live");
			expect(h.remote.destroys).toEqual([]);
		} finally {
			storage.mockRestore();
		}
	});

	it("does not adopt a purged channel after a lost Restart acknowledgement (#1262)", async () => {
		const h = await hubWith({ daemon: true, stored: false, os: "linux" });
		expect((await connected(h)).reachedThrough).toBe("stdio");
		const old = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!old) throw new Error("no stdio terminal");
		await leaveStdioDisconnected(h);
		await saveHostDaemonPreference(h, true);
		const read = h.ctx.metaDal.getChannel.bind(h.ctx.metaDal);
		const denied = vi.fn();
		const firstReadOfEnd = vi.spyOn(h.ctx.metaDal, "getChannel").mockImplementation((id) => {
			const row = read(id);
			if (id === old && row?.status === "dead" && denied.mock.calls.length === 0) {
				denied();
				throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
			}
			return row;
		});
		const window = await connectWindow(h);
		const fresh = await spawnFromWindow(h, generateId(), window);
		firstReadOfEnd.mockRestore();
		if (!fresh) throw new Error("daemon Open failed");
		expect(denied).toHaveBeenCalledOnce();
		expect(h.metaDal.getChannel(old)?.status).toBe("dead");
		h.remote.holdsSpawn = true;
		const restart = h.sm.restartChannel(old, window.clientId);
		await until("the daemon receives the replacement", () =>
			h.remote.terminalCommands.some((cmd) => cmd.type === "SPAWN" && cmd.channelId === old),
		);
		h.remote.held = [old, fresh];
		await expect(restart).resolves.toBe(false);
		h.remote.holdsSpawn = false;

		const api = Fastify({ logger: false });
		cleanups.push(() => api.close());
		registerChannelRoutes(api, h.metaDal, h.sm);
		const purged = await api.inject({ method: "DELETE", url: `/api/channels/${old}` });
		expect(purged.statusCode).toBe(200);
		expect(purged.json()).toEqual({ ok: true, purged: true });
		expect(h.metaDal.getChannel(old)).toBeUndefined();

		const reconnect = h.sm.reconnectHost(h.host.id, { clientId: window.clientId });
		if (reconnect.kind !== "connecting") throw new Error(reconnect.kind);
		await expect(reconnect.done).resolves.toBe(true);
		expect(h.ctx.channels.get(old)?.status).toBeUndefined();
		await until("the daemon drops the purged channel", () => h.remote.destroys.includes(old));
		expect(h.metaDal.getChannel(old)).toBeUndefined();
		expect(h.metaDal.getChannel(fresh)?.status).toBe("live");
	});

	it.each(["Quit", "shutdown"] as const)(
		"cancels a pending inventory end at %s (#1262)",
		async (boundary) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			const agent = await connected(h);
			const old = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (!old) throw new Error("no daemon terminal");
			const writeStatus = h.ctx.metaDal.updateChannelStatus.bind(h.ctx.metaDal);
			const storage = vi.spyOn(h.ctx.metaDal, "updateChannelStatus");
			let shutdown: Promise<void> | undefined;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				storage.mockImplementationOnce(() => {
					throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
				});
				const lifecycle = lifecycleOf(h);
				lifecycle.takeUpListed(h.host.id, agent, { states: [], askedAt: lifecycle.askingAgent() });
				expect(storage.mock.calls[0]?.slice(0, 2)).toEqual([old, "dead"]);
				expect(h.metaDal.getChannel(old)?.status).toBe("live");
				storage.mockImplementation(writeStatus);
				if (boundary === "Quit") h.sm.beginQuit();
				else shutdown = h.sm.shutdown();
				await vi.advanceTimersByTimeAsync(1500);
				expect(
					storage.mock.calls.filter(([id, status]) => id === old && status === "dead"),
				).toHaveLength(1);
			} finally {
				vi.useRealTimers();
				storage.mockRestore();
				await shutdown;
			}
		},
	);

	it.each(["inventory times out", "AUTH is refused"] as const)(
		"answers a WebSocket Open when automatic recovery fails because %s (#1233)",
		async (failure) => {
			const h = await hubWith({ daemon: true, stored: false, os: "linux" });
			expect((await connected(h)).reachedThrough).toBe("stdio");
			const original = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (original === null) throw new Error("no stdio terminal");
			h.remote.dropLinks();
			await until("the lost stdio link schedules recovery", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: true });
			h.remote.holdsList = true;
			await until("the automatic retry requests inventory", () => h.remote.listStream !== null);
			const window = await connectWindow(h);
			const inventory = vi.spyOn(lifecycleOf(h), "adoptionSettled");
			try {
				const requestId = generateId();
				const opening = spawnFromWindow(h, requestId, window);
				await until("Open waits for the daemon inventory", () => inventory.mock.calls.length > 0);
				if (failure === "AUTH is refused") {
					h.remote.refusesAuth = true;
					h.remote.releaseList();
				}
				await expect(opening).resolves.toBeNull();
				expect(inventory).toHaveBeenCalledWith(h.host.id);
				expect(
					window.messages.filter(
						(frame) => frame.type === "ERROR" && frame.requestId === requestId,
					),
				).toEqual([
					expect.objectContaining({
						type: "ERROR",
						code: failure === "AUTH is refused" ? "AGENT_REFUSED_HUB" : "SSH_CONNECT_FAILED",
						requestId,
					}),
				]);
				expect(h.remote.spawns).toBe(0);
			} finally {
				inventory.mockRestore();
			}
		},
	);

	it.each(["Connect", "Reconnect"] as const)(
		"leaves the held session disconnected when Disconnect immediately cancels %s (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h);

			const requester = { clientId: h.window.id };
			const outcome =
				action === "Connect"
					? h.sm.connectHost(h.host.id, requester)
					: h.sm.reconnectHost(h.host.id, requester);
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
			const heardAtDisconnect = h.heard.length;
			await expect(outcome.done).resolves.toBe(false);
			expect(h.heard.slice(heardAtDisconnect)).not.toContainEqual(
				expect.objectContaining({ type: "SESSION_STATE", sessionId }),
			);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
			expectSavedOutput(h, channelId, recordingId);

			await connected(h);
			expect(sessionOf(h)?.id).toBe(sessionId);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after early cancellation\r"));
			await until(
				"the original daemon terminal receives input",
				() => h.remote.inputs.length === 1,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo after early cancellation\r" }]);
			expect(h.remote.destroys).toEqual([]);
		},
	);

	it("refuses to recover an SSH daemon after the host becomes local during the key question (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
		h.remote.held = [channelId];
		const recordingId = await saveTerminalOutput(h, channelId);
		await expireAfterRejectedReconnect(h);
		h.metaDal.updateHostFingerprint(h.host.id, otherFingerprint(), routeOf(h, h.host));
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await until("the host-key question arrives", () =>
			h.heard.some((frame) => frame.type === "HOST_VERIFY"),
		);
		const prompt = h.heard.find(
			(frame): frame is HostVerifyMessage => frame.type === "HOST_VERIFY",
		);
		if (!prompt) throw new Error("no host-key question");

		const api = Fastify({ logger: false });
		cleanups.push(() => api.close());
		registerHostRoutes(api, h.metaDal, h.sm);
		expect(
			(
				await api.inject({
					method: "PUT",
					url: `/api/hosts/${h.host.id}`,
					payload: { type: "local", ssh_host: null, ssh_auth: null },
				})
			).statusCode,
		).toBe(200);
		const dialed = h.remote.connections;
		const local = mockLocalDaemon();
		try {
			await expect(spawnFromWindow(h, generateId())).resolves.toBeNull();
			expect((await h.restart(channelId)).statusCode).toBe(503);
			expect(local).not.toHaveBeenCalled();
		} finally {
			local.mockRestore();
		}
		h.sm.handleHostVerifyResponse(prompt.promptId, "trust_once", h.window.id);
		await expect(outcome.done).resolves.toBe(false);
		expect(h.remote.connections).toBe(dialed);
		expect(agentOf(h)).toBeUndefined();
		expect(h.metaDal.getSession(sessionId)?.status).toBe("disconnected");
		expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
		expectSavedOutput(h, channelId, recordingId);
	});

	it.each(["connect", "reconnect"] as const)(
		"reports a host edit during the passphrase prompt for %s (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h);
			h.metaDal.updateHost(h.host.id, { sshKeyPath: ENCRYPTED_KEY_PATH });
			const window = await connectWindow(h);

			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			registerHostConnectionRoutes(api, h.metaDal, h.sm);
			const url = `/api/hosts/${h.host.id}`;
			const response = await api.inject({
				method: "POST",
				url: `${url}/${action}`,
				payload: { client_id: window.clientId },
			});
			expect(response.statusCode).toBe(202);
			await until("the passphrase question arrives", () =>
				window.messages.some((frame) => frame.type === "AUTH_PROMPT"),
			);
			const prompt = window.messages.find(
				(frame): frame is AuthPromptMessage => frame.type === "AUTH_PROMPT",
			);
			if (prompt?.promptType !== "passphrase") throw new Error("no passphrase question");
			const edit = await api.inject({
				method: "PUT",
				url,
				payload: { type: "local", ssh_host: null, ssh_auth: null },
			});
			expect(edit.statusCode).toBe(200);
			window.socket.send(
				encodeMessage({
					type: "AUTH_PROMPT_RESPONSE",
					hostId: prompt.hostId,
					secret: "not-a-real-secret",
					promptId: prompt.promptId,
					deliveryEpoch: prompt.deliveryEpoch,
				}),
			);
			await until("the rejected connection settles", () => !h.ctx.acquisitions.has(h.host.id));
			expect(window.messages.filter((frame) => frame.type === "ERROR")).toEqual([
				expect.objectContaining({ type: "ERROR", code: "HOST_CHANGED", hostId: h.host.id }),
			]);
			expect(agentOf(h)).toBeUndefined();
			expect(h.metaDal.getSession(sessionId)?.status).toBe("disconnected");
			expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
			expectSavedOutput(h, channelId, recordingId);
			expect(h.remote.destroys).toEqual([]);
		},
	);

	it.each([
		"Open during automatic recovery",
		"Restart during automatic recovery",
		"Open after the deadline",
		"Restart after the deadline",
	] as const)(
		"refuses %s after the host becomes local during inventory (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			const automatic = action.endsWith("during automatic recovery");
			const restarting = action.startsWith("Restart");
			if (!automatic) await expireAfterRejectedReconnect(h);
			h.remote.holdsList = true;
			if (automatic) {
				h.remote.dropLinks();
				await until("the automatic retry requests inventory", () => h.remote.listStream !== null);
			}
			const window = restarting ? undefined : await connectWindow(h);
			const checkingInventory = automatic ? vi.spyOn(lifecycleOf(h), "adoptionSettled") : undefined;
			const requestId = generateId();
			const local = mockLocalDaemon();
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			registerHostRoutes(api, h.metaDal, h.sm);
			const url = `/api/hosts/${h.host.id}`;
			try {
				const refused = restarting
					? h.restart(channelId).then((response) => response.statusCode === 503)
					: spawnFromWindow(h, requestId, window).then((result) => result === null);
				try {
					if (checkingInventory !== undefined) {
						await until("the requested operation waits for inventory", () =>
							checkingInventory.mock.calls.some(([hostId]) => hostId === h.host.id),
						);
					} else {
						await until("an inventory is pending", () => h.remote.listStream !== null);
					}
					const edit = await api.inject({
						method: "PUT",
						url,
						payload: { type: "local", ssh_host: null, ssh_auth: null },
					});
					expect(edit.statusCode).toBe(200);
				} finally {
					h.remote.releaseList();
				}
				await expect(refused).resolves.toBe(true);
				if (action === "Open during automatic recovery") {
					expect(window?.messages).toContainEqual(
						expect.objectContaining({ type: "ERROR", code: "HOST_CHANGED", requestId }),
					);
				}
				expect(local).not.toHaveBeenCalled();
			} finally {
				checkingInventory?.mockRestore();
				local.mockRestore();
			}
			expect(h.remote.spawns).toBe(1);
			expect(h.remote.destroys).toEqual([]);
			expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
			expectSavedOutput(h, channelId, recordingId);
			expect(sessionOf(h)?.id).toBe(sessionId);
			h.remote.dropLinks();
			await until(
				"the lost SSH daemon leaves its session disconnected",
				() => agentOf(h) === undefined,
			);
			const restore = await api.inject({
				method: "PUT",
				url,
				payload: {
					type: "ssh",
					ssh_host: h.host.sshHost,
					ssh_auth: "key",
					ssh_key_path: CLIENT_KEY_PATH,
				},
			});
			expect(restore.statusCode).toBe(200);
			h.remote.holdsList = false;
			answerKeyQuestions(h, "trust_permanent");
			await connected(h);
			expect(sessionOf(h)?.id).toBe(sessionId);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo same process\r"));
			await until(
				"the original daemon terminal receives input",
				() => h.remote.inputs.length === 1,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo same process\r" }]);
			expect(h.remote.spawns).toBe(1);
			expect(h.remote.destroys).toEqual([]);
			expectSavedOutput(h, channelId, recordingId);
		},
	);

	it("clears the agent when Connect fails while announcing its adoption (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		const adopt = h.ctx.commits.adoptAgent.bind(h.ctx.commits);
		const unavailable = vi.spyOn(h.ctx.commits, "adoptAgent").mockImplementationOnce((...args) => {
			adopt(...args);
			throw new Error("SQLITE_IOERR");
		});
		try {
			const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			await expect(outcome.done).resolves.toBe(false);
			expect(h.ctx.agents.has(h.host.id)).toBe(false);
			expect(h.metaDal.getSession(sessionId)?.status).toBe("disconnected");
		} finally {
			unavailable.mockRestore();
		}
		await connected(h);
		expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
		expect(h.remote.destroys).toEqual([]);
	});

	it.each([
		["Connect", "reading SSH metadata"],
		["Attach", "reading SSH metadata"],
		["an automatic retry", "reading SSH metadata"],
		["Attach", "publishing its connection"],
		["an automatic retry", "publishing its connection"],
	] as const)(
		"keeps the session disconnected when %s fails while %s (#1233)",
		async (action, stage) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			if (action !== "an automatic retry") await expireAfterRejectedReconnect(h);
			const now = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now);
			h.remote.helloShells = ["bash"];
			let closed = 0;
			const fail = (): never => {
				closed = h.remote.disconnections;
				clock.mockReturnValue(now + 300_000);
				throw new Error("SQLITE_IOERR");
			};
			const adopt = h.ctx.commits.adoptAgent.bind(h.ctx.commits);
			const failure =
				stage === "publishing its connection"
					? vi.spyOn(h.ctx.commits, "adoptAgent").mockImplementationOnce((...args) => {
							adopt(...args);
							fail();
						})
					: vi.spyOn(h.ctx.metaDal, "updateHostDiscoveredShells").mockImplementationOnce(fail);
			try {
				const before = h.heard.length;
				if (action === "Connect") {
					const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
					if (outcome.kind !== "connecting") throw new Error(outcome.kind);
					await expect(outcome.done).resolves.toBe(false);
				} else if (action === "Attach") {
					await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
					expect(h.heard.slice(before)).toContainEqual(
						expect.objectContaining({ type: "ATTACH_OK", channelId, cached: true }),
					);
				} else {
					h.remote.dropLinks();
					await until(
						"the automatic retry reaches its deadline",
						() =>
							failure.mock.calls.length === 1 && !h.ctx.reconnectAbortControllers.has(h.host.id),
					);
					expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
				}
				expect(failure).toHaveBeenCalledTimes(1);
				await until("the failed SSH connection closes", () => h.remote.disconnections > closed);
				expect(h.heard.slice(before)).not.toContainEqual(
					expect.objectContaining({ type: "SESSION_STATE", sessionId, status: "active" }),
				);
				expect(h.metaDal.getSession(sessionId)?.status).toBe("disconnected");
				expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
				expect(h.ctx.agents.has(h.host.id)).toBe(false);
			} finally {
				clock.mockRestore();
				failure.mockRestore();
			}
		},
	);

	async function expireAfterRejectedReconnect(
		h: Harness,
		duringOutage?: () => void,
		failedAt = 300_000,
	): Promise<void> {
		const route = routeOf(h, h.host);
		h.ctx.metaDal.updateHostFingerprint(h.host.id, otherFingerprint(), route);
		const connections = h.remote.connections;
		const now = Date.now();
		let elapsed = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now + elapsed);
		try {
			h.remote.dropLinks();
			await until("the lost link schedules a reconnect", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			duringOutage?.();
			elapsed = failedAt;
			await until(
				"the reconnect dial fails and the hub stops trying",
				() =>
					h.remote.connections === connections + 1 &&
					!h.ctx.reconnectTimers.has(h.host.id) &&
					!h.ctx.reconnectAbortControllers.has(h.host.id),
			);
		} finally {
			clock.mockRestore();
			h.ctx.metaDal.updateHostFingerprint(h.host.id, HOST_FINGERPRINT, route);
		}
	}

	it.each([300_000, 300_001])(
		"takes up a daemon terminal after the failed retry at %d ms (#1233)",
		async (failedAt) => {
			const h = await hubWith({ daemon: true });
			const first = await connected(h);
			expect(first.usedRemoteDaemon).toBe(true);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			const unknown = generateId();
			const ended = generateId();
			h.remote.held = [channelId, unknown, ended];
			const id = sessionOf(h)?.id;
			if (id === undefined) throw new Error("no session");
			h.metaDal.createChannel({ id: ended, sessionId: id, shell: "bash", status: "dead" });
			h.sm.recorder.startAutomatic({
				channelId,
				hostId: h.host.id,
				hostLabel: h.host.label,
				cols: 80,
				rows: 24,
			});
			const recordingId = h.sm.recordingIdOf(channelId);
			if (recordingId === null) throw new Error("no recording");
			if (!h.remote.lastDaemonStream) throw new Error("no daemon link");
			h.remote.lastDaemonStream.write(
				Buffer.from(
					encodeFrame({
						type: "OUTPUT",
						channelId,
						seq: 1,
						ts: "",
						data: Buffer.from("before the outage"),
					}),
				),
			);
			await until(
				"the original output reaches the recording",
				() => h.sm.recorder.exportPart(recordingId)?.body.includes("before the outage") === true,
			);

			await expireAfterRejectedReconnect(h, undefined, failedAt);
			const statusAtDeadline = h.ctx.metaDal.getChannel(channelId)?.status;
			const sessionAtDeadline = sessionStates(h).at(-1)?.status;
			expect(h.ctx.metaDal.getSession(id)?.status).toBe("disconnected");
			expect(h.sm.recordingIdOf(channelId)).toBe(recordingId);
			expect(h.sm.recorder.exportPart(recordingId)?.body).toContain("before the outage");
			expect(h.heard).not.toContainEqual(
				expect.objectContaining({ type: "CHANNEL_STATE", channelId, status: "dead" }),
			);
			await connected(h);
			await until("the daemon receives orphan cleanup", () => h.remote.destroys.length >= 2);
			expect(
				[...h.remote.destroys].sort(),
				`channel status at reconnect deadline: ${statusAtDeadline}`,
			).toEqual([unknown, ended].sort());
			expect(statusAtDeadline).toBe("live");
			expect(sessionAtDeadline).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(h.remote.spawns).toBe(1);
			h.remote.echoHeldInput = true;
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo still here\r"));
			await until(
				"the resumed terminal's output reaches the original recording",
				() => h.sm.recorder.exportPart(recordingId)?.body.includes("echo still here") === true,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo still here\r" }]);
			expect(h.sm.recordingIdOf(channelId)).toBe(recordingId);
		},
	);

	it.each(["explicitly No", "a daemon fallback"] as const)(
		"ends a stdio terminal at the automatic reconnect deadline with %s (#1233)",
		async (mode) => {
			const fallback = mode === "a daemon fallback";
			const h = await hubWith({ daemon: fallback, os: fallback ? "windows" : "linux" });
			if (fallback) {
				h.remote.daemonSocket = "silent";
				h.remote.detach = "breakaway-refused";
			}
			const first = await connected(h);
			expect(first.reachedThrough).toBe("stdio");
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");

			await expireAfterRejectedReconnect(h);

			expect(sessionStates(h).at(-1)?.status).toBe("closed");
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("dead");
		},
	);

	it.each(["Connect", "Reconnect", "New terminal"] as const)(
		"%s reaches the original daemon after the saved setting changes to No (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h, () => {
				h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			});
			expectSavedOutput(h, channelId, recordingId);
			const before = startingCommands(h);
			const deployCount = deployMock.mock.calls.length;
			const updates = vi.spyOn(h.ctx.metaDal, "updateHost");

			try {
				if (action === "New terminal") {
					await expect(spawnFromWindow(h, generateId())).resolves.not.toBeNull();
				} else {
					const outcome =
						action === "Connect" ? h.sm.connectHost(h.host.id) : h.sm.reconnectHost(h.host.id);
					if (outcome.kind !== "connecting") throw new Error(outcome.kind);
					expect(outcome.ended).toBe(0);
					await expect(outcome.done).resolves.toBe(true);
				}

				expect(agentOf(h)?.usedRemoteDaemon).toBe(true);
				expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
				expect(h.ctx.channels.get(channelId)?.status).toBe("live");
				expect(h.remote.destroys).toEqual([]);
				expect(h.remote.spawns).toBe(action === "New terminal" ? 2 : 1);
				expect(startingCommands(h)).toEqual(before);
				expect(deployMock.mock.calls).toHaveLength(deployCount);
				expect(updates.mock.calls.filter(([, update]) => "sshRemoteDaemon" in update)).toEqual([]);
			} finally {
				updates.mockRestore();
			}
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo same process\r"));
			await until(
				"the original daemon terminal receives input",
				() => h.remote.inputs.length === 1,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo same process\r" }]);
		},
	);

	it.each(["connect", "reconnect"] as const)(
		"recovers from confirmed Linux daemon absence through %s and keeps the old panel (#1282)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const original = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (original === null) throw new Error("no original terminal");
			h.remote.held = [original];
			const recordingId = await saveTerminalOutput(h, original);
			await expireAfterRejectedReconnect(h);
			h.remote.held = [];
			h.remote.daemonSocket = "silent";
			h.remote.recoveryRelayExit = 3;
			expect((await h.hostAction(action)).statusCode).toBe(202);
			await until(
				"the old panel is ended and the replacement published",
				() => agentOf(h) !== undefined && h.metaDal.getChannel(original)?.status === "dead",
				4_000,
			);
			expect(h.metaDal.getChannel(original)?.endReason).toBe("ssh_daemon_lost");
			expectSavedOutput(h, original, recordingId, false);
			expect(h.remote.daemonLaunches).toBe(1);
			expect(h.remote.destroys).toEqual([]);
			expect(h.remote.spawns).toBe(1);
			expect(agentOf(h)?.remoteDaemonPaths?.socket).toMatch(/\/r-AbC123\/agent\.sock$/);
			expect(startingCommands(h)).toContainEqual(
				expect.stringContaining(
					"/home/pi/.local/state/lasterm/r-AbC123/lasterm-agent --daemon --socket /home/pi/.local/state/lasterm/r-AbC123/agent.sock",
				),
			);
			const fresh = await spawnFromWindow(h, generateId());
			expect(fresh).not.toBeNull();
			expect(fresh).not.toBe(original);
			expect(h.remote.spawns).toBe(2);
			if (action === "reconnect" && fresh !== null) {
				h.remote.held = [fresh];
				await expireAfterRejectedReconnect(h);
				await saveHostDaemonPreference(h, false);
				await h.sm.startup();
				expect(h.metaDal.getChannel(fresh)?.status).toBe("orphan");
				await expect(spawnFromWindow(h, generateId())).resolves.not.toBeNull();
				expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
					"/home/pi/.local/state/lasterm/r-AbC123/agent.sock",
				);
				expect(h.metaDal.getChannel(fresh)?.status).toBe("live");
				expect(h.remote.daemonLaunches).toBe(1);
				const sessionId = sessionOf(h)?.id;
				if (sessionId === undefined) throw new Error("no recovered session");
				await expect(h.sm.closeSession(sessionId)).resolves.toBe("closed");
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toBeUndefined();
			}
		},
	);

	it("reconnects through a private short path when the default recovery socket would exceed 100 bytes (#1282)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.stateDir = `/home/${"a".repeat(70)}/lasterm`;
		await connected(h);
		const original = await spawnFromWindow(h, generateId());
		if (original === null) throw new Error("no original terminal");
		await expireAfterRejectedReconnect(h);
		h.remote.daemonSocket = "silent";
		h.remote.recoveryRelayExit = 3;
		expect((await h.hostAction("reconnect")).statusCode).toBe(202);
		await until("the recovery attempt has settled", () => !h.ctx.acquisitions.has(h.host.id));
		expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe("/tmp/lasterm-release-r-AbC123/agent.sock");
		expect(h.metaDal.getChannel(original)?.endReason).toBe("ssh_daemon_lost");
	});

	it("resumes a pre-upgrade Dev terminal after a hub restart without starting on the shared socket (#1282)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const existing = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!existing) throw new Error("no existing terminal");
		h.remote.held = [existing];
		h.remote.answerHeldAttach = true;
		await expireAfterRejectedReconnect(h);
		h.metaDal.sessions.forgetSshDaemonEndpoint(h.host.id);
		await h.sm.startup();
		vi.stubEnv("LASTERM_CHANNEL", "dev");
		try {
			await expect(h.sm.handleAttach(h.window.id, existing)).resolves.toBe(true);
			expect(h.heard).toContainEqual(
				expect.objectContaining({ type: "ATTACH_OK", channelId: existing, cached: false }),
			);
			expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
				"/home/pi/.local/state/lasterm/agent.sock",
			);
			expect(h.remote.daemonLaunches).toBe(0);
			expect(await spawnFromWindow(h, generateId())).toBeNull();
			expect((await h.restart(existing)).statusCode).toBe(409);
			expect(h.remote.spawns).toBe(1);
			expect(h.remote.destroys).toEqual([]);
			const stream = h.remote.lastDaemonStream;
			if (stream === null) throw new Error("no legacy connection");
			h.remote.held = [];
			stream.write(
				Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: existing, exitCode: 0 })),
			);
			await until(
				"the last legacy terminal has exited",
				() => h.metaDal.getChannel(existing)?.status === "dead",
			);
			expect((await h.restart(existing)).statusCode).toBe(200);
			expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
				"/home/pi/.local/state/lasterm-dev/agent.sock",
			);
			expect(h.remote.spawns).toBe(2);
			expect(h.remote.destroys).toEqual([]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it.each([
		["running", "/home/pi/.local/state/lasterm-dev/r-AbC123/agent.sock", 0, 1],
		["silent", "/home/pi/.local/state/lasterm-dev/agent.sock", 1, 2],
		["unknown", null, 0, 1],
	] as const)(
		"handles New terminal after startup when the recovery socket is %s (#1282)",
		async (state, socket, launches, dials) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const first = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
			if (!first) throw new Error("no endpoint was stored");
			await expireAfterRejectedReconnect(h);
			const recovery = {
				...first,
				channel: "dev" as const,
				dir: "/home/pi/.local/state/lasterm-dev/r-AbC123",
				recovering: 2 as const,
			};
			h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, recovery);
			await h.sm.startup();
			h.remote.daemonSocket = state;
			// The relay can report absence even when the direct socket probe is inconclusive.
			const relaySha = "c".repeat(64);
			h.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
			h.metaDal.updateHostAgentSha256(h.host.id, relaySha);
			h.remote.installedAgentSha = relaySha;
			const connections = h.remote.connections;
			const deploys = deployMock.mock.calls.length;
			const before = h.remote.execs.length;
			vi.stubEnv("LASTERM_CHANNEL", "dev");
			try {
				const window = await connectWindow(h);
				const requestId = generateId();
				const channelId = await spawnFromWindow(h, requestId, window);
				if (socket === null) {
					expect(channelId).toBeNull();
					expect(window.messages).toContainEqual(
						expect.objectContaining({ type: "ERROR", requestId, code: "NO_AGENT_RUNNING" }),
					);
					expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toEqual(recovery);
				} else {
					expect(channelId).not.toBeNull();
					expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(socket);
					expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)?.recovering).toBe(
						state === "running" ? 2 : 0,
					);
				}
				if (state !== "running") {
					expect(
						h.remote.execs.slice(before).find((cmd) => cmd.includes("/proc/net/unix")),
					).toContain("/home/pi/.local/state/lasterm-dev/r-AbC123/agent.sock");
				}
				expect(h.remote.daemonLaunches).toBe(launches);
				expect(h.remote.connections).toBe(connections + dials);
				expect(deployMock.mock.calls).toHaveLength(deploys + launches);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("does not recover when the Linux relay reports absence without the required status (#1282)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no original terminal");
		const recordingId = await saveTerminalOutput(h, channelId);
		await expireAfterRejectedReconnect(h);
		h.remote.daemonSocket = "silent";
		h.remote.recoveryRelayExit = 1;
		expect((await h.hostAction("reconnect")).statusCode).toBe(202);
		await until("the relay's incomplete proof was refused", () =>
			errorsHeard(h).some(
				(error) =>
					error.message?.includes("the relay did not confirm the daemon's absence") === true,
			),
		);
		expect(h.remote.daemonLaunches).toBe(0);
		expect(h.remote.destroys).toEqual([]);
		expect(h.metaDal.getChannel(channelId)).toMatchObject({ status: "live" });
		expectSavedOutput(h, channelId, recordingId);
	});

	it("keeps history when a pre-upgrade pane has no established account and endpoint (#1282)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!channelId) throw new Error("no old terminal");
		await saveTerminalOutput(h, channelId);
		await expireAfterRejectedReconnect(h);
		h.metaDal.sessions.forgetSshDaemonEndpoint(h.host.id);
		h.metaDal.updateHost(h.host.id, { sshUser: "other-account" });
		await h.sm.startup();
		h.remote.daemonSocket = "silent";
		h.remote.recoveryRelayExit = 3;
		expect((await h.hostAction("connect")).statusCode).toBe(202);
		await until("the unbound old daemon is left alone", () =>
			errorsHeard(h).some((error) => error.code === "NO_AGENT_RUNNING"),
		);
		expect(h.metaDal.getChannel(channelId)).toMatchObject({ status: "orphan" });
		expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toBeUndefined();
		expect(h.remote.daemonLaunches).toBe(0);
		expect(h.remote.destroys).toEqual([]);
	});

	it.each([
		{ entry: "terminal banner", action: "connect", resume: true, outcome: "cancel" },
		{ entry: "terminal banner", action: "connect", resume: true, outcome: "accept" },
		{ entry: "Files Browser", action: "connect", resume: false, outcome: "accept" },
		{ entry: "host menu", action: "reconnect", resume: false, outcome: "initiator closes" },
		{ entry: "host menu", action: "reconnect", resume: false, outcome: "relay accepts" },
		{
			entry: "host menu",
			action: "reconnect",
			resume: false,
			outcome: "relay cannot prove absence",
		},
		{ entry: "host menu", action: "reconnect", resume: false, outcome: "predecessor returns" },
		{ entry: "host menu", action: "reconnect", resume: false, outcome: "interrupted" },
	] as const)(
		"handles legacy SSH recovery from the $entry when the outcome is $outcome (#1285)",
		async ({ action, resume, outcome }) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			h.metaDal.updateHost(h.host.id, { sshUser: "migration-user" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (!channelId) throw new Error("no old terminal");
			const recordingId = await saveTerminalOutput(h, channelId);
			const secondId = outcome === "interrupted" ? await spawnFromWindow(h, generateId()) : null;
			await expireAfterRejectedReconnect(h);
			h.metaDal.sessions.forgetSshDaemonEndpoint(h.host.id);
			await h.sm.startup();
			h.remote.daemonSocket = "silent";
			h.remote.recoveryRelayExit = 3;
			const usesRelay = outcome === "relay accepts" || outcome === "relay cannot prove absence";
			if (usesRelay) {
				const installedSha = "c".repeat(64);
				h.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
				h.metaDal.updateHostAgentSha256(h.host.id, installedSha);
				h.remote.installedAgentSha = installedSha;
				h.remote.refuseStreamLocal = true;
				h.remote.daemonSocket = "unknown";
				if (outcome === "relay cannot prove absence") h.remote.recoveryRelayExit = 1;
			}

			const token = "38".repeat(32);
			const api = Fastify({ logger: false });
			cleanups.push(() => api.close());
			upsertPrimaryToken(h.dbManager.meta, token);
			api.decorate("security", discardingSecurityLog());
			api.decorateRequest("authTokenId", null);
			const check = createRestBearerCheck({
				store: h.dbManager.meta,
				primaryToken: token,
				log: api.log,
				security: null,
			});
			api.addHook("onRequest", async (request, reply) => {
				if (request.url === "/ws") return;
				const result = check(request);
				if (!result.ok) await reply.code(result.status).send(result);
			});
			await api.register(websocket);
			const ws = await registerWsRoutes(api, h.sm, token, h.dbManager.meta);
			registerHostConnectionRoutes(api, h.metaDal, h.sm, undefined, ws.clientToken);
			await api.ready();
			const socket = await api.injectWS("/ws", { socket: { remoteAddress: "127.0.0.1" } } as never);
			cleanups.push(() => socket.terminate());
			const messages: ProtocolMessage[] = [];
			socket.on("message", (data: Buffer) => messages.push(decodeMessage(new Uint8Array(data))));
			socket.send(encodeMessage({ type: "AUTH", token }));
			await until("the migration window authenticated", () =>
				messages.some((m) => m.type === "AUTH_OK"),
			);
			const auth = messages.find((m) => m.type === "AUTH_OK");
			if (auth?.type !== "AUTH_OK") throw new Error("no authenticated client id");
			const request = (bearer = token) =>
				api.inject({
					method: "POST",
					url: `/api/hosts/${h.host.id}/${action}`,
					headers: { authorization: `Bearer ${bearer}` },
					payload: {
						client_id: auth.clientId,
						...(resume && { resume_terminal: true }),
					},
				});
			if (outcome === "cancel") {
				const foreign = createToken(h.dbManager.meta, {
					label: "Other credential",
					expiresAt: null,
				});
				expect((await request(foreign.token)).statusCode).toBe(202);
				await until(
					"the foreign request could not claim the migration window",
					() => !h.ctx.acquisitions.has(h.host.id),
				);
				expect(messages).toContainEqual(
					expect.objectContaining({ type: "ERROR", code: "NO_AGENT_RUNNING" }),
				);
				expect(messages).not.toContainEqual(
					expect.objectContaining({ type: "SSH_DAEMON_MIGRATION_CONFIRM" }),
				);
				messages.length = 0;
			}
			expect((await request()).statusCode).toBe(202);
			await until("the migration offer or the old refusal arrived", () =>
				messages.some(
					(m) => String(m.type) === "SSH_DAEMON_MIGRATION_CONFIRM" || m.type === "ERROR",
				),
			);
			if (outcome === "relay cannot prove absence") {
				expect(messages).not.toContainEqual(
					expect.objectContaining({ type: "SSH_DAEMON_MIGRATION_CONFIRM" }),
				);
				await until("the incomplete relay attempt ended", () => !h.ctx.acquisitions.has(h.host.id));
				expect(messages).toContainEqual(
					expect.objectContaining({
						type: "ERROR",
						message: expect.stringContaining("the relay did not confirm the daemon's absence"),
					}),
				);
				expect(h.remote.daemonLaunches).toBe(0);
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toBeUndefined();
				expectSavedOutput(h, channelId, recordingId);
				return;
			}
			expect(messages).toContainEqual(
				expect.objectContaining({ type: "SSH_DAEMON_MIGRATION_CONFIRM", hostId: h.host.id }),
			);
			expect(h.remote.daemonLaunches).toBe(0);
			expect(h.remote.daemonStops).toBe(0);
			expect(h.remote.destroys).toEqual([]);
			expectSavedOutput(h, channelId, recordingId);
			const offer = messages.find((m) => m.type === "SSH_DAEMON_MIGRATION_CONFIRM");
			if (offer?.type !== "SSH_DAEMON_MIGRATION_CONFIRM") throw new Error("no migration offer");
			expect(offer.destination).toBe(`migration-user@127.0.0.1:${h.remote.port}`);
			const respond = (accept: boolean, deliveryEpoch = offer.deliveryEpoch) =>
				socket.send(
					encodeMessage({
						type: "SSH_DAEMON_MIGRATION_RESPONSE",
						promptId: offer.promptId,
						deliveryEpoch,
						accept,
					}),
				);
			respond(true, offer.deliveryEpoch + 1);
			socket.send(
				encodeMessage({
					type: "AGENT_BINARY_VERIFY_RESPONSE",
					promptId: offer.promptId,
					action: "trust_permanent",
				}),
			);
			socket.send(encodeMessage({ type: "PING" }));
			await until("the hub handled the stale and wrong-kind responses", () =>
				messages.some((m) => m.type === "PONG"),
			);
			expect(h.remote.daemonLaunches).toBe(0);

			if (outcome === "cancel") {
				respond(false);
				await until("Cancel settled", () => !h.ctx.acquisitions.has(h.host.id));
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toBeUndefined();
				expectSavedOutput(h, channelId, recordingId);
				expect(h.remote.daemonLaunches).toBe(0);
				return;
			}

			if (outcome === "initiator closes") {
				const follower = h.sm.connectHost(h.host.id, { clientId: h.window.id });
				if (follower.kind !== "connecting") throw new Error(follower.kind);
				await until("the other window joined the acquisition", () =>
					[...(h.ctx.acquisitions.get(h.host.id)?.leases ?? [])].some(
						(lease) => lease.clientId === h.window.id,
					),
				);
				socket.terminate();
				await expect(follower.done).resolves.toBe(false);
				await until(
					"the closed window's migration settled",
					() => !h.ctx.acquisitions.has(h.host.id),
				);
				expect(h.ctx.clients.has(h.window.id)).toBe(true);
				expect(h.heard).not.toContainEqual(
					expect.objectContaining({ type: "SSH_DAEMON_MIGRATION_CONFIRM" }),
				);
				expect(h.remote.daemonLaunches).toBe(0);
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toBeUndefined();
				expectSavedOutput(h, channelId, recordingId);
				return;
			}

			if (outcome === "predecessor returns") {
				h.remote.daemonSocket = "running";
				h.remote.onlyDaemonSocket = "/home/pi/.local/state/lasterm/agent.sock";
				h.remote.held = [channelId];
				respond(true);
				await until(
					"the returning predecessor was adopted",
					() => !h.ctx.acquisitions.has(h.host.id),
				);
				expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
					"/home/pi/.local/state/lasterm/agent.sock",
				);
				expect(h.remote.daemonLaunches).toBe(0);
				expect(h.metaDal.getChannel(channelId)?.endReason).toBeUndefined();
				expectSavedOutput(h, channelId, recordingId);
				return;
			}

			const reservedDir = "/home/pi/.local/state/lasterm/r-AbC123";
			if (outcome === "accept" || outcome === "relay accepts") {
				const socketOpens = h.remote.socketOpens;
				h.remote.onlyDaemonSocket = `${reservedDir}/agent.sock`;
				const before = h.remote.execs.length;
				respond(true);
				await until("the private listener was adopted", () => !h.ctx.acquisitions.has(h.host.id));
				expect(h.remote.daemonLaunches).toBe(1);
				expect(h.remote.execs.slice(before).find((cmd) => cmd.includes("--daemon"))).toContain(
					`${reservedDir}/agent.sock`,
				);
				expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(`${reservedDir}/agent.sock`);
				if (usesRelay) {
					expect(agentOf(h)?.reachedThrough).toBe("relay");
					expect(h.remote.socketOpens).toBe(socketOpens);
					expect(h.remote.execs.slice(before)).toEqual(
						expect.arrayContaining([
							expect.stringContaining(
								`${reservedDir}/lasterm-agent --attach --socket ${reservedDir}/agent.sock`,
							),
						]),
					);
				}
				expect(h.metaDal.getChannel(channelId)?.endReason).toBe("ssh_daemon_detached");
				expectSavedOutput(h, channelId, recordingId, false);
				const requestId = generateId();
				const newId = await spawnFromWindow(h, requestId);
				expect(newId).not.toBeNull();
				expect(newId).not.toBe(channelId);
				expect(h.heard).toContainEqual(
					expect.objectContaining({ type: "SPAWN_OK", channelId: newId, requestId }),
				);
				expect(h.remote.spawns).toBe(2);
				return;
			}

			h.remote.dropsOnLaunch = true;
			respond(true);
			await until("the interrupted launch settled", () => !h.ctx.acquisitions.has(h.host.id));
			expect(h.remote.daemonLaunches).toBe(1);
			const pending = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
			const unconfirmed = expect.objectContaining({
				type: "ERROR",
				hostId: h.host.id,
				message:
					"The requested Lasterm agent launch is still unconfirmed. Reconnect will check the same agent.",
			});
			await until("the interrupted launch was reported as unconfirmed", () =>
				messages.some((message) => unconfirmed.asymmetricMatch(message)),
			);
			expect(pending).toMatchObject({ migrationState: "pending", recovering: 1, dir: reservedDir });
			if (!pending) throw new Error("no recorded migration");
			h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, { ...pending, launchDeadline: 1 });
			await h.sm.startup();
			h.remote.dropsOnLaunch = false;
			h.remote.recoveryRelayExit = 3;
			h.remote.daemonSocket = "running";
			h.remote.onlyDaemonSocket = "/home/pi/.local/state/lasterm/agent.sock";
			const beforeProbe = h.remote.execs.length;
			messages.length = 0;
			expect((await request()).statusCode).toBe(202);
			await until(
				"Reconnect finished checking the still-silent reservation",
				() => !h.ctx.acquisitions.has(h.host.id),
			);
			expect(h.remote.daemonLaunches).toBe(1);
			const probes = h.remote.execs
				.slice(beforeProbe)
				.filter((cmd) => cmd.includes("--attach") || cmd.includes("/proc/net/unix"));
			expect(probes.length).toBeGreaterThan(0);
			expect(probes.every((cmd) => cmd.includes(`${reservedDir}/agent.sock`))).toBe(true);
			await until("the silent reservation was reported as unconfirmed", () =>
				messages.some((message) => unconfirmed.asymmetricMatch(message)),
			);
			expect(agentOf(h)).toBeUndefined();
			expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toMatchObject({
				migrationState: "pending",
				dir: reservedDir,
			});
			expectSavedOutput(h, channelId, recordingId);

			h.remote.onlyDaemonSocket = `${reservedDir}/agent.sock`;
			if (secondId === null) throw new Error("no second saved pane");
			const setStatus = h.ctx.metaDal.updateChannelStatus.bind(h.ctx.metaDal);
			let archived = 0;
			const failSecondWrite = vi
				.spyOn(h.ctx.metaDal, "updateChannelStatus")
				.mockImplementation((...args) => {
					if (args[3] === "ssh_daemon_detached" && ++archived === 2)
						throw new Error("second pane write failed");
					setStatus(...args);
				});
			try {
				messages.length = 0;
				expect((await request()).statusCode).toBe(202);
				await until(
					"Reconnect could not publish an incomplete history",
					() => !h.ctx.acquisitions.has(h.host.id),
				);
				expect(archived).toBe(2);
				expect(messages).not.toContainEqual(
					expect.objectContaining({ type: "SESSION_STATE", hostId: h.host.id, status: "active" }),
				);
				await until("the unsuccessful inventory was reported as unconfirmed", () =>
					messages.some((message) => unconfirmed.asymmetricMatch(message)),
				);
				expect(agentOf(h)).toBeUndefined();
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toMatchObject({
					migrationState: "pending",
				});
				for (const savedId of [channelId, secondId]) {
					expect(h.metaDal.getChannel(savedId)?.endReason).toBeUndefined();
					expect(messages).not.toContainEqual(
						expect.objectContaining({
							type: "CHANNEL_STATE",
							channelId: savedId,
							endReason: "ssh_daemon_detached",
						}),
					);
				}
			} finally {
				failSecondWrite.mockRestore();
			}
			const originals = [channelId, secondId].map((id) => h.metaDal.getChannel(id));
			expect(originals.every((channel) => channel !== undefined)).toBe(true);
			const sessions = h.ctx.metaDal.sessions;
			const reservation = sessions.sshDaemonEndpoint(h.host.id);
			const saveEndpoint = sessions.saveSshDaemonEndpoint.bind(sessions);
			const failFinalBinding = vi
				.spyOn(sessions, "saveSshDaemonEndpoint")
				.mockImplementation((id, endpoint) => {
					if (endpoint.migrationState === "completed") throw new Error("binding write failed");
					saveEndpoint(id, endpoint);
				});
			try {
				messages.length = 0;
				expect((await request()).statusCode).toBe(202);
				await until("the binding write failure was reported as unconfirmed", () =>
					messages.some((message) => unconfirmed.asymmetricMatch(message)),
				);
				await until("the failed binding write settled", () => !h.ctx.acquisitions.has(h.host.id));
				expect(failFinalBinding).toHaveBeenCalledWith(
					h.host.id,
					expect.objectContaining({ migrationState: "completed", dir: reservedDir }),
				);
				expect([channelId, secondId].map((id) => h.metaDal.getChannel(id))).toEqual(originals);
				expect(sessions.sshDaemonEndpoint(h.host.id)).toEqual(reservation);
				expect(messages).not.toContainEqual(
					expect.objectContaining({ type: "SESSION_STATE", hostId: h.host.id, status: "active" }),
				);
				for (const savedId of [channelId, secondId]) {
					expect(messages).not.toContainEqual(
						expect.objectContaining({
							type: "CHANNEL_STATE",
							channelId: savedId,
							endReason: "ssh_daemon_detached",
						}),
					);
				}
			} finally {
				failFinalBinding.mockRestore();
			}
			expect((await request()).statusCode).toBe(202);
			await until(
				"Reconnect adopted the originally reserved socket",
				() => !h.ctx.acquisitions.has(h.host.id),
			);
			expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(`${reservedDir}/agent.sock`);
			expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toMatchObject({
				migrationState: "completed",
			});
			expect(h.remote.daemonLaunches).toBe(1);
			expect(h.remote.daemonStops).toBe(0);
			expect(h.remote.destroys).toEqual([]);
			expect(h.metaDal.getChannel(channelId)).toMatchObject({
				status: "dead",
				endReason: "ssh_daemon_detached",
			});
			expectSavedOutput(h, channelId, recordingId, false);
			expect(h.sm.getStateSnapshot().channels).toContainEqual(
				expect.objectContaining({
					channelId,
					status: "dead",
					endReason: "ssh_daemon_detached",
				}),
			);
			const requestId = generateId();
			expect(
				await h.sm.handleSpawn(h.window.id, {
					type: "SPAWN",
					hostId: h.host.id,
					reuseChannelId: channelId,
					requestId,
				}),
			).toBeNull();
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({ code: "CHANNEL_NOT_REUSABLE", channelId, requestId }),
			);
			const fresh = await spawnFromWindow(h, generateId());
			if (fresh === null) throw new Error("a fresh terminal could not be opened");
			expect(fresh).not.toBe(channelId);
			expect(h.ctx.channels.get(fresh)?.status).toBe("live");
		},
	);

	it("resumes a pending SSH migration after reopening the hub's on-disk profile (#1285)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const original = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
		if (!original) throw new Error("no endpoint was stored");
		await expect(h.sm.closeSession(original.sessionId)).resolves.toBe("closed");

		const directory = makeTempDir("lasterm-pending-migration-restart-");
		cleanups.push(() => removeTempDir(directory));
		const firstDb = openDatabases(directory);
		const firstHub = new SessionManager(firstDb);
		const firstDal = new MetaDAL(firstDb.meta);
		const host = firstDal.createHost({
			type: "ssh",
			label: "migration target",
			sshHost: "127.0.0.1",
			sshPort: h.remote.port,
			sshUser: original.username,
			sshAuth: "key",
			sshKeyPath: CLIENT_KEY_PATH,
			sshRemoteDaemon: true,
			os: "linux",
			arch: "x64",
		});
		const sessionId = generateId();
		const oldPane = generateId();
		const reservedDir = "/home/pi/.local/state/lasterm/r-AbC123";
		const reservation = {
			...original,
			sessionId,
			route: sshDaemonRoute(firstDal, host),
			dir: reservedDir,
			recovering: 1 as const,
			migrationState: "pending" as const,
			launchDeadline: 1,
			binarySha256: "a".repeat(64),
		};
		try {
			firstDal.createSession({ id: sessionId, hostId: host.id, status: "disconnected" });
			firstDal.createChannel({ id: oldPane, sessionId, status: "orphan" });
			firstDal.updateHostFingerprint(
				host.id,
				original.fingerprint,
				targetRoute(host, (id) => sshAddress(firstDal.getHost(id))),
			);
			firstDal.sessions.saveSshDaemonEndpoint(host.id, reservation);
			await firstHub.startup();
		} finally {
			firstHub.beginQuit();
			await firstHub.shutdown();
			firstDb.close();
		}

		const secondDb = openDatabases(directory);
		const secondHub = new SessionManager(secondDb);
		cleanups.push(async () => {
			secondHub.beginQuit();
			await secondHub.shutdown();
			secondDb.close();
		});
		const secondDal = new MetaDAL(secondDb.meta);
		const heard: ProtocolMessage[] = [];
		secondHub.addClient({
			id: "after-restart",
			send: (msg) => heard.push(msg),
			attachedChannels: new Set(),
		});
		await secondHub.startup();
		expect(secondDal.sessions.sshDaemonEndpoint(host.id)).toEqual(reservation);
		h.remote.onlyDaemonSocket = "/home/pi/.local/state/lasterm/agent.sock";
		h.remote.recoveryRelayExit = 3;
		const before = h.remote.socketAttempts.length;
		const reconnect = () => {
			const outcome = secondHub.reconnectHost(host.id, {
				clientId: "after-restart",
				recoverDaemon: true,
			});
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			return outcome.done;
		};

		await expect(reconnect()).resolves.toBe(false);
		expect(secondDal.sessions.sshDaemonEndpoint(host.id)).toEqual(reservation);
		expect(heard).toContainEqual(
			expect.objectContaining({
				type: "ERROR",
				message: expect.stringContaining("still unconfirmed"),
			}),
		);
		const reservedSocket = `${reservedDir}/agent.sock`;
		h.remote.onlyDaemonSocket = reservedSocket;
		await expect(reconnect()).resolves.toBe(true);
		expect(h.remote.socketAttempts.slice(before)).toEqual([reservedSocket, reservedSocket]);
		expect(h.remote.daemonLaunches).toBe(0);
		expect(secondDal.sessions.sshDaemonEndpoint(host.id)).toMatchObject({
			dir: reservedDir,
			migrationState: "completed",
		});
		expect(secondDal.getChannel(oldPane)?.endReason).toBe("ssh_daemon_detached");
	});

	it("allows stdio with the daemon disabled while preserving a pending launch (#1285)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const first = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
		if (!first) throw new Error("no endpoint was stored");
		const pending = {
			...first,
			dir: "/home/pi/.local/state/lasterm/r-AbC123",
			recovering: 1 as const,
			migrationState: "pending" as const,
		};
		h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, pending);
		await expect(h.sm.closeSession(first.sessionId)).resolves.toBe("closed");
		h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });

		expect(await spawnFromWindow(h, generateId())).not.toBeNull();
		expect(agentOf(h)?.usedRemoteDaemon).toBe(false);
		expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toEqual(pending);
		expect(h.remote.daemonLaunches).toBe(0);

		const stdioSession = h.ctx.sessions.get(h.host.id);
		if (!stdioSession) throw new Error("no stdio session");
		await expect(h.sm.closeSession(stdioSession.id, { force: true })).resolves.toBe("closed");
		h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: true });
		h.remote.onlyDaemonSocket = `${pending.dir}/agent.sock`;
		expect((await h.hostAction("reconnect")).statusCode).toBe(202);
		await until("Reconnect checked the reservation", () => !h.ctx.acquisitions.has(h.host.id));
		expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(`${pending.dir}/agent.sock`);
		expect(h.remote.daemonLaunches).toBe(0);
	});

	it.each(["pending", "completed"] as const)(
		"keeps the %s private endpoint when asked to adopt a running agent (#1285)",
		async (migrationState) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const first = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
			if (!first) throw new Error("no endpoint was stored");
			const privateEndpoint = {
				...first,
				dir: "/home/pi/.local/state/lasterm/r-AbC123",
				recovering: migrationState === "pending" ? (1 as const) : (2 as const),
				migrationState,
			};
			h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, privateEndpoint);
			await expect(h.sm.closeSession(first.sessionId)).resolves.toBe("closed");
			h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			h.remote.onlyDaemonSocket = "/home/pi/.local/state/lasterm/agent.sock";
			h.remote.recoveryRelayExit = 3;
			const socketsOpened = h.remote.socketOpens;
			const connections = h.remote.connections;

			await expect(keptAndConnected(h)).resolves.toBe(false);
			expect(h.remote.socketOpens).toBe(socketsOpened);
			expect(h.remote.connections).toBe(connections + (migrationState === "pending" ? 0 : 1));
			expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toEqual(privateEndpoint);
			expect(h.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);

			delete h.remote.onlyDaemonSocket;
			const beforeAttempts = h.remote.socketAttempts.length;
			const beforeExecs = h.remote.execs.length;
			await expect(keptAndConnected(h)).resolves.toBe(migrationState === "completed");
			const privateSocket = `${privateEndpoint.dir}/agent.sock`;
			expect(h.remote.socketAttempts.slice(beforeAttempts)).toEqual(
				migrationState === "completed" ? [privateSocket] : [],
			);
			expect(h.remote.execs.slice(beforeExecs).join("\n")).not.toContain(
				"/home/pi/.local/state/lasterm/agent.sock",
			);
			expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
				migrationState === "completed" ? privateSocket : undefined,
			);
			expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toMatchObject({
				dir: privateEndpoint.dir,
				migrationState,
			});
			expect(h.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(migrationState === "completed");
			expect(h.remote.daemonLaunches).toBe(0);
		},
	);

	it("never falls back to the release socket when a completed migration expires (#1285)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const first = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
		if (!first) throw new Error("no endpoint was stored");
		const sha = "c".repeat(64);
		const recovered = {
			...first,
			dir: "/home/pi/.local/state/lasterm/r-Old123",
			recovering: 2 as const,
			migrationState: "completed" as const,
			binarySha256: sha,
		};
		h.metaDal.sessions.saveSshDaemonEndpoint(h.host.id, recovered);
		await expect(h.sm.closeSession(first.sessionId)).resolves.toBe("closed");
		await h.sm.startup();
		h.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
		h.metaDal.updateHostAgentSha256(h.host.id, sha);
		h.remote.installedAgentSha = sha;
		h.remote.daemonSocket = "silent";
		h.remote.recoveryRelayExit = 3;

		await expect(spawnFromWindow(h, generateId())).resolves.toBeNull();
		expect(h.remote.daemonLaunches).toBe(0);
		expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toEqual(recovered);

		expect((await h.hostAction("reconnect")).statusCode).toBe(202);
		await until("Reconnect recovered the isolated agent", () => !h.ctx.acquisitions.has(h.host.id));
		expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
			"/home/pi/.local/state/lasterm/r-AbC123/agent.sock",
		);
		expect(h.remote.daemonLaunches).toBe(1);
		expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)?.migrationState).toBe("completed");
	});

	it.each(["preference change", "digest rejection"] as const)(
		"does not launch recovery after a %s during staging (#1282)",
		async (cause) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (!channelId) throw new Error("no old terminal");
			const recordingId = await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h);
			const saved = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
			h.remote.daemonSocket = "silent";
			h.remote.recoveryRelayExit = 3;
			const stage = vi.mocked(stageRecoveryAgent);
			const previousChecks = stage.mock.calls.length;
			stage.mockImplementationOnce(async () => {
				if (cause === "digest rejection")
					throw new Error("could not verify the copied Linux agent");
				await saveHostDaemonPreference(h, false);
				return "a".repeat(64);
			});

			try {
				const outcome = h.sm.connectHost(h.host.id, { recoverDaemon: true, clientId: h.window.id });
				if (outcome.kind !== "connecting") throw new Error(outcome.kind);
				await expect(outcome.done).resolves.toBe(false);
				expect(stage.mock.calls).toHaveLength(previousChecks + 1);
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toEqual(saved);
				expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
				expectSavedOutput(h, channelId, recordingId);
				expect(h.remote.daemonLaunches).toBe(0);
			} finally {
				stage.mockReset().mockResolvedValue("a".repeat(64));
			}
		},
	);

	it.each(["disconnect", "new terminal", "changed account"] as const)(
		"keeps cached output across a pending recovery and %s (#1282)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (!channelId) throw new Error("no old terminal");
			const recordingId = await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h);
			h.remote.daemonSocket = "silent";
			h.remote.recoveryRelayExit = 3;
			const update = h.ctx.metaDal.updateChannelStatus.bind(h.ctx.metaDal);
			const write = vi
				.spyOn(h.ctx.metaDal, "updateChannelStatus")
				.mockImplementation((id, status, exitCode, reason) => {
					if (reason === "ssh_daemon_lost") throw new Error("could not write history");
					update(id, status, exitCode, reason);
				});
			try {
				expect((await h.hostAction("reconnect")).statusCode).toBe(202);
				await until(
					"the pending daemon does not publish on failed history write",
					() => h.remote.daemonLaunches === 1 && !h.ctx.acquisitions.has(h.host.id),
				);
				expect(h.ctx.channels.get(channelId)).toMatchObject({ status: "live" });
				expect(h.metaDal.getChannel(channelId)).toMatchObject({ status: "live" });
				expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toMatchObject({ recovering: 1 });
			} finally {
				write.mockRestore();
			}
			await saveHostDaemonPreference(h, false);
			await h.sm.startup();
			expect(h.metaDal.getChannel(channelId)).toMatchObject({ status: "orphan" });
			expect(h.ctx.spoolDal.getLatestSnapshot(channelId)?.dataBlob.toString()).toBe(
				JSON.stringify(savedScreen),
			);
			expect(h.sm.recorder.exportPart(recordingId)?.body).toContain(recordedOutput);
			expect(h.metaDal.sessions.sshDaemonEndpoint(h.host.id)).toMatchObject({ recovering: 1 });
			if (action === "changed account") {
				const api = Fastify({ logger: false });
				cleanups.push(() => api.close());
				registerHostRoutes(api, h.metaDal, h.sm);
				const saved = await api.inject({
					method: "PUT",
					url: `/api/hosts/${h.host.id}`,
					payload: { ssh_user: "another-account" },
				});
				expect(saved.statusCode).toBe(200);
				const connections = h.remote.connections;
				const outcome = h.sm.connectHost(h.host.id, { recoverDaemon: true, clientId: h.window.id });
				if (outcome.kind !== "connecting") throw new Error(outcome.kind);
				await expect(outcome.done).resolves.toBe(false);
				expect(errorsHeard(h)).toContainEqual(expect.objectContaining({ code: "HOST_CHANGED" }));
				expect(h.remote.connections).toBe(connections);
				expect(h.remote.spawns).toBe(1);
				expect(h.metaDal.getChannel(channelId)?.status).toBe("orphan");
				return;
			}
			if (action === "new terminal") {
				const fresh = await spawnFromWindow(h, generateId());
				expect(fresh).not.toBeNull();
				expect(agentOf(h)?.reachedThrough).toBe("stdio");
				expect(h.metaDal.getChannel(channelId)?.endReason).toBe("ssh_daemon_lost");
				expectSavedOutput(h, channelId, recordingId, false);
				expect(h.remote.daemonLaunches).toBe(1);
				if (fresh === null) throw new Error("no new terminal");
				await expireAfterRejectedReconnect(h);
				await h.sm.startup();
				expect(h.metaDal.getChannel(fresh)?.status).toBe("dead");
				return;
			}
			expect(h.sm.disconnectHost(h.host.id, { force: true })).toEqual({
				kind: "disconnected",
				ended: 0,
			});
			expect(h.metaDal.getChannel(channelId)?.status).toBe("orphan");
			expect((await h.hostAction("connect")).statusCode).toBe(202);
			await until(
				"the historical ending is durable",
				() =>
					agentOf(h) !== undefined &&
					h.metaDal.getChannel(channelId)?.endReason === "ssh_daemon_lost",
			);
			expect(agentOf(h)?.remoteDaemonPaths?.socket).toBe(
				"/home/pi/.local/state/lasterm/r-AbC123/agent.sock",
			);
			expectSavedOutput(h, channelId, recordingId, false);
			expect(h.remote.daemonLaunches).toBe(1);
		},
	);

	it.each([
		["Connect", false],
		["Reconnect", true],
		["New terminal", false],
		["Attach", false],
		["Restart", false],
	] as const)(
		"%s does not replace a kept daemon that cannot be reached (#1233)",
		async (action, preferDaemon) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: preferDaemon });
			const id = sessionOf(h)?.id;
			if (id === undefined) throw new Error("no session");
			h.remote.daemonSocket = "silent";
			const before = startingCommands(h);
			const deployCount = deployMock.mock.calls.length;
			const connections = h.remote.connections;
			const requestId = generateId();

			if (action === "New terminal") {
				await expect(spawnFromWindow(h, requestId)).resolves.toBeNull();
			} else if (action === "Restart") {
				const response = await h.restart(channelId);
				expect(response.statusCode).toBe(503);
				expect(response.json()).toMatchObject({ error: { code: "RESTART_FAILED" } });
			} else if (action === "Attach") {
				await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
				expect(h.heard).toContainEqual(
					expect.objectContaining({
						type: "ATTACH_OK",
						channelId,
						cached: true,
						snapshot: savedScreen,
						tail: [Uint8Array.from(Buffer.from(savedTail))],
					}),
				);
			} else {
				const options = { clientId: h.window.id };
				const outcome =
					action === "Connect"
						? h.sm.connectHost(h.host.id, options)
						: h.sm.reconnectHost(h.host.id, options);
				if (outcome.kind !== "connecting") throw new Error(outcome.kind);
				await expect(outcome.done).resolves.toBe(false);
			}
			expect(h.ctx.metaDal.getSession(id)?.status).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			expectSavedOutput(h, channelId, recordingId);
			expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(preferDaemon);
			expect(h.remote.connections).toBe(connections + 1);
			expect(startingCommands(h)).toEqual(before);
			expect(deployMock.mock.calls).toHaveLength(deployCount);
			if (action !== "Attach") {
				expect(errorsHeard(h)).toContainEqual(
					expect.objectContaining({
						code: "NO_AGENT_RUNNING",
						message: "No Lasterm agent is running on this host.",
						...(action === "New terminal" && { requestId }),
					}),
				);
			}
			h.remote.daemonSocket = "running";
			await connected(h);
			expect(sessionOf(h)?.id).toBe(id);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo recovered\r"));
			await until("the resumed terminal receives input", () => h.remote.inputs.length === 1);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo recovered\r" }]);
		},
	);

	it.each(["Connect", "automatic recovery", "automatic recovery with time left"] as const)(
		"keeps its session and output when the original daemon refuses AUTH during %s (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			if (action === "Connect") await expireAfterRejectedReconnect(h);
			const launches = startingCommands(h);
			const deployCount = deployMock.mock.calls.length;
			const socketOpens = h.remote.socketOpens;
			h.remote.refusesAuth = true;
			if (action === "Connect") {
				await saveHostDaemonPreference(h, false);
				const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
				if (outcome.kind !== "connecting") throw new Error(outcome.kind);
				await expect(outcome.done).resolves.toBe(false);
				expect(errorsHeard(h)).toContainEqual(
					expect.objectContaining({ code: "AGENT_REFUSED_HUB" }),
				);
			} else {
				const start = Date.now();
				const clock = vi.spyOn(Date, "now").mockReturnValue(start);
				try {
					h.remote.dropLinks();
					await until("the link loss schedules a retry", () =>
						h.ctx.reconnectTimers.has(h.host.id),
					);
					await saveHostDaemonPreference(h, false);
					if (action === "automatic recovery") clock.mockReturnValue(start + 300_000);
					await until(
						"the refused daemon link closes without queuing another attempt",
						() =>
							h.remote.socketOpens > socketOpens &&
							!h.ctx.reconnectAbortControllers.has(h.host.id) &&
							!h.ctx.reconnectTimers.has(h.host.id) &&
							h.metaDal.getSession(sessionId)?.status === "disconnected",
					);
				} finally {
					clock.mockRestore();
				}
				expect(errorsHeard(h)).toEqual([
					expect.objectContaining({ code: "AGENT_REFUSED_HUB", hostId: h.host.id }),
				]);
			}
			expect(h.remote.socketOpens).toBe(socketOpens + 1);
			expect(h.metaDal.getSession(sessionId)?.status).toBe("disconnected");
			expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
			expectSavedOutput(h, channelId, recordingId);
			expect(startingCommands(h)).toEqual(launches);
			expect(deployMock.mock.calls).toHaveLength(deployCount);
			expect(h.remote.spawns).toBe(1);
			expect(h.remote.destroys).toEqual([]);
			h.remote.refusesAuth = false;
			await connected(h);
			expect(sessionOf(h)?.id).toBe(sessionId);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo recovered after AUTH\r"));
			await until(
				"the original daemon terminal receives input",
				() => h.remote.inputs.length === 1,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo recovered after AUTH\r" }]);
		},
	);

	it.each(["Connect", "Attach", "automatic recovery"] as const)(
		"refuses %s of held terminals against a different SSH account (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			if (action !== "automatic recovery") await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshUser: "another-account" });
			h.remote.held = [];
			const connections = h.remote.connections;
			if (action === "Connect") {
				const outcome = h.sm.connectHost(h.host.id);
				if (outcome.kind !== "connecting") throw new Error(outcome.kind);
				await expect(outcome.done).resolves.toBe(false);
			} else if (action === "Attach") {
				await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
				expect(h.heard).toContainEqual(
					expect.objectContaining({ type: "ATTACH_OK", channelId, cached: true }),
				);
			} else {
				const now = Date.now();
				const clock = vi.spyOn(Date, "now").mockReturnValue(now);
				try {
					h.remote.dropLinks();
					await until("the retry is queued", () => h.ctx.reconnectTimers.has(h.host.id));
					clock.mockReturnValue(now + 300_000);
					await until(
						"the retry reaches the deadline",
						() =>
							!h.ctx.reconnectTimers.has(h.host.id) &&
							!h.ctx.reconnectAbortControllers.has(h.host.id),
					);
				} finally {
					clock.mockRestore();
				}
			}
			expect(h.remote.connections).toBe(connections);
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
		},
	);

	it("refuses recovery when the original key has been revoked (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		const originalSession = sessionOf(h);
		if (!channelId || !originalSession) throw new Error("no started terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		const home = makeTempDir("lasterm-revoked-recovery-");
		cleanups.push(() => {
			vi.unstubAllEnvs();
			removeTempDir(home);
		});
		mkdirSync(join(home, ".ssh"));
		const key = ssh2.utils.parseKey(HOST_KEY);
		if (key instanceof Error || Array.isArray(key)) throw new Error("invalid mock key");
		writeFileSync(
			join(home, ".ssh", "known_hosts"),
			`@revoked [127.0.0.1]:${h.remote.port} ${key.type} ${key.getPublicSSH().toString("base64")}\n`,
		);
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		const authentications = h.remote.authentications;
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await expect(outcome.done).resolves.toBe(false);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ERROR", code: "SSH_HOST_KEY_REVOKED" }),
		);
		expect(h.heard.some((frame) => frame.type === "HOST_VERIFY")).toBe(false);
		expect(h.remote.authentications).toBe(authentications);
		expect(h.ctx.metaDal.getSession(originalSession.id)?.status).toBe("disconnected");
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
	});

	it.each(["Connect", "automatic recovery"] as const)(
		"preserves a held terminal if %s opens a daemon socket that never sends HELLO (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			const originalSession = sessionOf(h);
			if (!channelId || !originalSession) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			if (action === "Connect") await expireAfterRejectedReconnect(h);
			h.remote.withholdHello = true;
			const attempts = h.remote.connections;
			const opened = h.remote.socketOpens;
			const before = startingCommands(h);
			const deployCount = deployMock.mock.calls.length;
			const initial = Date.now();
			let elapsed = 0;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => initial + elapsed);
			try {
				if (action === "Connect") {
					await saveHostDaemonPreference(h, false);
					const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
					if (outcome.kind !== "connecting") throw new Error(outcome.kind);
					await expect(outcome.done).resolves.toBe(false);
					expect(errorsHeard(h)).toContainEqual(
						expect.objectContaining({ message: "Agent HELLO timeout" }),
					);
				} else {
					h.remote.dropLinks();
					await until("the first retry is queued", () => h.ctx.reconnectTimers.has(h.host.id));
					await saveHostDaemonPreference(h, false);
					await until(
						"the retry opens the daemon socket",
						() => h.remote.socketOpens === opened + 1,
					);
					elapsed = 300_001;
					await until(
						"HELLO times out at the retry deadline",
						() =>
							!h.ctx.reconnectTimers.has(h.host.id) &&
							!h.ctx.reconnectAbortControllers.has(h.host.id),
					);
				}
				expect(h.remote.socketOpens).toBe(opened + 1);
				expect(h.remote.connections).toBe(attempts + 1);
				expect(deployMock.mock.calls).toHaveLength(deployCount);
				expect(startingCommands(h)).toEqual(before);
				expect(h.ctx.metaDal.getSession(originalSession.id)?.status).toBe("disconnected");
				expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
				expectSavedOutput(h, channelId, recordingId);
			} finally {
				clock.mockRestore();
			}
			h.remote.withholdHello = false;
			await connected(h);
			expect(sessionOf(h)?.id).toBe(originalSession.id);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo recovered after HELLO\r"));
			await until(
				"the original daemon terminal receives input",
				() => h.remote.inputs.length === 1,
			);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo recovered after HELLO\r" }]);
		},
	);

	it.each(["New terminal", "automatic recovery"] as const)(
		"uses No for %s when an offline session's last daemon has no kept terminals (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			expect((await connected(h)).usedRemoteDaemon).toBe(true);
			if (action === "New terminal") {
				await expireAfterRejectedReconnect(h);
				await saveHostDaemonPreference(h, false);
				await expect(
					h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
				).resolves.not.toBeNull();
			} else {
				h.remote.dropLinks();
				await until("the first retry is queued", () => h.ctx.reconnectTimers.has(h.host.id));
				await saveHostDaemonPreference(h, false);
				await until(
					"the retry makes the stdio agent available",
					() => agentOf(h)?.reachedThrough === "stdio",
				);
			}
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
			expect(h.remote.socketOpens).toBe(1);
			expect(h.remote.daemonLaunches).toBe(0);
		},
	);

	it.each([
		["Connect", "pinned"],
		["Reconnect", "pinned"],
		["New terminal", "pinned"],
		["Restart", "pinned"],
		["Attach", "pinned"],
		["automatic recovery", "pinned"],
		["Connect", "trusted once"],
		["Attach", "trusted once"],
		["automatic recovery", "trusted once"],
		["Connect", "unapproved with an original pin"],
		["Connect", "unapproved without a pin on its route"],
	] as const)(
		"%s preserves held terminals when a different SSH server is %s (#1233)",
		async (action, trust) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (sessionId === undefined || channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			if (action !== "automatic recovery") await expireAfterRejectedReconnect(h);

			const newKey = rsaPem();
			const samePort =
				action === "Connect" && (trust === "pinned" || trust === "unapproved with an original pin");
			if (samePort) await h.remote.close();
			const alternative = await mockHost(true, false, false, newKey, samePort ? h.remote.port : 0);
			cleanups.push(alternative.close);
			const host = samePort
				? h.host
				: h.ctx.metaDal.updateHost(h.host.id, { sshPort: alternative.port });
			const fingerprint = otherFingerprint(newKey);
			if (trust === "pinned") {
				h.ctx.metaDal.updateHostFingerprint(host.id, fingerprint, routeOf(h, host));
			} else if (trust === "trusted once") {
				const asked = answerKeyQuestions(h, "trust_once");
				await h.sm.handleTestConnect(h.window.id, {
					type: "TEST_CONNECT",
					hostId: host.id,
					hostname: "127.0.0.1",
					port: alternative.port,
					sshAuth: "key",
					sshKeyPath: CLIENT_KEY_PATH,
					sshUser: "tester",
				});
				expect(asked).toEqual([expect.objectContaining({ fingerprint })]);
				expect(h.heard).toContainEqual(
					expect.objectContaining({ type: "TEST_CONNECT_OK", hostId: host.id }),
				);
				expect(h.ctx.metaDal.getHost(host.id)?.sshFingerprint).not.toBe(fingerprint);
			} else {
				expect(h.metaDal.getHostFingerprint(host.id, routeOf(h, host))).toBe(
					samePort ? HOST_FINGERPRINT : null,
				);
			}

			const { connections, authentications, socketOpens } = alternative;
			const heardBeforeRecovery = h.heard.length;
			if (action === "Connect" || action === "Reconnect") {
				const requester = { clientId: h.window.id };
				const outcome =
					action === "Connect"
						? h.sm.connectHost(h.host.id, requester)
						: h.sm.reconnectHost(h.host.id, requester);
				if (outcome.kind !== "connecting") throw new Error(outcome.kind);
				await expect(outcome.done).resolves.toBe(false);
				expect(errorsHeard(h)).toContainEqual(
					expect.objectContaining({
						code: "SSH_CONNECT_FAILED",
						message: "This SSH server differs from the one holding the saved terminals.",
					}),
				);
			} else if (action === "New terminal") {
				await expect(
					h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
				).resolves.toBeNull();
			} else if (action === "Restart") {
				expect((await h.restart(channelId)).statusCode).toBe(503);
			} else if (action === "Attach") {
				await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
				expect(h.heard).toContainEqual(
					expect.objectContaining({
						type: "ATTACH_OK",
						channelId,
						cached: true,
						snapshot: savedScreen,
						tail: [Uint8Array.from(Buffer.from(savedTail))],
					}),
				);
			} else {
				h.remote.dropLinks();
				await until(
					"the alternate server is refused and a retry is queued",
					() => alternative.connections === connections + 1 && h.ctx.reconnectTimers.has(h.host.id),
				);
			}
			expect(alternative.connections).toBe(connections + 1);
			expect(alternative.authentications).toBe(authentications);
			expect(alternative.socketOpens).toBe(socketOpens);
			expect(h.heard.slice(heardBeforeRecovery).some((frame) => frame.type === "HOST_VERIFY")).toBe(
				false,
			);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
			expectSavedOutput(h, channelId, recordingId);
			if (action === "Connect" && trust === "trusted once") {
				const restored = h.ctx.metaDal.updateHost(h.host.id, { sshPort: h.remote.port });
				h.ctx.metaDal.updateHostFingerprint(restored.id, HOST_FINGERPRINT, routeOf(h, restored));
				await connected(h);
				expect(sessionOf(h)?.id).toBe(sessionId);
				h.sm.handleInput(h.window.id, channelId, Buffer.from("echo from the original server\r"));
				await until(
					"the original daemon terminal receives input",
					() => h.remote.inputs.length === 1,
				);
				expect(h.remote.inputs).toEqual([{ channelId, text: "echo from the original server\r" }]);
				expect(h.remote.destroys).toEqual([]);
			}
		},
	);

	it("reuses the daemon session when the disconnected status could not be saved (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (!sessionId || !channelId) throw new Error("no started terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		h.remote.daemonSocket = "silent";
		const writeStatus = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
		const unavailable = vi
			.spyOn(h.ctx.metaDal, "updateSessionStatus")
			.mockImplementation((id, status) => {
				if (status === "disconnected") throw new Error("SQLITE_IOERR");
				return writeStatus(id, status);
			});
		try {
			const failed = h.sm.connectHost(h.host.id);
			if (failed.kind !== "connecting") throw new Error(failed.kind);
			await expect(failed.done).resolves.toBe(false);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("starting");
		} finally {
			unavailable.mockRestore();
		}
		h.remote.daemonSocket = "running";
		const startingBefore = startingCommands(h);
		expect((await connected(h)).usedRemoteDaemon).toBe(true);
		expect(sessionOf(h)?.id).toBe(sessionId);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
		expect(startingCommands(h)).toEqual(startingBefore);
	});

	it.each(["trust_once", "trust_permanent"] as const)(
		"continues daemon recovery after the original host key is approved as %s (#1233)",
		async (approval) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			h.remote.held = [channelId];
			await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			const priorPin = otherFingerprint();
			h.ctx.metaDal.updateHostFingerprint(h.host.id, priorPin, routeOf(h, h.host));
			const asked = answerKeyQuestions(h, approval);
			const deployCount = deployMock.mock.calls.length;
			const before = startingCommands(h);
			const firstRecovery = await connected(h);
			expect(firstRecovery.usedRemoteDaemon).toBe(true);
			expect(asked).toHaveLength(1);
			expect(h.metaDal.getHost(h.host.id)?.sshFingerprint).toBe(
				approval === "trust_once" ? priorPin : HOST_FINGERPRINT,
			);
			expect(deployMock.mock.calls).toHaveLength(deployCount);
			expect(startingCommands(h)).toEqual(before);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after approval\r"));
			await until("the held terminal receives input", () => h.remote.inputs.length === 1);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo after approval\r" }]);
			if (approval === "trust_once") {
				h.remote.dropLinks();
				await until(
					"automatic recovery reaches the same terminal with the temporary approval",
					() => {
						const agent = agentOf(h);
						return (
							agent !== firstRecovery && agent?.daemonInventory?.listed.has(channelId) === true
						);
					},
				);
				expect(asked).toHaveLength(1);
				expect(h.metaDal.getHost(h.host.id)?.sshFingerprint).toBe(priorPin);
				h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after the next recovery\r"));
				await until(
					"the original process receives input again",
					() => h.remote.inputs.length === 2,
				);
				expect(h.remote.inputs[1]).toEqual({ channelId, text: "echo after the next recovery\r" });
			}
			expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
		},
	);

	const inventoryInterruptions = [
		"link loss",
		"Disconnect",
		"automatic Disconnect",
		"Connect timeout",
		"automatic timeout",
	] as const;
	it.each(inventoryInterruptions)(
		"settles %s while the daemon lists held terminals (#1233)",
		async (how) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			if (sessionId === undefined) throw new Error("no session");
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			const secondId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null || secondId === null) throw new Error("expected two terminals");
			h.remote.held = [channelId, secondId];
			const recordingId = how !== "link loss" ? await saveTerminalOutput(h, channelId) : undefined;
			const automatic = how.startsWith("automatic");
			const disconnected = how.endsWith("Disconnect");
			const incomplete = how.endsWith("timeout");
			if (!automatic) await expireAfterRejectedReconnect(h);
			h.remote.holdsList = true;
			if (automatic) {
				h.remote.dropLinks();
				await until("the lost daemon link schedules a retry", () =>
					h.ctx.reconnectTimers.has(h.host.id),
				);
				await saveHostDaemonPreference(h, false);
			}
			const outcome = automatic ? undefined : h.sm.connectHost(h.host.id);
			if (outcome !== undefined && outcome.kind !== "connecting") throw new Error(outcome.kind);
			await until("the daemon has not yet returned its list", () => h.remote.listStream !== null);
			const partialList = h.remote.listStream;
			const recovering = agentOf(h);
			if (!partialList || !recovering) throw new Error("no listing stream");
			let received = false;
			const unknownId = generateId();
			recovering.on("message", (frame) => {
				if (frame.type === "AGENT_CHANNEL_STATE" && frame.channelId === unknownId) received = true;
			});
			partialList.write(
				Buffer.from(
					encodeFrame({
						type: "AGENT_CHANNEL_STATE",
						channelId: unknownId,
						title: "bash",
						pid: 4242,
						alive: true,
					}),
				),
			);
			await until("the hub receives the first inventory entry", () => received);
			if (how === "link loss") h.remote.dropLinks();
			let heardAfterInterruption = h.heard.length;
			if (disconnected) {
				let closed = false;
				recovering.on("close", () => {
					closed = true;
				});
				expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
				heardAfterInterruption = h.heard.length;
				await until("Disconnect closes the interrupted inventory link", () => closed);
			}
			if (outcome === undefined) {
				await until(
					"the automatic inventory attempt settles",
					() => !h.ctx.reconnectAbortControllers.has(h.host.id),
				);
			} else {
				await expect(outcome.done).resolves.toBe(incomplete);
			}
			expect(h.metaDal.getSession(sessionId)?.status).toBe(incomplete ? "active" : "disconnected");
			if (disconnected) {
				expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
				expect(h.heard.slice(heardAfterInterruption)).not.toContainEqual(
					expect.objectContaining({ type: "SESSION_STATE", sessionId }),
				);
				if (recordingId === undefined) throw new Error("missing recording");
				expectSavedOutput(h, channelId, recordingId);
				expect(h.sm.recordingIdOf(channelId)).toBe(recordingId);
			}
			expect(h.ctx.acquisitions.has(h.host.id)).toBe(false);
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(h.ctx.metaDal.getChannel(secondId)?.status).toBe("live");
			expect(h.remote.destroys).toEqual([]);
			if (how === "link loss") {
				expect(errorsHeard(h)).toContainEqual(
					expect.objectContaining({
						code: "SSH_CONNECT_FAILED",
						hostId: h.host.id,
						message: "The agent connection closed while reading its terminals.",
					}),
				);
			}
			if (incomplete) {
				expect(h.remote.spawns).toBe(2);
				expect(sessionOf(h)?.id).toBe(sessionId);
				if (automatic) expect(h.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
				if (recordingId === undefined) throw new Error("missing recording");
				expectSavedOutput(h, channelId, recordingId);
				if (automatic) {
					const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 310_000);
					try {
						const connections = h.remote.connections;
						h.remote.held = [channelId, secondId];
						h.remote.holdsList = false;
						h.remote.dropLinks();
						await until(
							"the loss after a soft timeout starts a fresh retry budget",
							() =>
								h.remote.connections === connections + 1 &&
								agentOf(h)?.daemonInventory?.listed.has(secondId) === true,
						);
					} finally {
						clock.mockRestore();
					}
				} else {
					let finished = false;
					recovering.on("message", (frame) => {
						if (frame.type === "CHANNEL_STATE_END") finished = true;
					});
					h.remote.held = [channelId];
					h.remote.releaseList();
					await until("the hub sees the delayed end of the inventory", () => finished);
					expect(h.ctx.metaDal.getChannel(secondId)?.status).toBe("live");
					expect(recovering.daemonInventory).toBeUndefined();
				}
				return;
			}
			h.remote.holdsList = false;
			await connected(h);
			expect(h.ctx.channels.get(channelId)?.status).toBe("live");
			expect(h.ctx.channels.get(secondId)?.status).toBe("live");
			if (recordingId !== undefined) {
				h.remote.echoHeldInput = true;
				h.sm.handleInput(h.window.id, channelId, Buffer.from("recorded after cancelled inventory"));
				await until(
					"the same recording receives output after recovery",
					() =>
						h.sm.recorder
							.exportPart(recordingId)
							?.body.includes("recorded after cancelled inventory") === true,
				);
				expect(h.sm.recordingIdOf(channelId)).toBe(recordingId);
			}
		},
	);

	it("detects Windows again without deploying when the saved OS is cleared (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "windows", strictWindows: true });
		const hash = "c".repeat(64);
		h.remote.installedAgentSha = hash;
		h.ctx.metaDal.updateHostAgentSha256(h.host.id, hash);
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { os: null, arch: "arm64" });
		expect(h.ctx.metaDal.getHost(h.host.id)?.os).toBeNull();
		const deployCount = deployMock.mock.calls.length;
		const launches = h.remote.daemonLaunches;
		const windowsCommandsBefore = h.remote.windowsArgs.length;
		const agent = await connected(h);
		expect(agent).toMatchObject({ remoteOs: "windows", reachedThrough: "relay" });
		expect(h.metaDal.getHost(h.host.id)).toMatchObject({ os: "windows", arch: "x64" });
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
		expect(h.remote.daemonLaunches).toBe(launches);
		expect(h.remote.windowsArgs.slice(windowsCommandsBefore)).toEqual(["--attach --wait 0"]);
		expect(deployMock.mock.calls).toHaveLength(deployCount);
		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
		h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		expect(h.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
		const api = Fastify({ logger: false });
		cleanups.push(() => api.close());
		registerHostConnectionRoutes(api, h.metaDal, h.sm);
		const kept = await api.inject({
			method: "POST",
			url: `/api/hosts/${h.host.id}/connect`,
			payload: { daemon_only: true },
		});
		expect(kept.statusCode).toBe(202);
		await until("Keep records Yes", () => h.metaDal.getHost(h.host.id)?.sshRemoteDaemon === true);
		expect(h.metaDal.getHost(h.host.id)).toMatchObject({
			os: "windows",
			arch: "x64",
			sshRemoteDaemon: true,
		});
		expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
	});

	it.each([
		["open", "download"],
		["restart", "download"],
		["open", "upload"],
		["restart", "upload"],
	] as const)(
		"uses No to %s after the last kept terminal and a %s finish (#1233)",
		async (action, transfer) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			h.remote.held = [channelId];
			await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			await connected(h);
			if (!h.remote.lastDaemonStream) throw new Error("no resumed daemon link");
			h.remote.held = [];
			h.remote.lastDaemonStream.write(
				Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId, exitCode: 0 })),
			);
			await until(
				"the original shell exited",
				() => h.ctx.metaDal.getChannel(channelId)?.status === "dead",
			);

			const daemon = agentOf(h);
			let activeUploads = transfer === "upload" ? 1 : 0;
			const interrupted = vi.fn();
			h.sm.setTransfers({ activeOn: () => activeUploads, interruptOn: interrupted });
			const releaseDownload = transfer === "download" ? h.sm.downloadOpened(h.host.id) : undefined;
			try {
				if (action === "open") {
					const requestId = generateId();
					await expect(spawnFromWindow(h, requestId)).resolves.toBeNull();
					expect(errorsHeard(h)).toContainEqual(
						expect.objectContaining({
							code: "HOST_BUSY",
							requestId,
						}),
					);
				} else {
					const response = await h.restart(channelId);
					expect(response.statusCode).toBe(409);
					expect(response.json()).toEqual({
						error: {
							code: "HOST_BUSY",
							message:
								"Wait for the current activity on this host to finish before restarting the terminal.",
						},
					});
				}
				expect(agentOf(h)).toBe(daemon);
				expect(h.remote.spawns).toBe(1);
				expect(interrupted).not.toHaveBeenCalled();
			} finally {
				releaseDownload?.();
				activeUploads = 0;
			}
			if (action === "open") {
				expect(
					await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
				).not.toBeNull();
			} else {
				expect(await h.sm.restartChannel(channelId, h.window.id)).toBe(true);
			}
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
			expect(h.remote.spawns).toBe(1);
		},
	);

	it.each(["open", "restart"] as const)(
		"uses No to %s when its recovery finds the last kept terminal already exited (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			// Its process ended during the outage. Only the daemon knows so far.
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(h.remote.held).toEqual([]);
			if (action === "open") {
				expect(
					await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
				).not.toBeNull();
				expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("dead");
			} else {
				expect(await h.sm.restartChannel(channelId, h.window.id)).toBe(true);
				expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			}
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
			expect(h.remote.spawns).toBe(1);
		},
	);

	it("does not switch transport under a terminal that is already starting (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const original = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (original === null) throw new Error("no started terminal");
		h.remote.held = [original];
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		const daemon = await connected(h);
		const stream = h.remote.lastDaemonStream;
		if (!stream) throw new Error("no daemon connection");
		h.remote.holdsSpawn = true;
		const starting = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		try {
			await until("the daemon receives the first spawn", () => h.remote.spawns === 2);
			h.remote.held = [];
			stream.write(
				Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: original, exitCode: 0 })),
			);
			await until(
				"the original shell has exited",
				() => h.ctx.metaDal.getChannel(original)?.status === "dead",
			);
			const requestId = generateId();
			await expect(spawnFromWindow(h, requestId)).resolves.toBeNull();
			expect(errorsHeard(h)).toContainEqual(
				expect.objectContaining({
					code: "HOST_BUSY",
					requestId,
				}),
			);
			expect((await h.restart(original)).statusCode).toBe(409);
			expect(agentOf(h)).toBe(daemon);
		} finally {
			h.remote.releaseSpawn();
		}
		const started = await starting;
		if (started === null) throw new Error("starting terminal was lost");
		expect(h.ctx.metaDal.getChannel(started)?.status).toBe("live");
		expect(h.remote.spawns).toBe(2);
	});

	it("destroys the original live terminal before restarting it after recovery (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		const response = await h.restart(channelId);
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ channel_id: channelId });
		expect(h.remote.destroys).toEqual([channelId]);
		expect(h.remote.spawns).toBe(2);
		expect(h.remote.terminalCommands).toEqual([
			{ type: "SPAWN", channelId },
			{ type: "DESTROY", channelId },
			{ type: "SPAWN", channelId },
		]);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
	});

	it.each(["open", "restart"] as const)(
		"waits for retirement of an old empty daemon before trying to %s (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			h.remote.acknowledgesStop = true;
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no started terminal");
			await expireAfterRejectedReconnect(h);
			h.remote.agentVersion = "0.1.0";
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			if (action === "open") {
				expect(
					await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
				).not.toBeNull();
			} else {
				expect(await h.sm.restartChannel(channelId, h.window.id)).toBe(true);
			}
			expect(h.remote.stops).toEqual([false]);
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
		},
	);

	it.each([
		["open", "global"],
		["restart", "global"],
		["open", "host"],
		["restart", "host"],
	] as const)(
		"can %s with the saved transport after a %s preference edit during recovery (#1233)",
		async (action, setting) => {
			const h = await hubWith({ daemon: true, os: "linux", stored: null, daemonDefault: true });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no started terminal");
			await expireAfterRejectedReconnect(h);
			if (setting === "host") h.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			h.remote.holdsList = true;
			const started =
				action === "open"
					? h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id })
					: h.sm.restartChannel(channelId, h.window.id);
			try {
				await until("the daemon is asked for its inventory", () => h.remote.listStream !== null);
				if (setting === "global") {
					await saveGlobalDaemonPreference(h, false);
				} else {
					const api = Fastify({ logger: false });
					cleanups.push(() => api.close());
					registerHostRoutes(api, h.metaDal, h.sm);
					const edit = await api.inject({
						method: "PUT",
						url: `/api/hosts/${h.host.id}`,
						payload: { ssh_remote_daemon: true },
					});
					expect(edit.statusCode).toBe(200);
				}
			} finally {
				h.remote.releaseList();
			}
			if (action === "open") expect(await started).not.toBeNull();
			else expect(await started).toBe(true);
			expect(agentOf(h)?.reachedThrough).toBe(setting === "global" ? "stdio" : "streamlocal");
		},
	);

	it.each(["open", "restart"] as const)(
		"uses the updated global preference to %s after the last restored daemon terminal exits (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux", stored: null, daemonDefault: true });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			await expireAfterRejectedReconnect(h);
			await h.sm.startup();
			h.remote.answerHeldAttach = true;
			await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
			expect(agentOf(h)?.usedRemoteDaemon).toBe(true);
			await saveGlobalDaemonPreference(h, false);
			const stream = h.remote.lastDaemonStream;
			if (!stream) throw new Error("no restored daemon link");
			h.remote.held = [];
			stream.write(Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId, exitCode: 0 })));
			await until(
				"the restored shell exits",
				() => h.metaDal.getChannel(channelId)?.status === "dead",
			);
			if (action === "open") {
				await expect(
					h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id }),
				).resolves.not.toBeNull();
			} else {
				await expect(h.sm.restartChannel(channelId, h.window.id)).resolves.toBe(true);
			}
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
		},
	);

	it.each(["while the daemon is connected", "after Disconnect"] as const)(
		"restarts in stdio via REST with no window %s (#1233)",
		async (connection) => {
			const h = await hubWith({ daemon: true, os: "linux", stored: null, daemonDefault: true });
			const daemon = await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			const stream = h.remote.lastDaemonStream;
			if (channelId === null || stream === null) throw new Error("no started terminal");
			stream.write(Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId, exitCode: 0 })));
			await until(
				"the previous shell exits",
				() => h.metaDal.getChannel(channelId)?.status === "dead",
			);
			await saveGlobalDaemonPreference(h, false);
			if (connection === "after Disconnect") {
				expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
				expect(agentOf(h)).toBeUndefined();
			} else {
				expect(agentOf(h)).toBe(daemon);
			}
			h.sm.removeClient(h.window.id);
			expect(h.ctx.clients.size).toBe(0);
			const response = await h.restart(channelId);
			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ channel_id: channelId });
			expect(agentOf(h)?.reachedThrough).toBe("stdio");
			expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(h.remote.spawns).toBe(1);
		},
	);

	it("does not start a lost stdio terminal when a windowless Restart cannot reconnect (#1233)", async () => {
		const h = await hubWith({ daemon: true, stored: false, os: "linux" });
		expect((await connected(h)).reachedThrough).toBe("stdio");
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no stdio terminal");
		await leaveStdioDisconnected(h);
		expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
		h.sm.removeClient(h.window.id);
		expect(h.ctx.clients.size).toBe(0);
		const sent = vi.spyOn(SshAgent.prototype, "send");
		try {
			const response = await h.restart(channelId);
			expect(response.statusCode).toBe(503);
			expect(response.json()).toMatchObject({ error: { code: "RESTART_FAILED" } });
			const terminalCommands = sent.mock.calls.flatMap(([message]) =>
				(message.type === "SPAWN" || message.type === "DESTROY") &&
				"channelId" in message &&
				message.channelId === channelId
					? [message.type]
					: [],
			);
			expect(terminalCommands).toEqual([]);
		} finally {
			sent.mockRestore();
		}
	});

	it.each([
		["link loss", "SSH_CONNECT_FAILED"],
		["Disconnect", "HOST_UNREACHABLE"],
		["AUTH refusal", "AGENT_REFUSED_HUB"],
	] as const)(
		"answers a new terminal that joined recovery in the same window after %s (#1233)",
		async (failure, code) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			await expireAfterRejectedReconnect(h);
			h.remote.holdsList = true;
			const window = await connectWindow(h);
			const connect = h.sm.connectHost(h.host.id, { clientId: window.clientId });
			if (connect.kind !== "connecting") throw new Error(connect.kind);
			await until("Connect waits for inventory", () => h.remote.listStream !== null);
			const requestId = generateId();
			const spawn = spawnFromWindow(h, requestId, window);
			await until("the new terminal joins Connect", () =>
				h.heard.some((frame) => frame.type === "HOST_CONNECTING" && frame.requestId === requestId),
			);
			if (failure === "Disconnect") {
				expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
			} else if (failure === "AUTH refusal") {
				h.remote.refusesAuth = true;
				h.remote.releaseList();
			} else {
				h.remote.dropLinks();
			}
			await expect(connect.done).resolves.toBe(false);
			await expect(spawn).resolves.toBeNull();
			expect(errorsHeard(h).filter((error) => error.requestId === requestId)).toEqual([
				expect.objectContaining({
					code,
					hostId: h.host.id,
				}),
			]);
			expect(h.remote.spawns).toBe(1);
		},
	);

	it("settles failed recovery even when the session status cannot be saved (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no started terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		const writeStatus = vi.spyOn(h.ctx.metaDal, "updateSessionStatus").mockImplementation(() => {
			throw new Error("SQLITE_IOERR");
		});
		try {
			const requestId = generateId();
			await expect(spawnFromWindow(h, requestId)).resolves.toBeNull();
			expect(h.ctx.acquisitions.has(h.host.id)).toBe(false);
			expect(errorsHeard(h).filter((error) => error.requestId === requestId)).toEqual([
				expect.objectContaining({ code: "SSH_CONNECT_FAILED", hostId: h.host.id }),
			]);
		} finally {
			writeStatus.mockRestore();
		}
		await connected(h);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
	});

	it.each(["Connect", "Attach", "automatic recovery"] as const)(
		"closes the SSH link when %s cannot mark its recovered session active (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			if (action !== "automatic recovery") await expireAfterRejectedReconnect(h);
			const opened = h.remote.connections;
			const write = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
			const markStatus = vi
				.spyOn(h.ctx.metaDal, "updateSessionStatus")
				.mockImplementation((id, status) => {
					if (status === "active") throw new Error("SQLITE_IOERR");
					return write(id, status);
				});
			try {
				if (action === "Connect") {
					const outcome = h.sm.connectHost(h.host.id);
					if (outcome.kind !== "connecting") throw new Error(outcome.kind);
					await expect(outcome.done).resolves.toBe(false);
				} else if (action === "Attach") {
					await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
				} else {
					h.remote.dropLinks();
				}
				await until(
					"the server sees the rejected recovery link close",
					() => h.remote.disconnections === opened + 1,
				);
				expect(h.remote.connections).toBe(opened + 1);
				expect(h.ctx.agents.has(h.host.id)).toBe(false);
				expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
				expect(sessionOf(h)?.status).toBe("disconnected");
			} finally {
				markStatus.mockRestore();
			}
		},
	);

	it("also reaches the held daemon when the setting changes during automatic retries (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const first = await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		const endedId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (endedId === null || h.remote.lastDaemonStream === null)
			throw new Error("no second daemon terminal");
		h.remote.lastDaemonStream.write(
			Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: endedId, exitCode: 0 })),
		);
		await until(
			"the second terminal exits",
			() => h.ctx.metaDal.getChannel(endedId)?.status === "dead",
		);
		// The daemon's report can outlive a channel this hub has already ended.
		h.remote.held = [channelId, endedId];
		const deployCount = deployMock.mock.calls.length;
		h.remote.dropLinks();
		await until("the lost link schedules a reconnect", () => h.ctx.reconnectTimers.has(h.host.id));
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });

		await until(
			"the retry has received both inventory entries",
			() => agentOf(h) !== first && agentOf(h)?.daemonInventory?.listed.has(endedId) === true,
		);
		expect(agentOf(h)?.usedRemoteDaemon).toBe(true);
		expect(h.remote.daemonLaunches).toBe(0);
		expect(deployMock.mock.calls).toHaveLength(deployCount);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
		h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after retry\r"));
		await until(
			"the original terminal receives input after automatic recovery",
			() => h.remote.inputs.length === 1,
		);
		expect(h.remote.inputs).toEqual([{ channelId, text: "echo after retry\r" }]);
		expect(h.ctx.metaDal.getChannel(endedId)?.status).toBe("dead");
		expect(h.remote.spawns).toBe(2);
	});

	it.each([true, false])(
		"does not start a replacement when an automatic retry finds the daemon unavailable with preference %s (#1233)",
		async (preference) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			h.remote.held = [channelId];
			const recordingId = await saveTerminalOutput(h, channelId);
			h.remote.daemonSocket = "silent";
			const deployCount = deployMock.mock.calls.length;
			const before = startingCommands(h);
			h.remote.dropLinks();
			await until("the lost link schedules recovery", () => h.ctx.reconnectTimers.has(h.host.id));
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: preference });
			await until(
				"retry failed and returned to the queue",
				() => h.remote.connections === 2 && h.ctx.reconnectTimers.has(h.host.id),
			);
			expect(startingCommands(h)).toEqual(before);
			expect(deployMock.mock.calls).toHaveLength(deployCount);
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(sessionOf(h)?.status).toBe("disconnected");
			expectSavedOutput(h, channelId, recordingId);
			h.remote.daemonSocket = "running";
			await connected(h);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after the daemon returns\r"));
			await until("the original process receives input again", () => h.remote.inputs.length === 1);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo after the daemon returns\r" }]);
			expectSavedOutput(h, channelId, recordingId);
		},
	);

	it("does not renew the retry budget when SSH drops before inventory ends (#1259)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (sessionId === undefined || channelId === null) throw new Error("no daemon terminal");
		h.remote.held = [channelId];
		h.remote.holdsList = true;

		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		try {
			h.remote.dropLinks();
			await until("the lost link schedules recovery", () => h.ctx.reconnectTimers.has(h.host.id));
			clock.mockReturnValue(start + 60_000);
			await until("the first retry asks for inventory", () => h.remote.listStream !== null);
			const first = h.remote.listStream;
			h.remote.dropLinks();
			await until("the first inventory loss schedules another retry", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			clock.mockReturnValue(start + 300_000);
			await until(
				"the already queued second retry asks for inventory",
				() => h.remote.listStream !== null && h.remote.listStream !== first,
			);
			h.remote.dropLinks();
			await until(
				"the interrupted inventory and retry settle",
				() => !h.ctx.agents.has(h.host.id) && !h.ctx.reconnectAbortControllers.has(h.host.id),
			);

			expect(h.remote.connections).toBe(3);
			expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
			expect(sessionOf(h)).toMatchObject({ id: sessionId, status: "disconnected" });
			expect(h.metaDal.getChannel(channelId)).toMatchObject({ sessionId, status: "live" });
			h.remote.holdsList = false;
			await connected(h);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after expiry\r"));
			await until("the original shell receives input", () => h.remote.inputs.length === 1);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo after expiry\r" }]);
			expect(sessionOf(h)?.id).toBe(sessionId);
			expect(h.remote.spawns).toBe(1);
		} finally {
			clock.mockRestore();
			h.remote.releaseList();
		}
	});

	it("resumes after interrupted inventory and gives a later outage its own budget (#1259)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no daemon terminal");
		h.remote.held = [channelId];
		h.remote.holdsList = true;

		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const timers = vi.spyOn(globalThis, "setTimeout");
		try {
			h.remote.dropLinks();
			await until("the lost link schedules recovery", () => h.ctx.reconnectTimers.has(h.host.id));
			clock.mockReturnValue(start + 60_000);
			await until("the first retry asks for inventory", () => h.remote.listStream !== null);
			h.remote.holdsList = false;
			h.remote.dropLinks();
			await until("the interrupted retry queues the next one", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			const next = h.ctx.reconnectTimers.get(h.host.id);
			const timerCall = timers.mock.results.findIndex((result) => result.value === next);
			expect(timers.mock.calls[timerCall]?.[1]).toBe(2_000);
			await until(
				"the next retry adopts the terminal",
				() =>
					h.remote.connections === 3 &&
					agentOf(h)?.daemonInventory?.listed.has(channelId) === true &&
					!h.ctx.reconnectAbortControllers.has(h.host.id),
			);

			clock.mockReturnValue(start + 300_001);
			h.remote.dropLinks();
			await until("the later outage queues its first retry", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			const first = h.ctx.reconnectTimers.get(h.host.id);
			const firstTimer = timers.mock.results.findIndex((result) => result.value === first);
			expect(timers.mock.calls[firstTimer]?.[1]).toBe(1_000);
			await until(
				"the later outage recovers after the first deadline",
				() =>
					h.remote.connections === 4 && agentOf(h)?.daemonInventory?.listed.has(channelId) === true,
			);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after two outages\r"));
			await until("the original shell receives input", () => h.remote.inputs.length === 1);
			expect(h.remote.inputs).toEqual([{ channelId, text: "echo after two outages\r" }]);
			expect(h.remote.spawns).toBe(1);
		} finally {
			timers.mockRestore();
			clock.mockRestore();
			h.remote.releaseList();
		}
	});

	it("runs the retry queued just before the deadline even if it wakes after it (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		h.remote.held = [channelId];
		const route = routeOf(h, h.host);
		h.ctx.metaDal.updateHostFingerprint(h.host.id, otherFingerprint(), route);
		const now = Date.now();
		let elapsed = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now + elapsed);
		try {
			h.remote.dropLinks();
			await until("the lost link schedules a retry", () => h.ctx.reconnectTimers.has(h.host.id));
			elapsed = 299_999;
			await until(
				"the failed retry at 299999 ms has scheduled another",
				() => h.remote.connections === 2 && h.ctx.reconnectTimers.has(h.host.id),
			);
			h.ctx.metaDal.updateHostFingerprint(h.host.id, HOST_FINGERPRINT, route);
			elapsed = 300_001;
			await until(
				"the scheduled retry reaches the returning daemon",
				() =>
					h.remote.connections === 3 && agentOf(h)?.daemonInventory?.listed.has(channelId) === true,
			);
			expect(sessionOf(h)?.status).toBe("active");
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
		} finally {
			clock.mockRestore();
		}
	});

	it("reads the cache on Attach while an automatic daemon retry is still queued (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		const snapshot = { serialized: "a cached screen", cols: 80, rows: 24, cursorX: 0, cursorY: 0 };
		const screen = Buffer.from(JSON.stringify(snapshot));
		const output = Buffer.from("a cached line");
		h.ctx.spoolDal.insertChunk({
			channelId,
			seq: 10,
			kind: "snapshot",
			dataBlob: screen,
			uncompressedLen: screen.length,
		});
		h.ctx.spoolDal.insertChunk({
			channelId,
			seq: 11,
			kind: "output",
			dataBlob: output,
			uncompressedLen: output.length,
		});
		h.remote.held = [channelId];
		h.remote.daemonSocket = "silent";
		h.remote.dropLinks();
		await until("the lost link schedules a reconnect", () => h.ctx.reconnectTimers.has(h.host.id));
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		const timer = h.ctx.reconnectTimers.get(h.host.id);

		await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ATTACH_OK", channelId, cached: true, snapshot }),
		);
		const attach = h.heard.find(
			(m): m is UiAttachOkMessage =>
				m.type === "ATTACH_OK" && m.channelId === channelId && "cached" in m && m.cached,
		);
		expect(attach?.tail.map((part) => Buffer.from(part).toString())).toEqual(["a cached line"]);
		expect(h.remote.connections).toBe(1);
		expect(h.ctx.reconnectTimers.get(h.host.id)).toBe(timer);
	});

	it("reads the cache on Attach while an automatic daemon retry is authenticating (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no started terminal");
		h.remote.held = [channelId];
		h.remote.holdsAuthentication = true;
		h.remote.dropLinks();
		await until(
			"the automatic retry reaches authentication",
			() => h.remote.releaseAuthentication !== null,
		);
		const attempt = h.ctx.reconnectAbortControllers.get(h.host.id);
		expect(attempt).toBeDefined();
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });

		await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ATTACH_OK", channelId, cached: true }),
		);
		expect(h.remote.connections).toBe(2);
		expect(h.ctx.reconnectAbortControllers.get(h.host.id)).toBe(attempt);

		h.remote.holdsAuthentication = false;
		h.remote.releaseAuthentication?.();
		await until(
			"the retry takes up the original terminal",
			() => agentOf(h)?.daemonInventory?.listed.has(channelId) === true,
		);
	});

	it("reaches an original terminal on Attach after the deadline with No saved (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		h.remote.held = [channelId];
		h.remote.answerHeldAttach = true;
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		const deployCount = deployMock.mock.calls.length;
		await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ATTACH_OK", channelId, cached: false }),
		);
		expect(deployMock.mock.calls).toHaveLength(deployCount);
		expect(h.remote.spawns).toBe(1);
		expect(h.remote.destroys).toEqual([]);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
	});

	it.each([
		{
			response: "late live snapshot",
			replyDelay: 4_900,
			remainingBudget: undefined,
			responseWait: 4_900,
		},
		{
			response: "earlier live snapshot",
			replyDelay: 2_700,
			remainingBudget: undefined,
			responseWait: 2_700,
		},
		{
			response: "cached output after a silent snapshot",
			replyDelay: undefined,
			remainingBudget: undefined,
			responseWait: 5_000,
		},
		{
			response: "cached output near the existing deadline",
			replyDelay: undefined,
			remainingBudget: 5_900,
			responseWait: 100,
		},
	])(
		"answers Attach with the remaining budget using $response (#1233)",
		async ({ replyDelay, remainingBudget, responseWait }) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no started terminal");
			h.remote.held = [channelId];
			const responds = replyDelay !== undefined;
			if (!responds) await saveTerminalOutput(h, channelId);
			await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			h.remote.holdsList = true;
			h.remote.answerHeldAttach = responds;
			if (replyDelay !== undefined) h.remote.attachReplyDelayMs = replyDelay;
			h.remote.holdsAuthentication = true;
			const attachReplies = () =>
				h.heard.filter((msg) => msg.type === "ATTACH_OK" && msg.channelId === channelId);
			// The loopback SSH transport still needs real I/O while protocol time is paused.
			const waitForIo = async (label: string, ready: () => boolean) => {
				const deadline = Date.now() + 8_000;
				while (!ready()) {
					if (Date.now() > deadline) throw new Error(`Still waiting for ${label}`);
					await delay(5);
				}
			};
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			try {
				const deadline =
					remainingBudget === undefined ? undefined : performance.now() + remainingBudget;
				const attaching = h.sm.handleAttach(h.window.id, channelId, deadline);
				await waitForIo("SSH authentication", () => h.remote.releaseAuthentication !== null);
				await vi.advanceTimersByTimeAsync(5_800);
				expect(attachReplies()).toEqual([]);
				h.remote.holdsAuthentication = false;
				h.remote.releaseAuthentication?.();
				await waitForIo("daemon inventory request", () => h.remote.listStream !== null);
				expect(h.remote.attaches).toEqual([]);
				h.remote.releaseList();
				await waitForIo("daemon Attach request", () => h.remote.attaches.length > 0);
				expect(h.remote.attaches).toEqual([channelId]);
				await vi.advanceTimersByTimeAsync(responseWait - 1);
				expect(attachReplies()).toEqual([]);
				await vi.advanceTimersByTimeAsync(1);
				if (responds) await waitForIo("live snapshot", () => attachReplies().length > 0);
				expect(attachReplies()).toEqual([
					expect.objectContaining({
						cached: !responds,
						snapshot: responds
							? expect.objectContaining({ serialized: "daemon screen", cols: 80, rows: 24 })
							: savedScreen,
						...(!responds && { tail: [Uint8Array.from(Buffer.from(savedTail))] }),
					}),
				]);
				await expect(attaching).resolves.toBe(true);
				expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			} finally {
				if (h.remote.holdsAuthentication) {
					h.remote.holdsAuthentication = false;
					h.remote.releaseAuthentication?.();
				}
				h.remote.releaseList();
				vi.useRealTimers();
			}
		},
	);

	it.each(["Connect", "Reconnect"] as const)(
		"keeps daemon terminals when Disconnect cancels %s after the deadline (#1233)",
		async (action) => {
			const h = await hubWith({ daemon: true, os: "linux" });
			await connected(h);
			const sessionId = sessionOf(h)?.id;
			if (sessionId === undefined) throw new Error("no session");
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (channelId === null) throw new Error("no spawned terminal");
			h.remote.held = [channelId];
			h.sm.recorder.startAutomatic({
				channelId,
				hostId: h.host.id,
				hostLabel: h.host.label,
				cols: 80,
				rows: 24,
			});
			const recordingId = h.sm.recordingIdOf(channelId);
			if (recordingId === null) throw new Error("no recording");
			const stream = h.remote.lastDaemonStream;
			if (stream === null) throw new Error("no daemon stream");
			stream.write(
				Buffer.from(
					encodeFrame({
						type: "OUTPUT",
						channelId,
						seq: 1,
						ts: "",
						data: Buffer.from("recorded before cancellation"),
					}),
				),
			);
			await until(
				"the recording includes the first output",
				() =>
					h.sm.recorder.exportPart(recordingId)?.body.includes("recorded before cancellation") ===
					true,
			);
			const snapshot = {
				serialized: "before the outage",
				cols: 80,
				rows: 24,
				cursorX: 0,
				cursorY: 0,
			};
			const dataBlob = Buffer.from(JSON.stringify(snapshot));
			h.ctx.spoolDal.insertChunk({
				channelId,
				seq: 10,
				kind: "snapshot",
				dataBlob,
				uncompressedLen: dataBlob.length,
			});
			const tail = Buffer.from("after the cached screen");
			h.ctx.spoolDal.insertChunk({
				channelId,
				seq: 11,
				kind: "output",
				dataBlob: tail,
				uncompressedLen: tail.length,
			});
			await expireAfterRejectedReconnect(h);
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
			const route = routeOf(h, h.host);
			h.ctx.metaDal.updateHostFingerprint(h.host.id, otherFingerprint(), route);
			const options = { clientId: h.window.id };
			const outcome =
				action === "Connect"
					? h.sm.connectHost(h.host.id, options)
					: h.sm.reconnectHost(h.host.id, options);
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			await until("Connect waits for host-key approval", () =>
				h.heard.some((m) => m.type === "HOST_VERIFY"),
			);

			expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
			const heardAtDisconnect = h.heard.length;
			await expect(outcome.done).resolves.toBe(false);
			expect(h.heard.slice(heardAtDisconnect)).not.toContainEqual(
				expect.objectContaining({ type: "SESSION_STATE", sessionId }),
			);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
			expect(h.sm.recordingIdOf(channelId)).toBe(recordingId);
			expect(h.sm.recorder.exportPart(recordingId)?.body).toContain("recorded before cancellation");
			await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
			expect(h.heard).toContainEqual(
				expect.objectContaining({ type: "ATTACH_OK", channelId, cached: true, snapshot }),
			);
			const attach = h.heard.find(
				(m): m is UiAttachOkMessage =>
					m.type === "ATTACH_OK" && m.channelId === channelId && "cached" in m && m.cached,
			);
			expect(attach?.tail.map((part) => Buffer.from(part).toString())).toEqual([
				"after the cached screen",
			]);
			h.ctx.metaDal.updateHostFingerprint(h.host.id, HOST_FINGERPRINT, route);
			await connected(h);
			h.sm.handleInput(h.window.id, channelId, Buffer.from("echo after cancellation\r"));
			await until("the original terminal receives input", () => h.remote.inputs.length === 1);
			expect(h.remote.destroys).toEqual([]);
			expect(h.ctx.channels.get(channelId)?.status).toBe("live");
		},
	);

	it("does not retry after stop-keeping is refused following the deadline (#1233)", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		await expireAfterRejectedReconnect(h);

		await expect(
			h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).resolves.toMatchObject({
			kind: "error",
			code: "HOST_NOT_CONNECTED",
		});
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
	});

	it("remembers the daemon when another connection displaced it (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null || h.remote.lastDaemonStream === null)
			throw new Error("no daemon terminal");
		h.remote.held = [channelId];
		h.remote.lastDaemonStream.write(
			Buffer.from(encodeFrame({ type: "ERROR", code: "DISPLACED", message: "replaced" })),
		);
		await until("the displaced agent is removed", () => agentOf(h) === undefined);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });

		expect((await connected(h)).usedRemoteDaemon).toBe(true);
		h.sm.handleInput(h.window.id, channelId, Buffer.from("echo same channel\r"));
		await until(
			"the daemon received input on the original channel",
			() => h.remote.inputs.length === 1,
		);
		expect(h.remote.inputs).toEqual([{ channelId, text: "echo same channel\r" }]);
		expect(h.remote.spawns).toBe(1);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
	});

	it("discards inventory completed on a displaced automatic link (#1259)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no daemon terminal");
		h.remote.held = [channelId];
		h.remote.holdsList = true;
		h.remote.dropLinks();
		await until("the automatic recovery is reading inventory", () => h.remote.listStream !== null);
		const stream = h.remote.listStream;
		const recovering = agentOf(h);
		if (!stream || !recovering) throw new Error("no inventory link");
		let closed = false;
		recovering.on("close", () => {
			closed = true;
		});
		// Its empty list is followed by the daemon's displacement in the same read.
		stream.write(
			Buffer.concat([
				Buffer.from(encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 })),
				Buffer.from(encodeFrame({ type: "ERROR", code: "DISPLACED", message: "replaced" })),
			]),
		);
		await until(
			"the displaced recovery settles",
			() =>
				closed && !h.ctx.agents.has(h.host.id) && !h.ctx.reconnectAbortControllers.has(h.host.id),
		);
		expect(h.remote.connections).toBe(2);
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
		expect(h.metaDal.getChannel(channelId)?.status).toBe("live");
		expect(h.remote.destroys).toEqual([]);
	});

	it("keeps a restored daemon session when Disconnect cancels Connect (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		if (sessionId === undefined) throw new Error("no session");
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		await h.sm.startup();
		expect(sessionOf(h)?.sshTerminalsKept).toBeUndefined();
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("orphan");
		const route = routeOf(h, h.host);
		h.ctx.metaDal.updateHostFingerprint(h.host.id, otherFingerprint(), route);
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await until("Connect waits for host-key approval", () =>
			h.heard.some((m) => m.type === "HOST_VERIFY"),
		);

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
		await expect(outcome.done).resolves.toBe(false);
		expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("orphan");
		h.ctx.metaDal.updateHostFingerprint(h.host.id, HOST_FINGERPRINT, route);
		await connected(h);
		h.sm.handleInput(h.window.id, channelId, Buffer.from("echo recovered\r"));
		await until("the daemon received input after recovery", () => h.remote.inputs.length === 1);
		expect(h.remote.inputs).toEqual([{ channelId, text: "echo recovered\r" }]);
		expect(h.remote.destroys).toEqual([]);
	});

	it.each([
		{ stored: true, inherited: false, keeps: true },
		{ stored: false, inherited: true, keeps: false },
		{ stored: null, inherited: true, keeps: true },
		{ stored: null, inherited: false, keeps: false },
	])(
		"uses stored $stored and global $inherited when a restored transport is unknown (#1233)",
		async ({ stored, inherited, keeps }) => {
			const h = await hubWith({ daemon: true, os: "linux", daemonDefault: inherited });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			const sessionId = sessionOf(h)?.id;
			if (channelId === null || sessionId === undefined) throw new Error("no started terminal");
			await expireAfterRejectedReconnect(h);
			await h.sm.startup();
			expect(sessionOf(h)?.sshTerminalsKept).toBeUndefined();
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("orphan");
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: stored });
			h.sshMgr.scheduleReconnect(h.host.id, sessionId, 0, Date.now() - 300_000);
			expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe(keeps ? "disconnected" : "closed");
			expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe(keeps ? "orphan" : "dead");
		},
	);

	it.each([
		{ stored: null, cached: false },
		{ stored: false, cached: true },
	])(
		"uses stored $stored over the global Yes for Attach after a hub restart (#1233)",
		async ({ stored, cached }) => {
			const h = await hubWith({ daemon: true, os: "linux", daemonDefault: true });
			await connected(h);
			const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (!channelId) throw new Error("no started terminal");
			h.remote.held = [channelId];
			h.remote.answerHeldAttach = true;
			await expireAfterRejectedReconnect(h);
			await h.sm.startup();
			expect(sessionOf(h)?.sshTerminalsKept).toBeUndefined();
			h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: stored });
			await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
			expect(h.heard).toContainEqual(
				expect.objectContaining({ type: "ATTACH_OK", channelId, cached }),
			);
			expect(h.remote.attaches).toEqual(cached ? [] : [channelId]);
			expect(h.remote.connections).toBe(cached ? 2 : 3);
		},
	);

	it("asks before Disconnect ends a terminal from a lost stdio fallback (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "windows" });
		h.remote.daemonSocket = "silent";
		h.remote.detach = "breakaway-refused";
		expect((await connected(h)).reachedThrough).toBe("stdio");
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no started terminal");
		h.remote.dropLinks();
		await until("the lost link schedules a retry", () => h.ctx.reconnectTimers.has(h.host.id));

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "terminals-would-end", terminals: 1 });
		await expect(h.sm.handleAttach(h.window.id, channelId)).resolves.toBe(true);
		expect(h.heard).toContainEqual(
			expect.objectContaining({ type: "ATTACH_OK", channelId, cached: true }),
		);
		expect(h.remote.connections).toBe(1);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
		expect(h.sm.disconnectHost(h.host.id, { force: true })).toEqual({
			kind: "disconnected",
			ended: 1,
		});
		expect(h.ctx.metaDal.getChannel(channelId)).toMatchObject({
			status: "dead",
			endReason: "stopped",
		});
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
	});

	it("stores Yes when asked to keep and connect a known daemon under No (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no started terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });

		expect(await keptAndConnected(h)).toBe(true);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(true);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
		expect(h.remote.spawns).toBe(1);
		expect(h.remote.destroys).toEqual([]);
	});

	it.each(["immediately", "at its key question"] as const)(
		"closes a first connection cancelled %s (#1233)",
		async (timing) => {
			const h = await hubWith({ daemon: true, pinned: false, os: "linux" });
			const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			if (timing === "at its key question") {
				await until("first Connect waits for its host key", () =>
					h.heard.some((message) => message.type === "HOST_VERIFY"),
				);
			}
			const id = sessionOf(h)?.id;
			if (id === undefined) throw new Error("no starting session");
			expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
			const heardAtDisconnect = h.heard.length;
			await expect(outcome.done).resolves.toBe(false);
			expect(h.heard.slice(heardAtDisconnect)).not.toContainEqual(
				expect.objectContaining({ type: "SESSION_STATE", sessionId: id }),
			);
			expect(h.ctx.metaDal.getSession(id)?.status).toBe("closed");
			expect(sessionOf(h)).toBeUndefined();
			expect(h.ctx.acquisitions.has(h.host.id)).toBe(false);
		},
	);

	it("verifies the relay again when recovering held terminals (#1233)", async () => {
		const h = await hubWith({ daemon: true, refusesForwarding: true, os: "linux" });
		const pinned = "c".repeat(64);
		h.remote.installedAgentSha = pinned;
		h.ctx.metaDal.updateHostAgentSha256(h.host.id, pinned);
		expect((await connected(h)).reachedThrough).toBe("relay");
		const channelId = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (channelId === null) throw new Error("no spawned terminal");
		h.remote.held = [channelId];
		await expireAfterRejectedReconnect(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: false });
		h.remote.installedAgentSha = "d".repeat(64);
		const relays = h.remote.relays;
		const commandsBefore = h.remote.execs.length;
		const launches = startingCommands(h);
		const deployments = deployMock.mock.calls.length;
		const outcome = h.sm.connectHost(h.host.id);
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await expect(outcome.done).resolves.toBe(false);
		const attempted = h.remote.execs.slice(commandsBefore);
		expect(attempted.some((command) => command.startsWith("sha256sum "))).toBe(true);
		expect(attempted.some((command) => command.includes("--attach"))).toBe(false);
		expect(h.remote.relays).toBe(relays);
		expect(startingCommands(h)).toEqual(launches);
		expect(deployMock.mock.calls).toHaveLength(deployments);
		expect(h.ctx.metaDal.getChannel(channelId)?.status).toBe("live");
	});

	it("restores retries if an admitted stop loses the link and cannot save its result (#1233)", async () => {
		const h = await hubWith({ daemon: true });
		h.remote.acknowledgesStop = true;
		h.remote.dropsOnStop = true;
		await connected(h);
		const [terminal] = terminalsOn(h, 1);
		if (terminal === undefined) throw new Error("no daemon terminal");
		const failure = vi.spyOn(h.ctx.metaDal, "updateHost").mockImplementation(() => {
			throw new Error("SQLITE_IOERR");
		});
		try {
			await expect(
				h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: false }),
			).resolves.toMatchObject({ kind: "error", code: "INTERNAL_ERROR" });
			expect(h.remote.stops).toEqual([false]);
			expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(true);
			expect(h.ctx.metaDal.getChannel(terminal)?.status).toBe("live");
		} finally {
			failure.mockRestore();
		}
	});

	it("queues a retry before five minutes and rejects a mismatched session ID at the deadline (#1233)", async () => {
		const h = await hubWith({ daemon: false });
		await connected(h);
		const sessionId = sessionOf(h)?.id;
		if (sessionId === undefined) throw new Error("no session");
		const terminal = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		if (terminal === null) throw new Error("no spawned terminal");
		h.remote.dropLinks();
		await until("the lost link schedules a reconnect", () => h.ctx.reconnectTimers.has(h.host.id));
		const cancelTimer = () => {
			clearTimeout(h.ctx.reconnectTimers.get(h.host.id));
			h.ctx.reconnectTimers.delete(h.host.id);
		};
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			cancelTimer();
			h.sshMgr.scheduleReconnect(h.host.id, sessionId, 0, now - 299_999);
			expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(true);
			cancelTimer();
			h.sshMgr.scheduleReconnect(h.host.id, generateId(), 0, now - 300_000);
			expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(terminal)?.status).toBe("live");
			h.sshMgr.scheduleReconnect(h.host.id, sessionId, 0, now - 300_000);
			expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);
			expect(h.ctx.metaDal.getSession(sessionId)?.status).toBe("closed");
			expect(h.ctx.metaDal.getChannel(terminal)?.status).toBe("dead");
		} finally {
			clock.mockRestore();
			cancelTimer();
		}
	});

	it("ignores an old retry that fails after its session was closed and replaced (#1233)", async () => {
		const h = await hubWith({ daemon: false, os: "linux" });
		await connected(h);
		const oldSession = sessionOf(h);
		if (!oldSession) throw new Error("no original session");
		let retryStarted = false;
		let allowFailure = (): void => {};
		const failRetry = new Promise<void>((resolve) => {
			allowFailure = resolve;
		});
		const originalNow = Date.now();
		let elapsed = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => originalNow + elapsed);
		vi.spyOn(SshAgent.prototype, "start").mockImplementationOnce(async () => {
			retryStarted = true;
			await failRetry;
			throw new Error("the old connection failed late");
		});
		try {
			h.remote.dropLinks();
			await until("the original retry is queued", () => h.ctx.reconnectTimers.has(h.host.id));
			await until("the original retry enters its SSH attempt", () => retryStarted);
			elapsed = 300_000;
			expect(await h.sm.closeSession(oldSession.id)).toBe("closed");
			await connected(h);
			const replacement = sessionOf(h);
			const terminal = await h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
			if (!replacement || terminal === null) throw new Error("no replacement terminal");
			expect(replacement.id).not.toBe(oldSession.id);
			h.remote.dropLinks();
			await until("the replacement's own retry is queued", () =>
				h.ctx.reconnectTimers.has(h.host.id),
			);
			const replacementRetry = h.ctx.reconnectTimers.get(h.host.id);

			allowFailure();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(h.ctx.metaDal.getSession(replacement.id)?.status).toBe("disconnected");
			expect(h.ctx.metaDal.getChannel(terminal)?.status).toBe("live");
			expect(h.ctx.reconnectTimers.get(h.host.id)).toBe(replacementRetry);
		} finally {
			allowFailure();
			clock.mockRestore();
		}
	});

	it("is still reconnected after a lost link", async () => {
		const h = await hubWith({ daemon: true });
		const first = await connected(h);

		// The host ends the connection: the hub did not ask for it.
		await h.remote.close();
		await until("the connection to end", () => !first.connected);

		const timer = h.ctx.reconnectTimers.get(h.host.id);
		expect(timer, "the loss scheduled a reconnect").toBeDefined();
		expect(sessionOf(h)?.status).toBe("disconnected");
		expect(sessionStates(h).at(-1)?.disconnectedByUser).toBeUndefined();
		// Nothing more is under test once the reconnect is seen waiting.
		clearTimeout(timer);
		h.ctx.reconnectTimers.delete(h.host.id);
	});
});

describe("downloads from a host hold its connection (#840)", { timeout: 20_000 }, () => {
	it("an open download holds the host", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		h.sm.setTransfers({ activeOn: () => 0, interruptOn: () => {} });
		const release = h.sm.downloadOpened(h.host.id);
		expect(h.sm.disconnectHost(h.host.id)).toEqual({
			kind: "transfers-would-stop",
			transfers: 1,
			downloads: 1,
		});
		expect(transfersText(0, 1)).toBe("1 download");
		expect(transfersText(1, 2)).toBe("1 upload and 2 downloads");
		release();
		release();
		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
	});

	it("downloads hold their host: the responses of one count once, by its token and id", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const folder = [
			h.sm.downloadOpened(h.host.id, "token-a folder"),
			h.sm.downloadOpened(h.host.id, "token-a folder"),
		];
		const other = h.sm.downloadOpened(h.host.id, "token-b folder");
		expect(h.sm.disconnectHost(h.host.id)).toEqual({
			kind: "transfers-would-stop",
			transfers: 2,
			downloads: 2,
		});
		expect(transfersText(0, 2)).toBe("2 downloads");
		folder[0]?.();
		other();
		// Its other response is still open.
		expect(h.sm.disconnectHost(h.host.id)).toMatchObject({ downloads: 1 });
		const alone = [h.sm.downloadOpened(h.host.id), h.sm.downloadOpened(h.host.id)];
		expect(h.sm.disconnectHost(h.host.id)).toMatchObject({ downloads: 3 });
		for (const release of [...alone, ...folder]) release();
		// Two of one token, then the same one of two hosts.
		const two = ["token-a folder", "token-a other"].map((id) => h.sm.downloadOpened(h.host.id, id));
		h.sm.downloadOpened("01K840OTHER000000000000001", "token-a folder");
		expect(h.sm.disconnectHost(h.host.id)).toMatchObject({ downloads: 2 });
		for (const release of two) release();
		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
	});

	it("downloads hold their host: an archive being sent is one, and none once it ended", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const server = Fastify({ logger: false });
		const tickets = new DownloadTickets();
		const bytes = new PassThrough();
		const look = { size: 4, mtime: "0", unit: "s" as const };
		const open = vi.fn(async () => ({
			look,
			read: async () => bytes,
			recheck: async () => look,
			close: async () => {},
		}));
		takeArchiveTickets(server, tickets);
		registerFileArchiveRoutes(server, {
			tickets,
			files: {
				hostOf: () => ({ hostId: h.host.id, hostType: "ssh" }),
				archiveReader: async () => ({ open, answers: async () => true }),
			},
			responseOpen: (hostId) => h.sm.downloadOpened(hostId),
			responseOpening: (hostId) => h.sm.downloadOpening(hostId),
		});
		try {
			const url = `/api/hosts/${h.host.id}/files/archive`;
			const file = (dest: string) => ({ source: `/${dest}`, dest, kind: "file" });
			const asked = await server.inject({
				method: "POST",
				url: `${url}-ticket`,
				payload: { name: "a.zip", entries: [file("a")], skipped: [] },
			});
			expect(asked.statusCode, asked.body).toBe(200);
			const archive = server
				.inject({ method: "GET", url: `${url}?ticket=${asked.json().ticket}` })
				.then((response) => response);
			await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
			expect(h.sm.disconnectHost(h.host.id)).toEqual({
				kind: "transfers-would-stop",
				transfers: 1,
				downloads: 1,
			});
			bytes.end("data");
			expect((await archive).statusCode).toBe(200);
			expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "disconnected", ended: 0 });
		} finally {
			bytes.end();
			await server.close();
		}
	});

	it("downloads hold their host: once closed, or only being opened, one is in no question", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const release = h.sm.downloadOpened(h.host.id, "token-a folder");
		expect(h.sm.deleteHost(h.host.id)).toMatchObject({
			kind: "refused",
			code: "TRANSFERS_RUNNING",
			transfers: 1,
		});
		const endOpening = h.sm.downloadOpening(h.host.id);
		release();
		expect(h.sm.deleteHost(h.host.id)).toEqual({ kind: "deleted" });
		endOpening();
	});
});

describe("uploads to a host hold its connection (#833)", { timeout: 20_000 }, () => {
	/** `count` uploads running to the host until a gesture interrupts them. */
	function uploads(h: Harness, count: number): { interrupted: string[] } {
		let running = count;
		const interrupted: string[] = [];
		h.sm.setTransfers({
			activeOn: (hostId) => (hostId === h.host.id ? running : 0),
			interruptOn: (hostId) => {
				interrupted.push(hostId);
				running = 0;
			},
		});
		return { interrupted };
	}

	it("Disconnect and Reconnect say how many would stop, and interrupt them once told", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const running = uploads(h, 2);

		expect(h.sm.disconnectHost(h.host.id)).toEqual({ kind: "transfers-would-stop", transfers: 2 });
		expect(h.sm.reconnectHost(h.host.id, { clientId: h.window.id })).toEqual({
			kind: "transfers-would-stop",
			transfers: 2,
		});
		expect(agentOf(h)).toBeDefined();
		expect(running.interrupted).toEqual([]);

		expect(h.sm.disconnectHost(h.host.id, { force: true })).toEqual({
			kind: "disconnected",
			ended: 0,
		});
		expect(running.interrupted).toEqual([h.host.id]);
		expect(agentOf(h)).toBeUndefined();
	});

	it("counts them beside the terminals that would end, in one answer", async () => {
		const h = await hubWith({ daemon: false });
		await connected(h);
		terminalsOn(h, 1);
		uploads(h, 1);
		expect(h.sm.disconnectHost(h.host.id)).toEqual({
			kind: "terminals-would-end",
			terminals: 1,
			transfers: 1,
		});
	});

	it("DELETE /api/sessions/:id stops them only when forced", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const running = uploads(h, 1);
		const sessionId = sessionOf(h)?.id ?? "";
		expect(await h.sm.closeSession(sessionId)).toEqual({ transfersWouldStop: 1 });
		expect(agentOf(h)).toBeDefined();
		expect(await h.sm.closeSession(sessionId, { force: true })).toBe("closed");
		expect(running.interrupted).toEqual([h.host.id]);
		expect(sessionOf(h)).toBeUndefined();
	});

	it("Stop keeping and Replace refuse until told the uploads stop", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const running = uploads(h, 1);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ kind: "error", code: "TRANSFERS_WOULD_STOP", transfers: 1 });
		expect(await h.sm.replaceAgent(h.host.id)).toMatchObject({
			replaced: false,
			code: "TRANSFERS_WOULD_STOP",
			transfers: 1,
		});
		expect(h.remote.stops).toEqual([]);
		expect(running.interrupted).toEqual([]);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, {
				endTerminals: false,
				force: false,
				stopTransfers: true,
			}),
		).toMatchObject({ kind: "done", response: { outcome: "stopped" } });
		expect(running.interrupted).toEqual([h.host.id]);
	});

	it("an upload connects a host through the acquisition, a host its user disconnected included", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		h.sm.disconnectHost(h.host.id);
		expect(agentOf(h)).toBeUndefined();
		await expect(h.sm.connectForTransfer(h.host.id, h.window.id)).resolves.toEqual({
			connected: true,
		});
		expect(agentOf(h)).toBeDefined();
		expect(h.sm.getStateSnapshot().userDisconnectedHosts).toBeUndefined();
	});

	it("says why it could not connect for an upload: a host key not accepted (#860)", async () => {
		const h = await hubWith({ daemon: false, pinned: false });
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "HOST_VERIFY") {
				queueMicrotask(() =>
					h.sm.handleHostVerifyResponse((msg as HostVerifyMessage).promptId, "reject", h.window.id),
				);
			}
		};
		await expect(h.sm.connectForTransfer(h.host.id, h.window.id)).resolves.toEqual({
			connected: false,
			reason: "host_key_not_accepted",
		});
		expect(agentOf(h)).toBeUndefined();
	});

	it("says why it could not connect for an upload: a passphrase asked of the window, and not given (#860)", async () => {
		const h = await hubWith({ daemon: false, keyPath: ENCRYPTED_KEY_PATH });
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "AUTH_PROMPT") {
				const prompt = msg as AuthPromptMessage;
				queueMicrotask(() =>
					h.sm.handleAuthPromptResponse(h.window.id, {
						hostId: prompt.hostId,
						secret: null,
						promptId: prompt.promptId,
						deliveryEpoch: prompt.deliveryEpoch,
					}),
				);
			}
		};
		await expect(h.sm.connectForTransfer(h.host.id, h.window.id)).resolves.toEqual({
			connected: false,
			reason: "needs_passphrase",
		});
		expect(h.heard.filter((m) => m.type === "AUTH_PROMPT")).toMatchObject([
			{ promptType: "passphrase" },
		]);
		expect(agentOf(h)).toBeUndefined();
	});

	it("tells the uploads when a host's agent connects, lists the interrupted ones in STATE_SYNC, and has them saved as the hub quits (#860)", async () => {
		const h = await hubWith({ daemon: true });
		const told: string[] = [];
		let saved = 0;
		const entry = {
			transferId: "01HZ0000000000000000000TR1",
			channelId: "01HZ0000000000000000000CH1",
			hostId: h.host.id,
			dir: "/srv",
			state: "interrupted" as const,
			totals: { files: 1, bytes: 10, acked: 4, states: { interrupted: 1 } },
			updatedAt: "2026-11-06T00:00:00.000Z",
			fromThisDevice: true,
		};
		const viewers: (string | null | undefined)[] = [];
		h.sm.setTransfers({
			activeOn: () => 0,
			interruptOn: () => {},
			hostConnected: (hostId) => told.push(hostId),
			saveNow: () => {
				saved++;
			},
			interruptedUploads: (viewerTokenId) => {
				viewers.push(viewerTokenId);
				return [entry];
			},
		});
		await connected(h);
		await until("the uploads are told", () => told.length > 0);
		expect(told).toEqual([h.host.id]);
		// Listed for the window that reads them: whether each is from its device (#837).
		expect(h.sm.getStateSnapshot("tok-a").transfers).toEqual([entry]);
		expect(viewers).toEqual(["tok-a"]);
		h.sm.beginQuit();
		expect(saved).toBe(1);
	});
});

describe("Stop keeping (#674)", { timeout: 20_000 }, () => {
	it("stops the daemon, ends two terminals and saves No", async () => {
		const h = await hubWith({ daemon: true });
		await connected(h);
		const ids = terminalsOn(h, 2);
		expect(h.heard.filter((m) => m.type === "SESSION_STATE").at(-1)).toMatchObject({
			connectedThroughRemoteDaemon: true,
		});
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 2 });
		expect(h.remote.stops).toEqual([]);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: false }),
		).toMatchObject({
			kind: "done",
			response: { outcome: "stopped", ended: 2, host: { sshRemoteDaemon: false } },
		});
		expect(h.remote.stops).toEqual([false]);
		for (const id of ids)
			expect(h.ctx.metaDal.getChannel(id)).toMatchObject({ status: "dead", endReason: "stopped" });
		expect(sessionStates(h).at(-1)).toMatchObject({ status: "closed" });
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
	});
});

// ─── A meta.db failure does not stop what ends the recordings (#80) ─────────

describe("the recordings when meta.db fails around a stop or a lost link (#80)", {
	timeout: 25_000,
}, () => {
	/** A terminal of the connected host, recorded. */
	function recordedOn(h: Harness): { terminal: string; id: string } {
		const [terminal] = terminalsOn(h, 1);
		if (terminal === undefined) throw new Error("no terminal");
		h.sm.recorder.startAutomatic({
			channelId: terminal,
			hostId: h.host.id,
			hostLabel: h.host.label,
			cols: 80,
			rows: 24,
		});
		return { terminal, id: h.sm.recordingIdOf(terminal) ?? "" };
	}

	// A confirmed stop lets go of the agent, then announces the session; with a
	// refusal of socket forwarding remembered (#765), that announcement reads the
	// host, a read that can throw. Mutation caught: the announcement in
	// releaseAgent left unguarded: the throw stops the stop's own callback, the
	// stop never completes, and its terminal's recording stays open.
	it.each([
		["Replace", (h: Harness) => h.sm.replaceAgent(h.host.id, { force: true }), { replaced: true }],
		[
			"Stop keeping",
			(h: Harness) => h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: false }),
			{ kind: "done", response: { outcome: "stopped" } },
		],
	])(
		"%s completes and ends the recording gone when the session's announcement cannot read the host",
		async (_what, stop, outcome) => {
			const h = await hubWith({ daemon: true });
			await connected(h);
			const { terminal, id } = recordedOn(h);
			h.ctx.socketForwardingRefusals.set(h.host.id, "a route seen refused");
			const read = h.ctx.metaDal.getHost.bind(h.ctx.metaDal);
			const failing = vi.spyOn(h.ctx.metaDal, "getHost").mockImplementation((hostId) => {
				if (new Error().stack?.includes("announceSessionState")) {
					throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
				}
				return read(hostId);
			});
			try {
				expect(await stop(h)).toMatchObject(outcome);
			} finally {
				failing.mockRestore();
			}
			expect(h.sm.recorder.listed(id)?.end_reason).toBe("gone");
			expect(h.sm.recordingIdOf(terminal)).toBeNull();
		},
	);

	// A lost link announces its session disconnected, a status write that can
	// throw, then schedules the reconnect, which starts a stdio host's terminal
	// again: its recording ends `restarted`. Mutation caught: the write left
	// unguarded in the close handler: the throw skips the reconnect, and the
	// recording stays open.
	it("reconnects a lost stdio link and ends the recording restarted when its disconnected status cannot be written", async () => {
		const h = await hubWith({ daemon: false });
		const first = await connected(h);
		const { terminal, id } = recordedOn(h);
		const write = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
		const failing = vi
			.spyOn(h.ctx.metaDal, "updateSessionStatus")
			.mockImplementation((sessionId, status) => {
				if (status === "disconnected") {
					throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
				}
				return write(sessionId, status);
			});
		try {
			h.remote.dropLinks();
			await until("the connection to end", () => !first.connected);
			await until(
				"the reconnect starts the terminal again",
				() => h.sm.recordingIdOf(terminal) === null,
				10_000,
			);
		} finally {
			failing.mockRestore();
		}
		expect(h.sm.recorder.listed(id)?.end_reason).toBe("restarted");
		expect(h.sm.recordingIdOf(terminal)).toBeNull();
	});
});

// ─── A stop counts only once the daemon says it took it (#700) ───────────────

describe("STOP_ACCEPTED over a remote daemon (#700)", { timeout: 20_000 }, () => {
	it("Replace reads a link that drops after STOP, with no STOP_ACCEPTED, as not confirmed", async () => {
		const h = await hubWith({ daemon: true });
		h.remote.acknowledgesStop = true;
		h.remote.dropsOnStop = true;
		await connected(h);
		const ids = terminalsOn(h, 1);
		expect(await h.sm.replaceAgent(h.host.id, { force: true })).toEqual({
			replaced: false,
			message: "The connection ended without confirming the agent stopped.",
		});
		expect(h.remote.stops).toEqual([true]);
		for (const id of ids) {
			expect(endsOf(h, id)).toEqual([]);
			expect(h.ctx.metaDal.getChannel(id)?.endReason).toBeUndefined();
		}
	});

	it("stop-keeping reads it so too, and leaves the agent possibly running", async () => {
		const h = await hubWith({ daemon: true });
		h.remote.acknowledgesStop = true;
		h.remote.dropsOnStop = true;
		await connected(h);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: true }),
		).toMatchObject({ kind: "done", response: { outcome: "disabled_not_stopped" } });
	});

	it("stop-keeping reads the close after STOP_ACCEPTED as the stop", async () => {
		const h = await hubWith({ daemon: true });
		h.remote.acknowledgesStop = true;
		await connected(h);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: false }),
		).toMatchObject({ kind: "done", response: { outcome: "stopped" } });
	});
});

describe("A remote daemon that refuses AUTH (#1135)", { timeout: 20_000 }, () => {
	it("stops dialling until the user connects", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.refusesAuth = true;
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(`not connecting: ${outcome.kind}`);
		const connectedOnce = await outcome.done;

		// The first automatic reconnect starts after 1s; allow its whole dial to finish.
		await new Promise((resolve) => setTimeout(resolve, 1_800));
		expect(h.remote.connections).toBe(1);
		expect(connectedOnce).toBe(false);
		expect(errorsHeard(h)).toContainEqual(
			expect.objectContaining({
				code: "AGENT_REFUSED_HUB",
				message: expect.stringMatching(/^The agent on this host refused this hub\./),
			}),
		);
		expect(h.ctx.userDisconnectedHosts.has(h.host.id)).toBe(true);
		expect(h.ctx.reconnectTimers.has(h.host.id)).toBe(false);

		h.remote.refusesAuth = false;
		await connected(h);
		expect(h.remote.connections).toBe(2);
		expect(h.ctx.userDisconnectedHosts.has(h.host.id)).toBe(false);
	});

	it("answers the spawn that reached a refusing daemon", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const [ended, survivor] = terminalsOn(h, 2);
		if (ended === undefined || survivor === undefined) throw new Error("not enough terminals");
		await h.sm.destroyChannel(ended);
		h.sm.disconnectHost(h.host.id, { force: true });
		h.remote.refusesAuth = true;

		await expect(
			h.sm.handleSpawn(h.window.id, {
				type: "SPAWN",
				hostId: h.host.id,
				reuseChannelId: ended,
				requestId: "spawn-auth-refusal",
			}),
		).resolves.toBeNull();

		expect(h.ctx.agents.has(h.host.id)).toBe(false);
		expect(h.ctx.sessions.get(h.host.id)?.status).toBe("disconnected");
		expect(h.ctx.channels.get(survivor)?.status).toBe("live");
		expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);

		const answered = errorsHeard(h).filter(
			(error) => error.code === "AGENT_REFUSED_HUB" && error.requestId === "spawn-auth-refusal",
		);
		expect(answered).toEqual([
			expect.objectContaining({
				hostId: h.host.id,
				channelId: ended,
				message: expect.stringMatching(/^The agent on this host refused this hub\./),
			}),
		]);
	});

	it("closes a freshly created session when adoption refuses it", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.refusesAuth = true;

		await expect(
			h.sm.handleSpawn(h.window.id, {
				type: "SPAWN",
				hostId: h.host.id,
				requestId: "spawn-fresh-auth-refusal",
			}),
		).resolves.toBeNull();

		expect(h.ctx.agents.has(h.host.id)).toBe(false);
		expect(h.ctx.sessions.has(h.host.id)).toBe(false);
		expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);
	});

	it("keeps a restart during a refusing adoption on the normal failure path", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const [id] = terminalsOn(h, 1);
		if (id === undefined) throw new Error("no terminal");
		const lifecycle = (
			h.sm as unknown as {
				lifecycle: { adoptionSettled(hostId: string): Promise<void> | undefined };
			}
		).lifecycle;
		vi.spyOn(lifecycle, "adoptionSettled").mockReturnValue(
			Promise.reject(new AgentRefusedHub("not this hub")),
		);

		await expect(h.sm.restartChannel(id, h.window.id)).resolves.toBe(false);
	});
});

// ─── Keep the agent left here and connect (#701) ────────────────────────────

/** A host stored No whose daemon a hub left running, with the OS known. */
async function leftOn(
	options: { os?: "linux" | "darwin" | "windows" | null; stored?: boolean | null } = {},
): Promise<Harness> {
	return hubWith({
		daemon: true,
		stored: options.stored === undefined ? false : options.stored,
		os: options.os === undefined ? "linux" : options.os,
	});
}

/** The menu's "Keep the agent left here and connect". */
function keepAndConnect(h: Harness, onHostStored?: () => void) {
	return h.sm.connectHost(h.host.id, {
		clientId: h.window.id,
		daemonOnly: true,
		...(onHostStored !== undefined && { onHostStored }),
	});
}

async function keptAndConnected(h: Harness): Promise<boolean> {
	const outcome = keepAndConnect(h);
	if (outcome.kind !== "connecting") throw new Error(`not connecting: ${outcome.kind}`);
	return outcome.done;
}

function errorsHeard(h: Harness): Array<{
	code?: string;
	message?: string;
	hostId?: string;
	channelId?: string;
	requestId?: string;
}> {
	return h.heard
		.filter((m) => m.type === "ERROR")
		.map(
			(m) =>
				m as {
					code?: string;
					message?: string;
					hostId?: string;
					channelId?: string;
					requestId?: string;
				},
		);
}

/** Commands that would deploy, launch a daemon or run the agent on stdio. */
function startingCommands(h: Harness): string[] {
	return h.remote.execs.filter((c) => c.includes("--daemon") || c.includes("--stdio"));
}

const deployMock = vi.mocked(deployAgentIfNeeded);

describe("Keep the agent left here and connect (#701)", { timeout: 20_000 }, () => {
	it("controls: a plain connect deploys, and on a Yes host with no daemon launches one", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.daemonSocket = "silent";
		const before = deployMock.mock.calls.length;
		await connected(h);
		expect(deployMock.mock.calls.length).toBeGreaterThan(before);
		expect(h.remote.execs.some((c) => c.includes("--daemon"))).toBe(true);
	});

	it("says no agent runs where nothing listens, and starts, deploys and stores nothing", async () => {
		const h = await leftOn();
		h.remote.daemonSocket = "silent";
		const before = deployMock.mock.calls.length;
		expect(await keptAndConnected(h)).toBe(false);
		expect(errorsHeard(h)).toContainEqual(
			expect.objectContaining({
				code: "NO_AGENT_RUNNING",
				message: "No Lasterm agent is running on this host.",
			}),
		);
		expect(deployMock.mock.calls.length).toBe(before);
		expect(startingCommands(h)).toEqual([]);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
	});

	it("relays only through an agent it can verify, and runs nothing it cannot (#755)", async () => {
		const h = await leftOn();
		h.ctx.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
		h.remote.daemonSocket = "refusing";
		const before = deployMock.mock.calls.length;
		expect(await keptAndConnected(h)).toBe(false);
		expect(errorsHeard(h)).toContainEqual(
			expect.objectContaining({
				code: "DAEMON_UNREACHABLE",
				message:
					"Lasterm could not reach an agent on this host: its relay failed: no Lasterm agent was found on this host.",
			}),
		);
		expect(startingCommands(h)).toEqual([]);
		// Never the bare `lasterm-agent` of PATH (#43).
		expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([]);
		expect(deployMock.mock.calls.length).toBe(before);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
	});

	it("says it cannot tell when the host cannot say what listens", async () => {
		const h = await leftOn();
		h.remote.daemonSocket = "unknown";
		expect(await keptAndConnected(h)).toBe(false);
		expect(errorsHeard(h)).toContainEqual(expect.objectContaining({ code: "DAEMON_UNREACHABLE" }));
		expect(startingCommands(h)).toEqual([]);
	});

	it("reaches a daemon on the retry a listening socket earns", async () => {
		const h = await leftOn();
		h.remote.rejectsOpens = 1;
		expect(await keptAndConnected(h)).toBe(true);
		expect(errorsHeard(h)).toEqual([]);
	});

	it("takes up what the daemon holds, stores Yes and says so, then stops it with today's consent", async () => {
		const h = await leftOn();
		h.remote.held = [];
		const stored = vi.fn();
		const before = deployMock.mock.calls.length;
		const outcome = keepAndConnect(h, stored);
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		expect(await outcome.done).toBe(true);
		expect(agentOf(h)?.usedRemoteDaemon).toBe(true);
		expect(deployMock.mock.calls.length).toBe(before);
		expect(startingCommands(h)).toEqual([]);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(true);
		expect(stored).toHaveBeenCalledOnce();
		terminalsOn(h, 1);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 1 });
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: false }),
		).toMatchObject({
			kind: "done",
			response: { outcome: "stopped", host: { sshRemoteDaemon: false } },
		});
	});

	it("takes up the terminals this hub records there, and destroys what it has no record of", async () => {
		const h = await leftOn();
		expect(await keptAndConnected(h)).toBe(true);
		const [recorded] = terminalsOn(h, 1);
		if (recorded === undefined) throw new Error("no terminal");
		h.sm.disconnectHost(h.host.id, { force: true });
		await until("disconnected", () => agentOf(h) === undefined);
		const unknown = generateId();
		h.remote.held = [recorded, unknown];
		expect(await keptAndConnected(h)).toBe(true);
		expect(h.ctx.channels.get(recorded)?.status).not.toBe("dead");
		await until("the unknown terminal is destroyed", () => h.remote.destroys.includes(unknown));
		expect(h.remote.destroys).not.toContain(recorded);
	});

	/**
	 * A recorded terminal of a host kept and connected, then disconnected,
	 * whose daemon no longer holds it: the next daemon-only list leaves it out.
	 */
	async function recordedAndLeftOut(): Promise<{ h: Harness; gone: string; id: string }> {
		const h = await leftOn();
		expect(await keptAndConnected(h)).toBe(true);
		const [gone] = terminalsOn(h, 1);
		if (gone === undefined) throw new Error("no terminal");
		h.sm.recorder.startAutomatic({
			channelId: gone,
			hostId: h.host.id,
			hostLabel: "pi",
			cols: 80,
			rows: 24,
		});
		const id = h.sm.recordingIdOf(gone) ?? "";
		h.sm.disconnectHost(h.host.id, { force: true });
		await until("disconnected", () => agentOf(h) === undefined);
		h.remote.held = [];
		return { h, gone, id };
	}

	// The list is the host's once Yes is stored: a terminal it leaves out ends its
	// recording before the session's status write, which can throw (#80).
	// Mutation caught: that recording ended only in the judgement after the
	// write, so a failing write leaves it open.
	it("ends the recording of a terminal its list leaves out, even when the session's status cannot be written", async () => {
		const { h, gone, id } = await recordedAndLeftOut();
		const write = h.ctx.metaDal.updateSessionStatus.bind(h.ctx.metaDal);
		const failing = vi
			.spyOn(h.ctx.metaDal, "updateSessionStatus")
			.mockImplementation((sessionId, status) => {
				if (status === "active") throw new Error("SQLITE_IOERR");
				return write(sessionId, status);
			});
		try {
			expect(await keptAndConnected(h)).toBe(false);
		} finally {
			failing.mockRestore();
		}
		expect(h.sm.recorder.listed(id)?.end_reason).toBe("gone");
		expect(h.sm.recordingIdOf(gone)).toBeNull();
	});

	// The same list, as soon as it arrived and the attempt is still this one:
	// before the host's read that checks its destination and the Yes write,
	// either of which can throw on meta.db and fail the attempt (#80). Mutation
	// caught: the recordings ended after that read and write, in the caller, so
	// a failing one leaves the recording open.
	it.each([
		[
			"the host's read",
			(h: Harness) => {
				const read = h.ctx.metaDal.getHost.bind(h.ctx.metaDal);
				return vi.spyOn(h.ctx.metaDal, "getHost").mockImplementation((hostId) => {
					if (new Error().stack?.includes("keepTheDaemonReached")) {
						throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
					}
					return read(hostId);
				});
			},
		],
		[
			"the Yes write",
			(h: Harness) => {
				const write = h.ctx.metaDal.updateHost.bind(h.ctx.metaDal);
				return vi.spyOn(h.ctx.metaDal, "updateHost").mockImplementation((hostId, patch) => {
					if (patch.sshRemoteDaemon === true) {
						throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
					}
					return write(hostId, patch);
				});
			},
		],
	])(
		"ends the recording of a terminal its list leaves out, even when %s throws",
		async (_what, fault) => {
			const { h, gone, id } = await recordedAndLeftOut();
			const failing = fault(h);
			try {
				expect(await keptAndConnected(h)).toBe(false);
			} finally {
				failing.mockRestore();
			}
			expect(h.sm.recorder.listed(id)?.end_reason).toBe("gone");
			expect(h.sm.recordingIdOf(gone)).toBeNull();
		},
	);

	it.each([
		["No", false],
		["no answer", null],
	] as const)(
		"keeps a refusal its relay proved once Yes is stored, from %s (#755)",
		async (_what, stored) => {
			const h = await leftOn({ stored });
			h.ctx.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
			h.remote.daemonSocket = "refusing";
			h.remote.installedAgentSha = "c".repeat(64);
			h.ctx.metaDal.updateHostAgentSha256(h.host.id, "c".repeat(64));

			expect(await keptAndConnected(h)).toBe(true);

			expect(agentOf(h)?.reachedThrough).toBe("relay");
			expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([
				expect.stringMatching(/^\/usr\/local\/bin\/lasterm-agent --attach /),
			]);
			const now = h.ctx.metaDal.getHost(h.host.id);
			expect(now?.sshRemoteDaemon).toBe(true);
			expect(socketForwardingRefusedOn(now, false, h.ctx.socketForwardingRefusals)).toBe(true);
			await until("the refusal is announced", () =>
				sessionStates(h).some(
					(s) => (s as { socketForwardingRefused?: boolean }).socketForwardingRefused === true,
				),
			);
		},
	);

	describe("an agent the relay cannot run (#755)", () => {
		const pinned = "c".repeat(64);

		async function refusedWith(
			setup: (h: Harness) => void,
		): Promise<{ h: Harness; message: string }> {
			const h = await leftOn();
			h.ctx.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
			h.remote.daemonSocket = "refusing";
			setup(h);
			expect(await keptAndConnected(h)).toBe(false);
			const error = errorsHeard(h).find((e) => e.code === "DAEMON_UNREACHABLE");
			expect(startingCommands(h)).toEqual([]);
			return { h, message: error?.message ?? "" };
		}

		it("says an agent older than the relay cannot be fixed by Connect when this hub has no copy", async () => {
			const { message } = await refusedWith((h) => {
				h.remote.installedAgentSha = pinned;
				h.remote.relayPredates = true;
				h.ctx.metaDal.updateHostAgentSha256(h.host.id, pinned);
			});
			expect(message).toBe(
				"Lasterm could not reach an agent on this host: its relay failed: the agent on this host predates the relay; this hub has no copy of its own agent to install.",
			);
		});

		it("reports that the verified binary predates the relay", async () => {
			const cached = join(getBinaryCacheDir(), `lasterm-agent-linux-x64-${HUB_VERSION}`);
			mkdirSync(getBinaryCacheDir(), { recursive: true });
			writeFileSync(cached, "this hub's own agent");
			try {
				const sha = createHash("sha256").update("this hub's own agent").digest("hex");
				const { message } = await refusedWith((h) => {
					h.remote.installedAgentSha = sha;
					h.remote.relayPredates = true;
				});
				expect(message).toBe(
					"Lasterm could not reach an agent on this host: its relay failed: the agent on this host predates the relay.",
				);
			} finally {
				rmSync(cached, { force: true });
			}
		});

		it("relays through an agent trusted this session, with no pin and no copy of its own", async () => {
			const h = await leftOn();
			h.ctx.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
			h.remote.daemonSocket = "refusing";
			h.remote.installedAgentSha = pinned;
			h.ctx.trustedAgentSha256.set(h.host.id, pinned);
			expect(await keptAndConnected(h)).toBe(true);
			expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([
				expect.stringMatching(/^\/usr\/local\/bin\/lasterm-agent --attach /),
			]);
		});

		it("finds the agent off PATH where the deploy installs it", async () => {
			const h = await leftOn();
			h.ctx.metaDal.updateHostOsArch(h.host.id, "linux", "x64");
			h.remote.daemonSocket = "refusing";
			h.remote.installedAgentSha = pinned;
			h.remote.installedOffPath = true;
			h.ctx.metaDal.updateHostAgentSha256(h.host.id, pinned);
			expect(await keptAndConnected(h)).toBe(true);
			expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([
				expect.stringMatching(/^\/home\/pi\/\.local\/bin\/lasterm-agent --attach /),
			]);
		});

		it("with a copy of its own, refuses a file that matches only the pin", async () => {
			const cached = join(getBinaryCacheDir(), `lasterm-agent-linux-x64-${HUB_VERSION}`);
			mkdirSync(getBinaryCacheDir(), { recursive: true });
			writeFileSync(cached, "this hub's own agent");
			try {
				const { h, message } = await refusedWith((h) => {
					h.remote.installedAgentSha = pinned;
					h.ctx.metaDal.updateHostAgentSha256(h.host.id, pinned);
				});
				expect(message).toContain("not one this hub can vouch for (a different version)");
				expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([]);
			} finally {
				rmSync(cached, { force: true });
			}
		});

		it("says the hash could not be read for an agent it found", async () => {
			const { h, message } = await refusedWith((h) => {
				h.remote.installedAgentSha = pinned;
				h.remote.installedHashUnreadable = true;
				h.ctx.metaDal.updateHostAgentSha256(h.host.id, pinned);
			});
			expect(message).toMatch(/could not be checked: its hash could not be read/);
			expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([]);
		});

		it("runs nothing whose hash matches neither this hub's agent nor the pin", async () => {
			const { h, message } = await refusedWith((h) => {
				h.remote.installedAgentSha = "d".repeat(64);
				h.ctx.metaDal.updateHostAgentSha256(h.host.id, pinned);
			});
			expect(message).toMatch(/could not be checked: this hub has no copy of its own agent/);
			expect(h.remote.execs.filter((c) => c.includes("--attach"))).toEqual([]);
		});
	});

	it("forgets an earlier forwarding refusal once the socket answered", async () => {
		const h = await leftOn();
		h.ctx.socketForwardingRefusals.set(h.host.id, "seen refused");
		expect(await keptAndConnected(h)).toBe(true);
		expect(h.ctx.socketForwardingRefusals.has(h.host.id)).toBe(false);
	});

	it("is then a Yes host: a dropped link is dialled again through the daemon, not stdio", async () => {
		const h = await leftOn();
		expect(await keptAndConnected(h)).toBe(true);
		const [held] = terminalsOn(h, 1);
		const opens = h.remote.socketOpens;
		h.remote.dropLinks();
		await until(
			"the reconnect reaches the daemon again",
			() => h.remote.socketOpens > opens,
			15_000,
		);
		expect(startingCommands(h).filter((c) => c.includes("--stdio"))).toEqual([]);
		// Taken up again, not started afresh.
		await until("the terminal is taken up again", () => agentOf(h) !== undefined);
		expect(h.remote.spawns).toBe(0);
		expect(h.ctx.channels.get(held ?? "")?.status).not.toBe("dead");
	});

	it("refuses a host connected over stdio", async () => {
		// Connected on stdio, as a No host is.
		const stdio = await hubWith({ daemon: false, os: "linux", stored: false });
		await connected(stdio);
		expect(keepAndConnect(stdio).kind).toBe("no-daemon-connection");
	});

	it("never joins another connect", async () => {
		const h = await hubWith({ daemon: true, os: "linux", stored: true, pinned: false });
		// The plain connect waits on a question nobody answers yet.
		let verify: HostVerifyMessage | undefined;
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "HOST_VERIFY") verify = msg as HostVerifyMessage;
		};
		const plain = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		await until("the plain connect asks about the key", () => verify !== undefined);
		const before = deployMock.mock.calls.length;
		expect(keepAndConnect(h).kind).toBe("connecting-already");
		expect(deployMock.mock.calls.length).toBe(before);
		if (verify !== undefined) h.sm.handleHostVerifyResponse(verify.promptId, "reject", h.window.id);
		if (plain.kind === "connecting") await plain.done;
	});

	it("answers connected, storing nothing, when the daemon is already the way there", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		h.ctx.metaDal.updateHost(h.host.id, { sshRemoteDaemon: null });
		const connections = h.remote.connections;
		const write = vi.spyOn(h.ctx.metaDal, "updateHost");
		expect(keepAndConnect(h).kind).toBe("connected");
		expect(h.remote.connections).toBe(connections);
		expect(write).not.toHaveBeenCalled();
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon ?? null).toBeNull();
	});

	it("stores nothing when the daemon refuses this hub", async () => {
		const h = await leftOn();
		h.remote.refusesAuth = true;
		expect(await keptAndConnected(h)).toBe(false);
		expect(errorsHeard(h)).toContainEqual(
			expect.objectContaining({
				code: "AGENT_REFUSED_HUB",
				message: expect.stringMatching(/^The agent on this host refused this hub\./),
			}),
		);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
	});

	it("stores nothing and takes up nothing when the daemon never lists", async () => {
		const h = await leftOn();
		h.remote.neverLists = true;
		expect(await keptAndConnected(h)).toBe(false);
		// This attempt's own connection was closed (close() marks it the hub's doing).
		expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);
		expect(errorsHeard(h)).toContainEqual(expect.objectContaining({ code: "DAEMON_UNREACHABLE" }));
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
		expect(agentOf(h)).toBeUndefined();
	});

	it("closes and takes up nothing when the setting cannot be saved", async () => {
		const h = await leftOn();
		const update = h.ctx.metaDal.updateHost.bind(h.ctx.metaDal);
		vi.spyOn(h.ctx.metaDal, "updateHost").mockImplementation((id, input) => {
			if (input.sshRemoteDaemon === true) throw new Error("disk full");
			return update(id, input);
		});
		h.remote.held = [generateId()];
		expect(await keptAndConnected(h)).toBe(false);
		// This attempt's own connection was closed (close() marks it the hub's doing).
		expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);
		expect(h.remote.destroys).toEqual([]);
		expect(errorsHeard(h)).toContainEqual(expect.objectContaining({ code: "INTERNAL_ERROR" }));
		expect(agentOf(h)).toBeUndefined();
	});

	it("is nobody's until stored: a second connect is busy, and an open waits, then fails with it", async () => {
		const h = await leftOn();
		h.remote.holdsList = true;
		h.remote.held = [generateId()];
		const outcome = keepAndConnect(h);
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);
		expect(sessionStates(h).some((state) => state.status === "active")).toBe(false);
		expect(h.sm.connectHost(h.host.id, { clientId: h.window.id }).kind).toBe("connecting-already");
		const opening = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(h.remote.spawns).toBe(0);
		// Moved meanwhile: the attempt fails, and so does the open.
		h.ctx.metaDal.updateHost(h.host.id, { sshHost: "127.0.0.2" });
		h.remote.releaseList();
		expect(await outcome.done).toBe(false);
		expect(await opening).toBeNull();
		expect(h.remote.spawns).toBe(0);
		expect(errorsHeard(h)).toContainEqual(expect.objectContaining({ code: "HOST_CHANGED" }));
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
		// This attempt's own connection was closed (close() marks it the hub's doing).
		expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);
		expect(h.remote.destroys).toEqual([]);
	});

	it.each(["close", "disconnect"] as const)(
		"writes nothing for a connection that went (%s) before its list arrived",
		async (how) => {
			const h = await leftOn();
			h.remote.holdsList = true;
			h.remote.held = [generateId()];
			const outcome = keepAndConnect(h);
			if (outcome.kind !== "connecting") throw new Error(outcome.kind);
			await until("the daemon is asked for its list", () => h.remote.listStream !== null);
			if (how === "disconnect") {
				h.sm.disconnectHost(h.host.id, { force: true });
			} else {
				const agent = [...SshAgentsSeen].at(-1);
				if (agent === undefined) throw new Error("no agent");
				Object.defineProperty(agent, "connected", { value: false, configurable: true });
			}
			h.remote.releaseList();
			expect(await outcome.done).toBe(false);
			expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
			expect(sessionStates(h).some((state) => state.status === "active")).toBe(false);
			// Ended as an aborted attempt is, with nothing to tell anyone.
			if (how === "disconnect") expect(errorsHeard(h)).toEqual([]);
			// This attempt's own connection was closed (close() marks it the hub's doing).
			expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);
			expect(h.remote.destroys).toEqual([]);
		},
	);

	it("lets a label change pass while connecting", async () => {
		const h = await leftOn();
		h.remote.holdsList = true;
		const outcome = keepAndConnect(h);
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);
		h.ctx.metaDal.updateHost(h.host.id, { label: "renamed" });
		h.remote.releaseList();
		expect(await outcome.done).toBe(true);
	});

	// #755 AC-W4: a Windows host is reached through the relay; only a system
	// nobody detected yet is refused. Mutation: today's Linux-or-macOS guard.
	it("refuses a host whose system is not known yet", async () => {
		const h = await leftOn({ os: null });
		expect(keepAndConnect(h).kind).toBe("daemon-not-possible");
		expect(h.remote.connections).toBe(0);
	});

	it("accepts a Windows host whose system is known", async () => {
		const h = await leftOn({ os: "windows" });
		const outcome = keepAndConnect(h);
		expect(outcome.kind).toBe("connecting");
		if (outcome.kind === "connecting") await outcome.done;
		expect(h.remote.connections).toBe(1);
	});

	it("has no binary path for --stop: a forced stop it cannot send is not confirmed", async () => {
		const h = await leftOn();
		expect(await keptAndConnected(h)).toBe(true);
		const agent = agentOf(h);
		if (agent === undefined) throw new Error("no agent");
		const send = agent.send.bind(agent);
		vi.spyOn(agent, "send").mockImplementation((msg) => {
			if (msg.type === "STOP") throw new Error("socket gone");
			send(msg);
		});
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: true }),
		).toMatchObject({ kind: "done", response: { outcome: "disabled_not_stopped" } });
		expect(h.remote.execs.filter((c) => c.includes("--stop"))).toEqual([]);
	});

	it("keeps to the daemon on the retry a first-seen host key causes", async () => {
		const h = await hubWith({ daemon: true, pinned: false, stored: false, os: "linux" });
		h.window.send = (msg) => {
			h.heard.push(msg);
			if (msg.type === "HOST_VERIFY") {
				queueMicrotask(() =>
					h.sm.handleHostVerifyResponse(
						(msg as HostVerifyMessage).promptId,
						"trust_permanent",
						h.window.id,
					),
				);
			}
		};
		h.remote.daemonSocket = "silent";
		const before = deployMock.mock.calls.length;
		expect(await keptAndConnected(h)).toBe(false);
		expect(h.heard.filter((m) => m.type === "HOST_VERIFY")).toHaveLength(1);
		expect(errorsHeard(h)).toContainEqual(expect.objectContaining({ code: "NO_AGENT_RUNNING" }));
		expect(deployMock.mock.calls.length).toBe(before);
		expect(startingCommands(h)).toEqual([]);
	});
});

// ─── What a daemon's own list forbids a stop (#701) ─────────────────────────

/** A second host record of the same hub, reaching the same daemon. */
function secondRecord(h: Harness): Host {
	const b = h.ctx.metaDal.createHost({
		type: "ssh",
		label: "pi-again",
		sshHost: "127.0.0.1",
		sshPort: h.remote.port,
		sshAuth: "key",
		sshKeyPath: CLIENT_KEY_PATH,
		sshRemoteDaemon: true,
		os: "linux",
	});
	h.ctx.metaDal.updateHostFingerprint(
		b.id,
		HOST_FINGERPRINT,
		targetRoute(b, (id) => sshAddress(h.ctx.metaDal.getHost(id))),
	);
	return b;
}

/** A terminal this hub tracks as ended, which the daemon still holds. */
function shownEndedOn(h: Harness): string {
	const session = h.ctx.sessions.get(h.host.id);
	if (session === undefined) throw new Error("no session");
	const id = generateId();
	h.ctx.metaDal.createChannel({ id, sessionId: session.id, status: "dead", shell: "bash" });
	h.ctx.channels.set(id, {
		sessionId: session.id,
		hostId: h.host.id,
		status: "dead",
		clients: new Set(),
		shell: "bash",
		cols: 80,
		rows: 24,
		dynamicTitle: null,
		processTitle: null,
		displayTitle: "bash",
	});
	return id;
}

/** Reconnect the host so that its daemon lists again. */
async function relisted(h: Harness): Promise<void> {
	const outcome = h.sm.reconnectHost(h.host.id, { force: true, clientId: h.window.id });
	if (outcome.kind !== "connecting") throw new Error(`not reconnecting: ${outcome.kind}`);
	await expect(outcome.done).resolves.toBe(true);
}

describe("A daemon's own list and the stops (#701)", { timeout: 25_000 }, () => {
	it("refuses to stop, from another record, a daemon holding a record's live terminal", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const [a] = terminalsOn(h, 1);
		const b = secondRecord(h);
		const outcome = h.sm.connectHost(b.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await expect(outcome.done).resolves.toBe(true);
		expect(h.remote.held).toContain(a);
		const stopsBefore = h.remote.stops.length;
		const message = "Terminals of pi run on this agent. Stop it from that host, or end them first.";
		expect(await h.sm.stopKeepingAgent(b.id, { endTerminals: true, force: true })).toMatchObject({
			code: "OTHER_HOST_TERMINALS",
			message,
		});
		expect(await h.sm.replaceAgent(b.id, { force: true })).toMatchObject({
			replaced: false,
			code: "OTHER_HOST_TERMINALS",
			message,
		});
		expect(h.remote.stops.length).toBe(stopsBefore);
	});

	it("counts a detached predecessor held by another saved host after local deletion (#1285)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const predecessor = shownEndedOn(h);
		const endpoint = h.metaDal.sessions.sshDaemonEndpoint(h.host.id);
		if (!endpoint) throw new Error("no endpoint was stored");
		h.metaDal.finishSshDaemonMigration(h.host.id, endpoint.sessionId, endpoint, [predecessor]);
		h.metaDal.deleteChannel(predecessor);
		h.ctx.channels.delete(predecessor);
		h.remote.held = [predecessor];

		const other = secondRecord(h);
		const stopOnOther = h.sm.connectHost(other.id, { clientId: h.window.id });
		if (stopOnOther.kind !== "connecting") throw new Error(stopOnOther.kind);
		await expect(stopOnOther.done).resolves.toBe(true);

		expect(
			await h.sm.stopKeepingAgent(other.id, { endTerminals: false, force: false }),
		).toMatchObject({
			code: "TERMINALS_WOULD_END",
			terminals: 1,
		});
		expect(await h.sm.replaceAgent(other.id, { force: true })).toMatchObject({
			replaced: false,
			code: "TERMINALS_SHOWN_ENDED",
		});
		expect(h.remote.stops).toEqual([]);
		expect(h.remote.destroys).toEqual([]);
	});

	it("does not retire an older daemon holding another record's terminal", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		terminalsOn(h, 1);
		// What B meets is older than this hub; it holds nothing B tracks.
		h.remote.agentVersion = "0.0.1";
		const b = secondRecord(h);
		const outcome = h.sm.connectHost(b.id, { clientId: h.window.id });
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		await outcome.done;
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(h.remote.stops).toEqual([]);
	});

	it("does not retire an older daemon before its list is complete", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.agentVersion = "0.0.1";
		h.remote.holdsList = true;
		const outcome = h.sm.connectHost(h.host.id, { clientId: h.window.id });
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);
		h.remote.listStream?.write(
			Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: generateId(), exitCode: 0 })),
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(h.remote.stops).toEqual([]);
		h.remote.releaseList();
		if (outcome.kind === "connecting") await outcome.done;
	});

	it("decides no stop on a list that never came", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.agentVersion = "0.0.1";
		h.remote.neverLists = true;
		await connected(h);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: true }),
		).toMatchObject({ code: "AGENT_INVENTORY_UNKNOWN" });
		expect(await h.sm.replaceAgent(h.host.id, { force: true })).toMatchObject({
			code: "AGENT_INVENTORY_UNKNOWN",
		});
		// A terminal of it ends: the retirement weighs it again, and still stops nothing.
		h.remote.listStream?.write(
			Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: generateId(), exitCode: 0 })),
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(h.remote.stops).toEqual([]);
	});

	it("counts terminals shown as ended that the daemon holds, refuses Replace, and keeps an older daemon", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const live = terminalsOn(h, 1);
		const ended = shownEndedOn(h);
		h.remote.held = [...live, ended];
		h.remote.agentVersion = "0.0.1";
		await relisted(h);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 2 });
		expect(await h.sm.replaceAgent(h.host.id, { force: true })).toMatchObject({
			code: "TERMINALS_SHOWN_ENDED",
		});
		expect(h.remote.stops).toEqual([]);
	});

	it("counts it no more once it exits, and an older daemon then holding nothing is retired", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const ended = shownEndedOn(h);
		h.remote.held = [ended];
		h.remote.holdsList = true;
		await Promise.all([
			relisted(h),
			(async () => {
				await until("listed", () => h.remote.listStream !== null);
				h.remote.releaseList();
			})(),
		]);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 1 });
		h.remote.agentVersion = "0.0.1";
		const agent = agentOf(h);
		if (agent === undefined) throw new Error("no agent");
		agent.helloMessage = { ...(agent.helloMessage as HelloMessage), agentVersion: "0.0.1" };
		h.remote.listStream?.write(
			Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: ended, exitCode: 0 })),
		);
		await until("the older daemon, holding nothing, is retired", () => h.remote.stops.length > 0);
	});

	it("retires an older daemon that held only what its adoption destroyed", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.agentVersion = "0.0.1";
		h.remote.held = [generateId()];
		await connected(h);
		await until("the older daemon is retired", () => h.remote.stops.length > 0);
	});

	it("keeps an exit that came before a stale state out of the list", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const ended = shownEndedOn(h);
		h.remote.held = [ended];
		h.remote.holdsList = true;
		await Promise.all([
			relisted(h),
			(async () => {
				await until("listed", () => h.remote.listStream !== null);
				h.remote.listStream?.write(
					Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: ended, exitCode: 0 })),
				);
				h.remote.releaseList();
			})(),
		]);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ kind: "done" });
	});

	it("waits for a terminal that is starting before a stop, and counts it then", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		h.remote.holdsSpawn = true;
		const opening = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		await until("the SPAWN is written", () => h.remote.spawns === 1);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: true }),
		).toMatchObject({ code: "HOST_BUSY" });
		expect(h.remote.stops).toEqual([]);
		h.remote.releaseSpawn();
		const channelId = await opening;
		expect(channelId).not.toBeNull();
		h.remote.holdsSpawn = false;
		const stillHeld = agentOf(h)?.daemonInventory;
		if (channelId) stillHeld?.listed.add(channelId);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 1 });
	});

	it("waits for a Restart's replacement too", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const [id] = terminalsOn(h, 1);
		if (id === undefined) throw new Error("no terminal");
		h.remote.holdsSpawn = true;
		const restarting = h.sm.restartChannel(id, h.window.id);
		await until("the replacement SPAWN is written", () => h.remote.spawns === 1);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: true }),
		).toMatchObject({ code: "HOST_BUSY" });
		expect(h.remote.stops).toEqual([]);
		h.remote.releaseSpawn();
		await restarting;
	});
});

describe("A daemon's own list, as it changes (#701)", { timeout: 30_000 }, () => {
	it("keeps an older daemon holding only a terminal shown as ended", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const ended = shownEndedOn(h);
		h.remote.held = [ended];
		h.remote.agentVersion = "0.0.1";
		await relisted(h);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(h.remote.stops).toEqual([]);
	});

	it("counts a terminal shown as ended no more once it exits", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const live = terminalsOn(h, 1);
		const ended = shownEndedOn(h);
		h.remote.held = [...live, ended];
		h.remote.holdsList = true;
		await Promise.all([
			relisted(h),
			(async () => {
				await until("listed", () => h.remote.listStream !== null);
				h.remote.releaseList();
			})(),
		]);
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 2 });
		h.remote.listStream?.write(
			Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: ended, exitCode: 0 })),
		);
		await until("the exit is heard", () => !agentOf(h)?.daemonInventory?.listed.has(ended));
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: false, force: false }),
		).toMatchObject({ code: "TERMINALS_WOULD_END", terminals: 1 });
	});

	it("loses no exit that comes in the same frames as the end of the list", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const ended = shownEndedOn(h);
		h.remote.held = [];
		h.remote.holdsList = true;
		await Promise.all([
			relisted(h),
			(async () => {
				await until("listed", () => h.remote.listStream !== null);
				// One write: the state, the end of the list, then the exit.
				h.remote.listStream?.write(
					Buffer.concat([
						Buffer.from(
							encodeFrame({
								type: "AGENT_CHANNEL_STATE",
								channelId: ended,
								title: "bash",
								pid: 4242,
								alive: true,
							}),
						),
						Buffer.from(encodeFrame({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 })),
						Buffer.from(encodeFrame({ type: "CHANNEL_EXIT", channelId: ended, exitCode: 0 })),
					]),
				);
			})(),
		]);
		expect(agentOf(h)?.daemonInventory?.listed.has(ended)).toBe(false);
		expect(await h.sm.replaceAgent(h.host.id, { force: true })).not.toMatchObject({
			code: "TERMINALS_SHOWN_ENDED",
		});
	});

	it("decides no stop on a daemon a SPAWN went unanswered on", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		h.remote.holdsSpawn = true;
		const opening = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		expect(await opening.catch(() => null)).toBeNull();
		expect(
			await h.sm.stopKeepingAgent(h.host.id, { endTerminals: true, force: true }),
		).toMatchObject({ code: "AGENT_INVENTORY_UNKNOWN" });
		expect(h.remote.stops).toEqual([]);
	});

	/** A live terminal restarted while its daemon's list, asked again, is held. */
	async function restartedDuringAdoption(
		h: Harness,
	): Promise<{ id: string; destroyedDuringAdoption: string[]; restarted: boolean }> {
		await connected(h);
		const [id] = terminalsOn(h, 1);
		if (id === undefined) throw new Error("no terminal");
		h.remote.holdsList = true;
		const relisting = relisted(h);
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);
		const restarting = h.sm.restartChannel(id, h.window.id);
		await new Promise((resolve) => setTimeout(resolve, 300));
		const destroyedDuringAdoption = [...h.remote.destroys];
		h.remote.releaseList();
		await relisting;
		return { id, destroyedDuringAdoption, restarted: (await restarting) === true };
	}

	// A restart asked while the host's daemon list is being taken up waits for
	// that adoption: it collects the daemon's exits at the connection, outside
	// the restart's hold, and the exit of the shell a DESTROY ends would leave
	// the inventory though the restart's new run holds the id (#1113).
	it("ends no terminal it restarts until the host's daemon list is taken up", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });

		const { id, destroyedDuringAdoption, restarted } = await restartedDuringAdoption(h);

		expect(destroyedDuringAdoption).toEqual([]);
		expect(restarted).toBe(true);
		expect(h.remote.destroys).toEqual([id]);
	});

	it("keeps a terminal restarted during an adoption in the daemon's inventory", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.exitsOnDestroy = true;

		const { id, restarted } = await restartedDuringAdoption(h);

		expect(restarted).toBe(true);
		expect(agentOf(h)?.daemonInventory?.listed.has(id)).toBe(true);
	});
});

describe("Keep the agent left here and connect, failing after Yes (#701)", {
	timeout: 20_000,
}, () => {
	it("puts the setting back and closes when taking the terminals up fails", async () => {
		const h = await leftOn();
		const announced = vi.fn();
		vi.spyOn(h.ctx.commits, "adoptAgent").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		const outcome = keepAndConnect(h, announced);
		if (outcome.kind !== "connecting") throw new Error(outcome.kind);
		expect(await outcome.done).toBe(false);
		expect(h.ctx.metaDal.getHost(h.host.id)?.sshRemoteDaemon).toBe(false);
		expect(announced).toHaveBeenCalledTimes(2);
		expect([...SshAgentsSeen].at(-1)?.closedByHub).toBe(true);
		expect(agentOf(h)).toBeUndefined();
	});
});

describe("a SPAWN while the connecting one takes up the daemon's list (#1165)", {
	timeout: 20_000,
}, () => {
	it("joins the acquisition: nothing is spawned until the adoption is over, then both are", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.holdsList = true;
		h.remote.held = [generateId()];

		const leader = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);
		// The agent is published and connected, the acquisition still open.
		expect(agentOf(h)).toBeDefined();
		expect(h.ctx.acquisitions.has(h.host.id)).toBe(true);
		const second = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(h.remote.spawns).toBe(0);

		h.remote.releaseList();

		expect(await leader).not.toBeNull();
		expect(await second).not.toBeNull();
		expect(h.remote.spawns).toBe(2);
		expect(h.ctx.acquisitions.has(h.host.id)).toBe(false);
		expect(h.remote.connections).toBe(1);
	});

	it("answers a daemon-only Connect busy, not connected, while that adoption runs", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		h.remote.holdsList = true;
		h.remote.held = [generateId()];

		const leader = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);

		expect(keepAndConnect(h).kind).toBe("connecting-already");

		h.remote.releaseList();
		expect(await leader).not.toBeNull();
		expect(keepAndConnect(h).kind).toBe("connected");
	});
});

describe("a request during a reconnect's adoption of the daemon's list (#1169)", {
	timeout: 20_000,
}, () => {
	/**
	 * The link dropped, and the hub's own reconnect has published its agent: the
	 * daemon's list is asked for and held, with no acquisition open. Resolves
	 * with a promise for the end of that adoption, boxed so `await` leaves it.
	 */
	async function reconnectAdopting(h: Harness): Promise<{ adoption: Promise<void> }> {
		await connected(h);
		terminalsOn(h, 1);
		h.remote.holdsList = true;
		h.remote.listStream = null;
		h.remote.dropLinks();
		await until("the daemon is asked for its list", () => h.remote.listStream !== null);
		expect(agentOf(h)).toBeDefined();
		expect(h.ctx.acquisitions.has(h.host.id)).toBe(false);
		const adoption = lifecycleOf(h).adoptionSettled(h.host.id);
		if (adoption === undefined) throw new Error("no adoption under way");
		return { adoption };
	}

	/** Whether `promise` has settled by the time the hub has had a few turns. */
	async function settledSoon(promise: Promise<unknown>): Promise<boolean> {
		let settled = false;
		void promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		return settled;
	}

	/** The agent answers the ATTACH it was sent, so the attach ends before the hub does. */
	async function answered(
		h: Harness,
		attaching: Promise<boolean>,
		sent: { mock: { calls: Array<[unknown]> } },
	): Promise<void> {
		const frame = sent.mock.calls
			.map(([f]) => f as { type: string; channelId: string; requestId: string })
			.find((f) => f.type === "ATTACH");
		if (frame === undefined) throw new Error("no ATTACH was sent");
		h.ctx.pendingRequests.get(frame.requestId)?.({
			type: "ATTACH_OK",
			channelId: frame.channelId,
			requestId: frame.requestId,
			snapshot: { serialized: "", cols: 80, rows: 24, cursorX: 0, cursorY: 0 },
			lastSeq: 0,
		} as unknown as ProtocolMessage);
		await attaching;
	}

	it("holds a SPAWN until the adoption is over, then spawns", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const spawnsBefore = h.remote.spawns;

		const spawning = h.sm.handleSpawn(h.window.id, { type: "SPAWN", hostId: h.host.id });
		expect(await settledSoon(spawning)).toBe(false);
		expect(h.remote.spawns).toBe(spawnsBefore);

		h.remote.releaseList();
		await adoption;

		expect(await spawning).not.toBeNull();
		expect(h.remote.spawns).toBe(spawnsBefore + 1);
	});

	it("answers a SPAWN with AGENT_REFUSED_HUB when the adoption it waited for refuses", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		let refuse: (err: Error) => void = () => undefined;
		vi.spyOn(lifecycleOf(h), "adoptionSettled").mockReturnValue(
			new Promise<void>((_resolve, reject) => {
				refuse = reject;
			}),
		);
		const spawnsBefore = h.remote.spawns;

		const spawning = h.sm.handleSpawn(h.window.id, {
			type: "SPAWN",
			hostId: h.host.id,
			requestId: "spawn-during-refusal",
		});
		expect(await settledSoon(spawning)).toBe(false);
		refuse(new AgentRefusedHub("not this hub"));

		expect(await spawning).toBeNull();
		expect(h.remote.spawns).toBe(spawnsBefore);
		expect(
			errorsHeard(h).filter(
				(error) => error.code === "AGENT_REFUSED_HUB" && error.requestId === "spawn-during-refusal",
			),
		).toEqual([
			expect.objectContaining({
				hostId: h.host.id,
				message: expect.stringMatching(/^The agent on this host refused this hub\./),
			}),
		]);
	});

	it("holds another reconnect until the adoption is over", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const reconnect = lifecycleOf(h).onReconnectAgent;
		if (reconnect === undefined) throw new Error("no reconnect");

		const another = reconnect(h.host.id);
		expect(await settledSoon(another)).toBe(false);

		h.remote.releaseList();
		await adoption;
		expect(await another).toBe(true);
	});

	it("holds an ATTACH until the adoption is over", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const agent = agentOf(h);
		if (agent === undefined) throw new Error("no agent");
		const [id] = [...h.ctx.channels.keys()];
		if (id === undefined) throw new Error("no terminal");
		const sent = vi.spyOn(agent, "send");

		const attaching = h.sm.handleAttach(h.window.id, id);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(sent.mock.calls.filter(([frame]) => frame.type === "ATTACH")).toEqual([]);

		h.remote.releaseList();
		await adoption;
		await until("the ATTACH reaches the agent", () =>
			sent.mock.calls.some(([frame]) => frame.type === "ATTACH"),
		);
		await answered(h, attaching, sent);
	});

	it("keeps a DETACH sent while its ATTACH waits for the adoption", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const [id] = [...h.ctx.channels.keys()];
		if (id === undefined) throw new Error("no terminal");

		const attaching = h.sm.handleAttach(h.window.id, id);
		await new Promise((resolve) => setTimeout(resolve, 100));
		h.sm.handleDetach(h.window.id, id);
		h.remote.releaseList();
		await adoption;
		expect(await attaching).toBe(false);

		expect(h.ctx.channels.get(id)?.clients.has(h.window.id)).toBe(false);
		expect(h.window.attachedChannels.has(id)).toBe(false);
	});

	it("answers a daemon-only Connect busy, not connected, during a reconnect's adoption", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);

		expect(keepAndConnect(h).kind).toBe("connecting-already");

		h.remote.releaseList();
		await adoption;
		expect(keepAndConnect(h).kind).toBe("connected");
	});

	it("sends nothing to a client that left while its ATTACH waited for the adoption", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const agent = agentOf(h);
		const [id] = [...h.ctx.channels.keys()];
		if (agent === undefined || id === undefined) throw new Error("nothing to attach");
		const sent = vi.spyOn(agent, "send");

		const attaching = h.sm.handleAttach(h.window.id, id);
		await new Promise((resolve) => setTimeout(resolve, 100));
		h.sm.removeClient(h.window.id);
		h.remote.releaseList();
		await adoption;

		expect(await attaching).toBe(false);
		expect(sent.mock.calls.filter(([frame]) => frame.type === "ATTACH")).toEqual([]);
	});

	it("starts an ATTACH over when the terminal was replaced while it waited", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const agent = agentOf(h);
		const [id] = [...h.ctx.channels.keys()];
		const old = id === undefined ? undefined : h.ctx.channels.get(id);
		if (agent === undefined || id === undefined || old === undefined)
			throw new Error("no terminal");
		const sent = vi.spyOn(agent, "send");

		const attaching = h.sm.handleAttach(h.window.id, id);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const replacement = { ...old, clients: new Set<string>() };
		h.ctx.channels.set(id, replacement);
		h.remote.releaseList();
		await adoption;
		await until("the ATTACH reaches the agent", () =>
			sent.mock.calls.some(([frame]) => frame.type === "ATTACH"),
		);
		await answered(h, attaching, sent);

		expect(old.clients.has(h.window.id)).toBe(false);
		expect(replacement.clients.has(h.window.id)).toBe(true);
		expect(sent.mock.calls.filter(([frame]) => frame.type === "ATTACH")).toHaveLength(1);
	});

	it("keeps the original Attach deadline when its terminal was replaced (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		await connected(h);
		const [id] = terminalsOn(h, 1);
		const old = id === undefined ? undefined : h.ctx.channels.get(id);
		if (id === undefined || old === undefined) throw new Error("no terminal");
		let releaseAdoption: () => void = () => undefined;
		const adoption = new Promise<void>((resolve) => {
			releaseAdoption = resolve;
		});
		const nextAdoption = new Promise<void>(() => undefined);
		vi.spyOn(lifecycleOf(h), "adoptionSettled")
			.mockReturnValueOnce(adoption)
			.mockReturnValueOnce(nextAdoption);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const attaching = h.sm.handleAttach(h.window.id, id);
			await vi.advanceTimersByTimeAsync(5_900);
			// The replacement needs its own adoption before deciding where to attach.
			h.ctx.channels.set(id, { ...old, clients: new Set<string>() });
			releaseAdoption();
			await vi.advanceTimersByTimeAsync(5_100);
			expect(h.heard).toContainEqual(
				expect.objectContaining({ type: "ATTACH_OK", channelId: id, cached: true }),
			);
			await expect(attaching).resolves.toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the Attach deadline when an old snapshot refusal arrives after a restart (#1233)", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const agent = await connected(h);
		const [id] = terminalsOn(h, 1);
		const old = id === undefined ? undefined : h.ctx.channels.get(id);
		if (id === undefined || old === undefined) throw new Error("no terminal");
		let releaseAdoption: () => void = () => undefined;
		const adoption = new Promise<void>((resolve) => {
			releaseAdoption = resolve;
		});
		vi.spyOn(lifecycleOf(h), "adoptionSettled").mockReturnValueOnce(adoption);
		const sent = vi.spyOn(agent, "send");
		const requests = () =>
			sent.mock.calls.map(([frame]) => frame).filter((frame) => frame.type === "ATTACH");
		const replies = () =>
			h.heard.filter((frame) => frame.type === "ATTACH_OK" && frame.channelId === id);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const attaching = h.sm.handleAttach(h.window.id, id);
			await vi.advanceTimersByTimeAsync(5_800);
			releaseAdoption();
			await vi.advanceTimersByTimeAsync(0);
			const first = requests()[0];
			if (first === undefined || !("requestId" in first) || first.requestId === undefined) {
				throw new Error("the first snapshot was not requested");
			}
			await vi.advanceTimersByTimeAsync(4_900);
			h.ctx.channels.set(id, {
				...old,
				startedAt: ++h.ctx.channelClock,
				clients: new Set<string>(),
			});
			agent.emit("message", {
				type: "ERROR",
				code: "CHANNEL_NOT_FOUND",
				channelId: id,
				requestId: first.requestId,
				message: "Channel not found",
			});
			await vi.advanceTimersByTimeAsync(299);
			expect(requests()).toHaveLength(2);
			expect(replies()).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(replies()).toEqual([expect.objectContaining({ cached: true })]);
			await expect(attaching).resolves.toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("starts a SPAWN on the agent a replacement the adoption started puts in place", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		let replaced: () => void = () => undefined;
		const retirement = (
			h.sm as unknown as {
				retirement: { isUnderWay(id: string): boolean; settled(id: string): Promise<void> };
			}
		).retirement;
		// The list, once taken up, starts the replacement of an outdated agent.
		vi.spyOn(retirement, "isUnderWay").mockImplementation(() => adoptionOver);
		vi.spyOn(retirement, "settled").mockReturnValue(
			new Promise<void>((resolve) => {
				replaced = resolve;
			}),
		);
		let adoptionOver = false;
		void adoption.then(() => {
			adoptionOver = true;
		});
		const spawnsBefore = h.remote.spawns;

		const spawning = h.sm.handleSpawn(h.window.id, {
			type: "SPAWN",
			hostId: h.host.id,
			requestId: "spawn-during-replacement",
		});
		h.remote.releaseList();
		await adoption;
		expect(await settledSoon(spawning)).toBe(false);
		replaced();

		expect(await spawning).not.toBeNull();
		expect(h.remote.spawns).toBe(spawnsBefore + 1);
		expect(errorsHeard(h).filter((e) => e.requestId === "spawn-during-replacement")).toEqual([]);
	});

	it("answers a SPAWN and ends a reconnect when the daemon refuses the hub in the adoption", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const [id] = [...h.ctx.channels.keys()];
		const reconnect = lifecycleOf(h).onReconnectAgent;
		if (id === undefined || reconnect === undefined) throw new Error("nothing to spawn on");
		// An ended terminal, which a SPAWN may bring back under its id.
		const ended = h.ctx.channels.get(id);
		if (ended === undefined) throw new Error("terminal not tracked");
		ended.status = "dead";
		const spawning = h.sm.handleSpawn(h.window.id, {
			type: "SPAWN",
			hostId: h.host.id,
			reuseChannelId: id,
			requestId: "spawn-real-refusal",
		});
		const reconnecting = reconnect(h.host.id);
		expect(await settledSoon(spawning)).toBe(false);

		h.remote.refusesAuth = true;
		h.remote.releaseList();
		await adoption.catch(() => undefined);

		expect(await spawning).toBeNull();
		expect(await reconnecting).toBe(false);
		expect(
			errorsHeard(h).filter(
				(error) => error.code === "AGENT_REFUSED_HUB" && error.requestId === "spawn-real-refusal",
			),
		).toEqual([
			expect.objectContaining({
				hostId: h.host.id,
				channelId: id,
				message: expect.stringMatching(/^The agent on this host refused this hub\./),
			}),
		]);
	});

	it("turns a SPAWN and a reconnect away when the host's agent is stopped during the wait", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const { adoption } = await reconnectAdopting(h);
		const reconnect = lifecycleOf(h).onReconnectAgent;
		if (reconnect === undefined) throw new Error("no reconnect");
		const spawning = h.sm.handleSpawn(h.window.id, {
			type: "SPAWN",
			hostId: h.host.id,
			requestId: "spawn-while-stopping",
		});
		const reconnecting = reconnect(h.host.id);
		expect(await settledSoon(spawning)).toBe(false);

		h.ctx.stoppingAgents.add(h.host.id);
		h.remote.releaseList();
		await adoption;

		expect(await spawning).toBeNull();
		expect(await reconnecting).toBe(false);
		expect(errorsHeard(h).filter((error) => error.requestId === "spawn-while-stopping")).toEqual([
			expect.objectContaining({ code: "HOST_BUSY", hostId: h.host.id }),
		]);
		h.ctx.stoppingAgents.delete(h.host.id);
	});

	it("goes on with an ATTACH when the adoption it waited for refuses", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const agent = await connected(h);
		const [id] = terminalsOn(h, 1);
		if (id === undefined) throw new Error("no terminal");
		vi.spyOn(lifecycleOf(h), "adoptionSettled").mockReturnValue(
			Promise.reject(new AgentRefusedHub("not this hub")),
		);
		const sent = vi.spyOn(agent, "send");

		const attaching = h.sm.handleAttach(h.window.id, id);

		await until("the ATTACH reaches the agent", () =>
			sent.mock.calls.some(([frame]) => frame.type === "ATTACH"),
		);
		await answered(h, attaching, sent);
	});

	it("goes on with an ATTACH once the budget is spent when the adoption never settles", async () => {
		const h = await hubWith({ daemon: true, os: "linux" });
		const agent = await connected(h);
		const [id] = terminalsOn(h, 1);
		if (id === undefined) throw new Error("no terminal");
		vi.spyOn(lifecycleOf(h), "adoptionSettled").mockReturnValue(new Promise<void>(() => undefined));
		const sent = vi.spyOn(agent, "send");
		const attachSent = () => sent.mock.calls.some(([frame]) => frame.type === "ATTACH");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const attaching = h.sm.handleAttach(h.window.id, id);
			await vi.advanceTimersByTimeAsync(5_999);
			expect(attachSent()).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(attachSent()).toBe(true);
			await answered(h, attaching, sent);
		} finally {
			vi.useRealTimers();
		}
	});
});
