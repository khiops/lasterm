import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { registerFileArchiveRoutes } from "../api/file-archive.js";
import { registerFileContentRoutes } from "../api/file-content.js";
import { registerFileRoutes } from "../api/files.js";
import type { SftpServerOptions } from "../session/sftp-server.fixture.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import type { AgentFilesPort } from "./agent-files.js";
import { DownloadTickets } from "./download-tickets.js";
import { HostFilesService } from "./host-files-service.js";
import { joinHostPath, normaliseHostPath, type PathStyle } from "./host-paths.js";
import { LocalFileBackend, localHostOs } from "./local-files.js";
import { LocalReadBackend } from "./read-backend.js";
import { type MockSshHost, startMockSshHost } from "./ssh-host.fixture.js";
import type { TreeLimits, TreeReader } from "./tree.js";
import { machineStyle } from "./upload-backends.fixture.js";

/**
 * The ways the hub reads a host's files for a download (#840), each behind the
 * routes a client calls and on a folder of this machine: the hub's own file
 * system, SFTP on a mock host, and SSH commands on a mock host without SFTP.
 */

/** The terminal whose host is read. */
export const CHANNEL = "01K840CHAN0000000000000001";

/** Its host. */
export const HOST = "01K840HOST0000000000000001";

export interface ReadHarness {
	readonly server: FastifyInstance;
	/** The host path of `name` in the harness's folder. */
	at(...names: string[]): string;
	/** Where `name` is on this machine. */
	local(...names: string[]): string;
	/** Bytes the source read so far. */
	read(): number;
	/** How many opened sources were closed so far. */
	closed(): number;
	/** List the harness's folder through the same host's files, as the panel does. */
	list(): Promise<unknown>;
	/** Download responses the route counts as holding the host now. */
	holding(): number;
	readonly host: MockSshHost | null;
	/** Set what runs between the `lstat` and the open (local only). */
	between(hook: ((path: string) => Promise<void>) | null): void;
	/** Set what runs before the second look (local only). */
	beforeRecheck(hook: ((path: string) => Promise<void>) | null): void;
	close(): Promise<void>;
}

export interface ReadBackendKind {
	readonly name: string;
	readonly runs: boolean;
	readonly transport: "local" | "sftp" | "exec";
	start(options?: {
		fstat?: boolean | "fails";
		prelude?: string;
		rewriteStdout?: (stdout: Buffer) => Buffer;
		sftpIdleMs?: number;
		sftpBetween?: (path: string) => Promise<void>;
		sftpBeforeRecheck?: (path: string) => Promise<void>;
		/** What the mock SFTP server does before a request, and which types it leaves out. */
		sftpServer?: Pick<
			SftpServerOptions,
			"before" | "withoutType" | "withoutSize" | "exec" | "allowExec"
		>;
		/** The environment a host's SSH commands run with. */
		execEnv?: NodeJS.ProcessEnv;
		/** Whether a host without SFTP is taken for one that offers it. */
		saysSftp?: boolean;
		/** Whether a host runs a command it is sent, asked with those it runs already. */
		allowExec?: (running: number) => boolean;
		/** What reads the hub's own folders in place of its file system. */
		treeReader?: TreeReader;
		/** What one tree may hold. */
		treeLimits?: TreeLimits;
		/** The host's connected agent. */
		agent?: AgentFilesPort;
	}): Promise<ReadHarness>;
}

type StartOptions = NonNullable<Parameters<ReadBackendKind["start"]>[0]>;

function sharedDeps({ treeLimits, agent }: StartOptions) {
	return {
		...(treeLimits !== undefined ? { treeLimits } : {}),
		...(agent !== undefined ? { agent: () => agent } : {}),
	};
}

/** The folder `dir` as the panel is given it. */
async function listed(server: FastifyInstance, dir: string): Promise<unknown> {
	const response = await server.inject({
		method: "GET",
		url: `/api/channels/${CHANNEL}/files?path=${encodeURIComponent(dir)}`,
	});
	return response.json();
}

/** Take an archive's ticket for its route, as the hub's own hook does. */
export function takeArchiveTickets(server: FastifyInstance, tickets: DownloadTickets): void {
	server.decorateRequest("downloadGrant", null);
	server.addHook("onRequest", async (request) => {
		const { ticket } = request.query as { ticket?: string };
		const { hostId } = request.params as { hostId?: string };
		if (ticket === undefined || hostId === undefined) return;
		request.downloadGrant = tickets.take(ticket, "archive", hostId);
	});
}

/** Download responses holding their host, as the session manager counts them. */
let holding = 0;

export async function serverFor(files: HostFilesService): Promise<FastifyInstance> {
	const server = Fastify({ logger: false, forceCloseConnections: true });
	const tickets = new DownloadTickets();
	const holds = {
		responseOpening: () => () => {},
		responseOpen: () => {
			holding++;
			let released = false;
			return () => {
				if (!released) holding--;
				released = true;
			};
		},
	};
	registerFileContentRoutes(server, { files, tickets, ...holds });
	takeArchiveTickets(server, tickets);
	registerFileArchiveRoutes(server, { files, tickets, ...holds });
	registerFileRoutes(server, { files, writerCheck: () => "holder" });
	await server.ready();
	return server;
}

function hostPath(path: string, style: PathStyle): string {
	const normalised = normaliseHostPath(path, style);
	if (!normalised.ok) throw new Error(normalised.reason);
	return normalised.path;
}

