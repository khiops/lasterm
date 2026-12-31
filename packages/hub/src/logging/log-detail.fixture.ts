/**
 * Test-only: a whole hub server with its authentication hook, the agents it
 * reaches, imitated on their own transports, and its detail files (#1339).
 *
 * A spec that connects a remote host mocks `deployAgentIfNeeded` itself, since a
 * module mock belongs to its spec file: the host here already has its agent.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
	decodeMessage,
	encodeFrame,
	encodeMessage,
	FrameReader,
	generateId,
	type Host,
	PROTOCOL_VERSION,
	type ProtocolMessage,
} from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import ssh2, { Server as SshServer } from "ssh2";
import { vi } from "vitest";
import { HUB_VERSION } from "../build-version.js";
import { createServer } from "../server.fixture.js";
import { getTestSocketPath } from "../session/test-socket-path.js";
import { sshAddress, targetRoute } from "../ssh-route.js";
import { type DatabaseManager, openTestDatabases } from "../storage/db.js";
import { MetaDAL } from "../storage/meta.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { getTestTls } from "../test-tls.fixture.js";
import { DetailFiles } from "./detail-files.js";
import type { HubLogger } from "./hub-logger.js";
import type { LoggingState, MachineLogging } from "./log-detail.js";

export const TOKEN = "a".repeat(64);
export const DAY_MS = 86_400_000;

const realTimeout = globalThis.setTimeout;
const realNow = performance.now.bind(performance);

/** Real time, whatever clock the spec has set. */
export function pause(ms: number): Promise<void> {
	return new Promise((resolve) => realTimeout(resolve, ms));
}

export async function until(what: string, condition: () => boolean | Promise<boolean>) {
	const deadline = realNow() + 10_000;
	while (!(await condition())) {
		if (realNow() > deadline) throw new Error(`still waiting: ${what}`);
		await pause(5);
	}
}

/** Set the clock and every timer; sockets and files go on by themselves. */
export function setClock(at: string): void {
	vi.useFakeTimers({
		now: new Date(at),
		toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	});
}

/** Let that much time pass, a second at a time: a keepalive gets its answer in between. */
export async function advance(ms: number): Promise<void> {
	for (let left = ms; left > 0; left -= 1_000) {
		vi.advanceTimersByTime(Math.min(1_000, left));
		await pause(3);
	}
}

// ─── Agents ──────────────────────────────────────────────────────────────────

export interface AgentOptions {
	capabilities?: string[];
	logsDir?: string;
	agentVersion?: string;
	availableShells?: string[];
	defaultShell?: string;
	/** Channels it says it holds when asked. */
	held?: string[];
	/** Called for each message, before the usual answer; `true` takes its place. */
	answer?: (message: ProtocolMessage, agent: FakeAgent) => boolean;
}

/** One connection of the hub to an agent, seen from the agent. */
export class FakeAgent {
	readonly got: ProtocolMessage[] = [];
	closed = false;

	constructor(
		readonly stream: Duplex,
		private readonly options: AgentOptions,
	) {
		const reader = new FrameReader();
		stream.on("error", () => {});
		stream.on("close", () => {
			this.closed = true;
		});
		stream.on("data", (data: Buffer) => {
			for (const message of reader.push(data)) this.take(message as ProtocolMessage);
		});
		this.send({
			type: "HELLO",
			version: PROTOCOL_VERSION,
			agentVersion: options.agentVersion ?? HUB_VERSION,
			capabilities: options.capabilities ?? ["multiplex", "resize", "snapshot", "log-detail"],
			...(options.logsDir !== undefined && { logsDir: options.logsDir }),
			...(options.availableShells !== undefined && { availableShells: options.availableShells }),
			...(options.defaultShell !== undefined && { defaultShell: options.defaultShell }),
		} as ProtocolMessage);
	}

	send(message: ProtocolMessage): void {
		this.stream.write(Buffer.from(encodeFrame(message)));
	}

	output(channelId: string, text: string): void {
		this.send({
			type: "OUTPUT",
			channelId,
			seq: 1,
			ts: "2026-12-23T00:00:00.000Z",
			data: new TextEncoder().encode(text),
		} as ProtocolMessage);
	}