export const LOCAL: ReadBackendKind = {
	name: "the hub's own file system",
	runs: true,
	transport: "local",
	start: async (options = {}) => {
		const root = makeTempDir("lasterm-read-local-");
		let count = 0;
		let between: ((path: string) => Promise<void>) | null = null;
		let beforeRecheck: ((path: string) => Promise<void>) | null = null;
		let closes = 0;
		const files = new HostFilesService({
			channelHost: () => ({ hostId: HOST, hostType: "local" }),
			hostType: () => "local",
			...sharedDeps(options),
			hostOs: () => null,
			sshHost: () => null,
			local: {
				backend: new LocalFileBackend(),
				os: localHostOs(),
				...(options.treeReader !== undefined ? { tree: options.treeReader } : {}),
				read: new LocalReadBackend({
					betweenLookAndOpen: async (path) => {
						await between?.(path);
					},
					beforeRecheck: async (path) => {
						await beforeRecheck?.(path);
					},
					onRead: (bytes) => {
						count += bytes;
					},
					onClose: () => {
						closes++;
					},
				}),
			},
		});
		const server = await serverFor(files);
		const dir = hostPath(root, machineStyle);
		return {
			server,
			at: (...names) => names.reduce((path, name) => joinHostPath(path, name, machineStyle), dir),
			local: (...names) => join(root, ...names),
			read: () => count,
			closed: () => closes,
			list: () => listed(server, dir),
			holding: () => holding,
			host: null,
			between: (hook) => {
				between = hook;
			},
			beforeRecheck: (hook) => {
				beforeRecheck = hook;
			},
			close: async () => {
				await server.close();
				await removeTempDir(root);
			},
		};
	},
};

export function sftpKind(style: PathStyle): ReadBackendKind {
	return {
		name: `SFTP, ${style === "windows" ? "Windows-shaped" : "POSIX"}`,
		runs: true,
		transport: "sftp",
		start: async (options = {}) => {
			const root = makeTempDir("lasterm-read-sftp-");
			let count = 0;
			let closes = 0;
			const host = await startMockSshHost({
				view: { style, root },
				onRead: (bytes) => {
					count += bytes;
				},
				onCloseFile: () => {
					closes++;
				},
				...(options.fstat !== undefined ? { fstat: options.fstat } : {}),
				...options.sftpServer,
			});
			const files = new HostFilesService({
				channelHost: () => ({ hostId: HOST, hostType: "ssh" }),
				hostType: () => "ssh",
				...sharedDeps(options),
				hostOs: () => (style === "windows" ? "windows" : "linux"),
				sshHost: () => ({ sshConnection: host.client, sftpSupport: { offered: true } }),
				...(options.sftpIdleMs !== undefined ? { sftpIdleMs: options.sftpIdleMs } : {}),
				...(options.sftpBetween !== undefined
					? { sftpBetweenLookAndOpen: options.sftpBetween }
					: {}),
				...(options.sftpBeforeRecheck !== undefined
					? { sftpBeforeRecheck: options.sftpBeforeRecheck }
					: {}),
			});
			const server = await serverFor(files);
			const base = style === "windows" ? join(root, "C", "dl") : join(root, "dl");
			mkdirSync(base, { recursive: true });
			const dir = style === "windows" ? "C:\\dl" : "/dl";
			return {
				server,
				at: (...names) => names.reduce((path, name) => joinHostPath(path, name, style), dir),
				local: (...names) => join(base, ...names),
				read: () => count,
				closed: () => closes,
				list: () => listed(server, dir),
				holding: () => holding,
				host,
				between: () => {
					throw new Error("local only");
				},
				beforeRecheck: () => {
					throw new Error("local only");
				},
				close: async () => {
					await server.close();
					await host.close();
					await removeTempDir(root);
				},
			};
		},
	};
}

export function execKind(style: PathStyle): ReadBackendKind {
	return {
		name: `SSH commands, ${style === "windows" ? "Windows" : "POSIX"}`,
		runs: style === machineStyle,
		transport: "exec",
		start: async (options = {}) => {
			const root = makeTempDir("lasterm-read-exec-");
			let count = 0;
			let closes = 0;
			const { allowExec } = options;
			const host: MockSshHost = await startMockSshHost({
				sftp: false,
				...(allowExec !== undefined
					? { allowExec: () => allowExec(host.server.running().length) }
					: {}),
				...(style === "windows" ? { shell: "cmd" as const } : {}),
				...(options.prelude !== undefined ? { prelude: options.prelude } : {}),
				...(options.execEnv !== undefined ? { execEnv: options.execEnv } : {}),
				...(options.rewriteStdout !== undefined ? { rewriteStdout: options.rewriteStdout } : {}),
			});
			const files = new HostFilesService({
				channelHost: () => ({ hostId: HOST, hostType: "ssh" }),
				hostType: () => "ssh",
				...sharedDeps(options),
				hostOs: () => (style === "windows" ? "windows" : "linux"),
				sshHost: () => ({
					sshConnection: host.client,
					sftpSupport:
						options.saysSftp === true
							? { offered: true }
							: { offered: false, reason: "not offered" },
				}),
				onExecRead: (bytes) => {
					count += bytes;
				},
				onExecClose: () => {
					closes++;
				},
			});
			const server = await serverFor(files);
			const dir = hostPath(root, style);
			return {
				server,
				at: (...names) => names.reduce((path, name) => joinHostPath(path, name, style), dir),
				local: (...names) => join(root, ...names),
				read: () => count,
				closed: () => closes,
				list: () => listed(server, dir),
				holding: () => holding,
				host,
				between: () => {
					throw new Error("local only");
				},
				beforeRecheck: () => {
					throw new Error("local only");
				},
				close: async () => {
					await server.close();
					await host.close();
					await removeTempDir(root);
				},
			};
		},
	};
}

export const KINDS: readonly ReadBackendKind[] = [
	LOCAL,
	sftpKind("posix"),
	sftpKind("windows"),
	execKind("posix"),
	execKind("windows"),
];