	/** The LOG_DETAIL it was sent, without their type. */
	wishes(): Record<string, unknown>[] {
		return this.got
			.filter((message) => message.type === "LOG_DETAIL")
			.map(({ type: _type, ...wish }) => wish as Record<string, unknown>);
	}

	private take(message: ProtocolMessage): void {
		this.got.push(message);
		if (this.options.answer?.(message, this)) return;
		if (message.type === "AUTH") {
			for (const channelId of this.options.held ?? []) {
				this.send({ type: "AGENT_CHANNEL_STATE", channelId, title: "sh", pid: 7, alive: true });
			}
			this.send({ type: "CHANNEL_STATE_END", otherOwnerChannels: 0 } as ProtocolMessage);
		} else if (message.type === "SPAWN") {
			const { requestId, channelId } = message as { requestId: string; channelId?: string };
			this.send({
				type: "SPAWN_OK",
				requestId,
				channelId: channelId ?? generateId(),
			} as ProtocolMessage);
		} else if (message.type === "DESTROY") {
			const { channelId } = message as { channelId: string };
			this.send({ type: "CHANNEL_EXIT", channelId, exitCode: 0 } as ProtocolMessage);
		}
	}
}

export interface AgentEnd {
	/** Every connection the hub opened, oldest first. */
	readonly agents: FakeAgent[];
	options: AgentOptions;
	close(): Promise<void>;
}

/** The local agent's daemon, on its socket or pipe. */
export async function localDaemon(
	options: AgentOptions = {},
): Promise<AgentEnd & { path: string }> {
	const path = getTestSocketPath();
	const agents: FakeAgent[] = [];
	const end = { agents, options, path, close: async () => {} };
	const server = net.createServer((socket) => agents.push(new FakeAgent(socket, end.options)));
	await new Promise<void>((resolve) => server.listen(path, () => resolve()));
	end.close = async () => {
		for (const { stream } of agents) stream.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	};
	return end;
}

function pem(): string {
	return generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "pkcs1", format: "pem" },
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
	}).privateKey;
}
export const HOST_KEY = pem();
const CLIENT_KEY = pem();
const HOST_FINGERPRINT = (() => {
	const parsed = ssh2.utils.parseKey(HOST_KEY);
	if (parsed instanceof Error) throw parsed;
	const key = Array.isArray(parsed) ? parsed[0] : parsed;
	return `SHA256:${createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
})();

export interface SshHost extends AgentEnd {
	readonly port: number;
	/** The commands the hub ran there. */
	readonly commands: string[];
	refusesSignIn: boolean;
	/** End every connection, as a host that shuts down does. */
	drop(): void;
	/** Cut every connection without a word, as a lost network does. */
	cut(): void;
}

/** An SSH server whose agent runs on stdio. */
export async function sshHost(options: AgentOptions = {}): Promise<SshHost> {
	const ends = new Set<{ end(): void }>();
	const sockets = new Set<net.Socket>();
	const host = {
		agents: [] as FakeAgent[],
		options,
		port: 0,
		commands: [] as string[],
		refusesSignIn: false,
		drop: () => {
			for (const connection of ends) connection.end();
		},
		cut: () => {
			for (const socket of sockets) socket.resetAndDestroy();
		},
		close: async () => {},
	};
	const server = new SshServer({ hostKeys: [HOST_KEY] }, (connection) => {
		ends.add(connection);
		connection.on("error", () => {});
		connection.on("close", () => ends.delete(connection));
		connection.on("authentication", (ctx) => (host.refusesSignIn ? ctx.reject() : ctx.accept()));
		connection.on("ready", () => {
			connection.on("session", (accept) => {
				accept().on("exec", (acceptExec, _reject, info) => {
					const stream = acceptExec();
					host.commands.push(info.command);
					if (info.command.includes("--stdio")) {
						host.agents.push(new FakeAgent(stream as unknown as Duplex, host.options));
					} else {
						stream.exit(1);
						stream.end();
					}
				});
			});
		});
	});
	// Its own TCP server underneath, which ssh2 types as an emitter only.
	(server as unknown as { _srv: net.Server })._srv.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	host.port = (server.address() as net.AddressInfo).port;
	host.close = async () => {
		host.drop();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	};
	return host;
}

// ─── The hub ─────────────────────────────────────────────────────────────────

/** The writers of the detail that had a line, of every hub of the spec file. */
const writers = new Set<DetailFiles>();
const { write } = DetailFiles.prototype;
DetailFiles.prototype.write = function (this: DetailFiles, line: string): void {
	writers.add(this);
	write.call(this, line);
};

export type DetailLine = Record<string, unknown> & { msg: string };

export interface Window {
	readonly heard: ProtocolMessage[];
	send(message: ProtocolMessage): void;
	/** Start a terminal and give its id. */
	spawn(hostId: string, extra?: Record<string, unknown>): Promise<string>;
}

/** What outlives a hub: its folders and its databases. A second hub can start on them. */
export class HubHome {
	readonly dir = makeTempDir("lasterm-log-detail-");
	readonly logsDir = join(this.dir, "logs");
	readonly configDir = join(this.dir, "config");
	readonly configFile = join(this.configDir, "config.toml");
	readonly dbs: DatabaseManager = openTestDatabases();
	readonly dal = new MetaDAL(this.dbs.meta);
	readonly keyPath = join(this.dir, "client.pem");
	private readonly hubs: TestHub[] = [];

	constructor(config = "") {
		mkdirSync(this.configDir, { recursive: true });
		writeFileSync(this.configFile, config);
		writeFileSync(this.keyPath, CLIENT_KEY, { mode: 0o600 });
	}

	/** Start a hub. Its local agent is the daemon at `[agent] socket_path`. */
	async start(options: { hubLogger?: HubLogger; logsDir?: string } = {}): Promise<TestHub> {
		const server = await createServer({
			tls: getTestTls(),
			logger: false,
			dbManager: this.dbs,
			skipShellDiscovery: true,
			authToken: TOKEN,
			authConfig: { tokenTtlDays: 90 },
			configDir: this.configDir,
			logsDir: this.logsDir,
			...options,
		});
		await server.ready();
		const hub = new TestHub(server, this);
		this.hubs.push(hub);
		return hub;
	}

	get localHostId(): string {
		const [host] = this.dal.listLocalHosts();
		if (host === undefined) throw new Error("no local host");
		return host.id;
	}

	files(): string[] {
		try {
			return readdirSync(this.logsDir)
				.filter((name) => name.startsWith("hub-detail."))
				.sort();
		} catch {
			return [];
		}
	}

	/** Every line of the detail, in the order it was written. */
	lines(): DetailLine[] {
		// A line still being written has no line feed yet.
		return this.text()
			.split("\n")
			.slice(0, -1)
			.filter(Boolean)
			.map((line) => JSON.parse(line) as DetailLine);
	}

	text(): string {
		return this.files()
			.map((name) => readFileSync(join(this.logsDir, name), "utf8"))
			.join("");
	}

	config(): string {
		return readFileSync(this.configFile, "utf8");
	}

	async close(): Promise<void> {
		for (const hub of this.hubs) await hub.stop();
		this.dbs.close();
		await removeTempDir(this.dir);
	}
}

export class TestHub {
	private stopped = false;
	private readonly sockets: { terminate(): void }[] = [];

	constructor(
		readonly server: FastifyInstance,
		private readonly home: HubHome,
	) {}

	request(method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", url: string, body?: object) {
		return this.server.inject({
			method,
			url,
			headers: { authorization: `Bearer ${TOKEN}` },
			...(body !== undefined && { payload: body }),
		});
	}

	get localHostId(): string {
		return this.home.localHostId;
	}

	/** A remote host, whose key is already known. */
	async addHost(label: string, port = 1): Promise<Host> {
		const response = await this.request("POST", "/api/hosts", {
			type: "ssh",
			label,
			ssh_host: "127.0.0.1",
			ssh_port: port,
			ssh_auth: "key",
			ssh_key_path: this.home.keyPath,
			ssh_remote_daemon: false,
		});
		if (response.statusCode !== 201) throw new Error(response.body);
		return this.trust(response.json().id);
	}

	/** The key at this host's address is the one expected there. */
	trust(id: string): Host {
		const { dal } = this.home;
		const host = dal.getHost(id) as Host;
		dal.updateHostFingerprint(
			host.id,
			HOST_FINGERPRINT,
			targetRoute(host, (jump) => sshAddress(dal.getHost(jump))),
		);
		return host;
	}

	async state(): Promise<LoggingState> {
		const response = await this.request("GET", "/api/logging");
		if (response.statusCode !== 200) throw new Error(response.body);
		return readState(response.json());
	}

	async machine(id: string): Promise<MachineLogging> {
		const found = (await this.state()).machines.find((machine) => machine.id === id);
		if (found === undefined) throw new Error(`no machine ${id}`);
		return found;
	}

	/** Switch one machine, or every one with `null`. */
	async turn(machine: string | null, on: boolean): Promise<LoggingState> {
		const url = machine === null ? "/api/logging" : `/api/logging/machines/${machine}`;
		const response = await this.request("PUT", url, { on });
		if (response.statusCode !== 200) throw new Error(`${response.statusCode} ${response.body}`);
		return readState(response.json());
	}

	/** Connect a remote host as its menu does, and wait for its agent. */
	async connect(host: Host, end: Pick<AgentEnd, "agents">): Promise<FakeAgent> {
		const before = end.agents.length;
		const response = await this.request("POST", `/api/hosts/${host.id}/connect`);
		if (response.statusCode >= 300) throw new Error(`${response.statusCode} ${response.body}`);
		await until("its agent", () => end.agents.length > before);
		await until("connected", async () => (await this.machine(host.id)).agentConnected);
		return end.agents.at(-1) as FakeAgent;
	}

	async window(): Promise<Window> {
		const socket = await this.server.injectWS("/ws", {
			socket: { remoteAddress: "127.0.0.1" },
		} as never);
		this.sockets.push(socket);
		const heard: ProtocolMessage[] = [];
		socket.on("message", (data: unknown) => {
			heard.push(decodeMessage(new Uint8Array(data as Buffer)));
		});
		const send = (message: ProtocolMessage): void => {
			socket.send(encodeMessage(message));
		};
		send({ type: "AUTH", token: TOKEN });
		await until("STATE_SYNC", () => heard.some((message) => message.type === "STATE_SYNC"));
		return {
			heard,
			send,
			spawn: async (hostId, extra = {}) => {
				const requestId = generateId();
				send({ type: "SPAWN", hostId, requestId, cols: 80, rows: 24, ...extra } as ProtocolMessage);
				const answers = () =>
					heard.filter((message) => (message as { requestId?: string }).requestId === requestId);
				await until("an answer to SPAWN", () => answers().length > 0);
				const [answer] = answers();
				if (answer?.type !== "SPAWN_OK") throw new Error(`not started: ${JSON.stringify(answer)}`);
				return (answer as { channelId: string }).channelId;
			},
		};
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		for (const socket of this.sockets) socket.terminate();
		await this.server.close();
		// A connection it just closed still settles, which a process that exits never sees.
		await pause(50);
	}

	/**
	 * Every line of the detail, once those logged so far are in the files. A
	 * message's line is logged before the hub acts on it: what a window heard,
	 * or an answer said, is in them.
	 */
	async lines(count = 1): Promise<DetailLine[]> {
		await until(`${count} lines of detail`, () => this.home.lines().length >= count);
		for (const files of writers) await files.flush(10_000);
		return this.home.lines();
	}
}

/** The answer as the wire gives it, in the names of the code. */
function readState(body: {
	by_hand: LoggingState["byHand"];
	machines: {
		id: string;
		on: boolean;
		state: MachineLogging["state"];
		date: string | null;
		agent_connected: boolean;
		logs_dir: string | null;
	}[];
}): LoggingState {
	return {
		byHand: body.by_hand,
		machines: body.machines.map(({ agent_connected, logs_dir, ...machine }) => ({
			...machine,
			agentConnected: agent_connected,
			logsDir: logs_dir,
		})),
	};
}
