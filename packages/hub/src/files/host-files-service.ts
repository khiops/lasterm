import type { HostOs } from "@lasterm/shared";
import type { Client as SshClient } from "ssh2";
import { readRemoteSystem, type SftpSupport } from "../session/agent-deployer.js";
import { PowerShellLoop } from "../session/powershell-loop.js";
import {
	AGENT_FILES_BUDGET_MS,
	AgentBudget,
	type AgentFilesPort,
	AgentFirstFiles,
	speaksFiles,
} from "./agent-files.js";
import { ExecFileBackend } from "./exec-files.js";
import { ExecReadBackend } from "./exec-read.js";
import { ExecUploadBackend } from "./exec-upload.js";
import { expandVariables, lookupIn, referencedVariables } from "./expand-vars.js";
import {
	type FallbackErrorCode,
	FileAccessError,
	type FileBackend,
	type FileEntry,
	type FileErrorCode,
	type FileListing,
	type FileStat,
	type FreeSpace,
	finishListing,
	isDefinitive,
	REASONS,
} from "./host-files.js";
import {
	normaliseHostPath,
	type PathStyle,
	parentOf,
	pathStyleOf,
	WINDOWS_ROOT,
} from "./host-paths.js";
import { LocalFileBackend, localHostOs } from "./local-files.js";
import { LocalUploadBackend } from "./local-upload.js";
import { LocalReadBackend, type OpenedFile, type ReadBackend } from "./read-backend.js";
import { SFTP_IDLE_MS, SftpFileBackend, SharedSftp } from "./sftp-files.js";
import { SftpReadBackend } from "./sftp-read.js";
import { SftpUploadBackend } from "./sftp-upload.js";
import { type TreeEntry, type TreeLimits, type TreeReader, walkTree } from "./tree.js";
import type { UploadBackend } from "./upload-backend.js";

/** What the service reads of a host's SSH connection: an `SshAgent`, connected. */
export interface SshFileHost {
	/** The ssh2 connection while it is up; null once it is lost or closed. */
	readonly sshConnection: SshClient | null;
	/** Whether the server offers SFTP, as the connection's probe found (#722); null until it has. */
	readonly sftpSupport: SftpSupport | null;
}

export interface HostFilesDeps {
	/** The host a terminal runs on, and its type; null for an unknown terminal. */
	channelHost(channelId: string): { hostId: string; hostType: string } | null;
	/** A host's type (`local`, `ssh`), null for one this hub does not know (#840). */
	hostType?(hostId: string): string | null;
	/** The OS recorded for a host, null when no connection has detected it yet. */
	hostOs(hostId: string): HostOs | null;
	/** The connected SSH agent of a remote host, or null when none is connected to this hub. */
	sshHost(hostId: string): SshFileHost | null;
	/**
	 * The connected agent of a host, local or remote, or null (#1201): listings and stats ask it
	 * first when it says `files`.
	 */
	agent?(hostId: string): AgentFilesPort | null;
	/** How long one listing or stat waits for the agent; `AGENT_FILES_BUDGET_MS` by default. */
	agentBudgetMs?: number;
	/**
	 * What decides the folder a panel opens at for a terminal (#836): its
	 * host's `transferFallbackDir` as the cascade resolves it for that
	 * terminal, and the variables its scopes and launch profile set, which the
	 * agent reads first when it expands a `cwd`. Absent: the home.
	 */
	startFolder?(channelId: string): StartFolderSettings;
	/** The local host's files; the hub's own file system unless a spec says otherwise. */
	local?: {
		backend: FileBackend;
		os: HostOs;
		upload?: UploadBackend;
		read?: ReadBackend;
		tree?: TreeReader;
	};
	/** What one tree may hold, `TREE_LIMITS` by default. */
	treeLimits?: TreeLimits;
	/** How long a host's SFTP session stays open unused; `SFTP_IDLE_MS` by default. */
	sftpIdleMs?: number;
	/** Told the bytes each download read over SSH commands received, for tests (#840). */
	onExecRead?: (bytes: number) => void;
	/** Called between an SFTP download's LSTAT and its OPEN, for tests (#840). */
	sftpBetweenLookAndOpen?: (path: string) => Promise<void>;
	/** Told when a download read's SSH command closes, for tests (#840). */
	onExecClose?: () => void;
	/** Called before an SFTP download's second look, for tests (#840). */
	sftpBeforeRecheck?: (path: string) => Promise<void>;
}

/** What the settings say of the folder a panel opens at, for one terminal. */
export interface StartFolderSettings {
	/** The folder for a terminal whose directory is unknown, as written: "" for the home. */
	readonly fallbackDir: string;
	/** The variables the terminal's SPAWN would carry, read before the host's own environment. */
	readonly env: Readonly<Record<string, string>>;
}

/** How long an SFTP server has to say it still answers, before the host is asked over SSH commands. */
const SFTP_ANSWER_MS = 10_000;

/** What `answer` says, or false once `ms` went by without it. */
function within(ms: number, answer: Promise<boolean>): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const late = setTimeout(() => resolve(false), ms);
		answer.then(resolve, reject).finally(() => clearTimeout(late));
	});
}

/** The errors that say the fallback folder cannot be opened, rather than that the host cannot be reached. */
const FALLBACK_REFUSALS: ReadonlySet<FileErrorCode> = new Set<FileErrorCode & FallbackErrorCode>([
	"NOT_FOUND",
	"NOT_A_DIRECTORY",
	"PERMISSION_DENIED",
	"UNSUPPORTED_PATH",
]);

/** Why the fallback folder `path` is not the one listed: a sentence, and its parts. */
function fallbackProblem(
	path: string,
	code: FallbackErrorCode,
	reason: string,
	detail?: string,
): Pick<FileListing, "fallbackProblem" | "fallbackError"> {
	return {
		fallbackProblem: `The fallback folder ${path} cannot be opened: ${reason}`,
		fallbackError: { path, code, ...(detail !== undefined ? { detail } : {}) },
	};
}

/** The host a download request names is not one this hub knows (#840). */
export class HostNotFound extends Error {
	constructor() {
		super("Host not found");
		this.name = "HostNotFound";
	}
}

/** What a download names its host by: the terminal it was asked from, or the host (#840). */
export type DownloadTarget = { readonly channelId: string } | { readonly hostId: string };

/**
 * One host's files, for an archive of several (#840): over the connection in
 * force when it was made, whatever replaces it.
 */
export interface ArchiveReader extends Pick<TreeReader, "answers"> {
	/** Open the regular file `path`, as `openForRead` does. */
	open(path: string): Promise<OpenedFile>;
}

/** The terminal a request names is not one this hub knows. */
export class ChannelNotFound extends Error {
	constructor() {
		super("Channel not found");
		this.name = "ChannelNotFound";
	}
}

/**
 * A remote host's files: over SFTP where the server offers it, and over SSH
 * commands where it does not or where SFTP failed without a verdict. An answer
 * that settles the request (`isDefinitive`) is not asked again another way;
 * when both ways failed, the error says what each said, as the agent
 * deployment does (#722).
 */
class RemoteFiles implements FileBackend {
	private readonly shared: SharedSftp;
	private readonly sftp: SftpFileBackend;
	private readonly exec: ExecFileBackend;

	constructor(
		private readonly client: SshClient,
		readonly style: PathStyle,
		private readonly support: () => SftpSupport | null,
		idleMs: number,
		private readonly onExecRead?: (bytes: number) => void,
		private readonly sftpBetweenLookAndOpen?: (path: string) => Promise<void>,
		private readonly onExecClose?: () => void,
		private readonly sftpBeforeRecheck?: (path: string) => Promise<void>,
	) {
		this.shared = new SharedSftp(client, idleMs);
		this.sftp = new SftpFileBackend(this.shared, style);
		this.exec = new ExecFileBackend(client, style, () => this.shared.lost);
	}

	home(): Promise<string> {
		return this.either((backend) => backend.home());
	}

	list(dir: string, hidden: boolean): Promise<FileEntry[]> {
		return this.either((backend) => backend.list(dir, hidden));
	}

	stat(path: string): Promise<FileEntry> {
		return this.either((backend) => backend.stat(path));
	}

	freeSpace(dir: string): Promise<{ available: number | null; total: number | null }> {
		return this.either((backend) => backend.freeSpace(dir));
	}

	mkdir(path: string): Promise<void> {
		return this.either((backend) => backend.mkdir(path));
	}

	/**
	 * Over SSH commands only: SFTP has no request for the environment. An exec
	 * channel gets the environment a remote agent started over SSH gets.
	 */
	env(names: readonly string[]): Promise<ReadonlyMap<string, string>> {
		return this.exec.env(names);
	}

	/**
	 * The way an upload writes on this host (#833): SFTP where the server
	 * offers it and its session opens, SSH commands otherwise. One way for a
	 * whole upload, unlike a listing: a file half written one way is not
	 * finished the other. Each upload holds its own, and lets go of it.
	 */
	async upload(): Promise<UploadBackend> {
		if (this.support()?.offered !== false) {
			try {
				await this.shared.current();
				return new SftpUploadBackend(this.shared, this.style, this.sftp);
			} catch {
				if (this.shared.lost) {
					throw new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost");
				}
			}
		}
		return new ExecUploadBackend(this.client, this.style, () => this.shared.lost, this.exec);
	}

	/**
	 * Open a file for a download (#840): over SFTP where the server offers it,
	 * else over SSH commands; an answer that settles it (missing, a link, not a
	 * file, changed) is not asked again the other way.
	 */
	async openForRead(path: string): Promise<OpenedFile> {
		const sftp = new SftpReadBackend(
			this.shared,
			this.style,
			this.sftpBetweenLookAndOpen,
			this.sftpBeforeRecheck,
		);
		const exec = new ExecReadBackend(
			this.client,
			this.style,
			() => this.shared.lost,
			this.onExecRead,
			this.onExecClose,
		);
		return this.either<OpenedFile>((backend) => (backend === this.sftp ? sftp : exec).open(path));
	}

	/**
	 * The folders of this host for one walk (#840). On Windows, those read over
	 * SSH commands are read by one PowerShell, let go of with the walk. One
	 * command at a time: each takes a session of the connection, whose number the
	 * host bounds (`MaxSessions`).
	 */
	treeReader(): TreeReader {
		const loop = this.style === "windows" ? new PowerShellLoop(this.client) : null;
		const exec =
			loop === null ? this.exec : this.exec.through((script, ms) => loop.run(script, ms));
		let last: Promise<unknown> = Promise.resolve();
		const inTurn = <T>(command: () => Promise<T>): Promise<T> => {
			const turn = last.then(command);
			last = turn.catch(() => {});
			return turn;
		};
		return {
			treeFolder: (dir, bounds) =>
				this.either((backend) => {
					if (backend === this.sftp) return this.sftp.treeFolder(dir, bounds);
					return inTurn(async () => {
						bounds.signal.throwIfAborted();
						return exec.treeFolder(dir);
					});
				}),
			answers: (signal) =>
				this.answers(signal, () =>
					inTurn(async () => {
						signal.throwIfAborted();
						return exec.answers();
					}),
				),
			close: () => loop?.release(),
		};
	}

	/**
	 * Whether the host still answers, as `TreeReader.answers`. By default its
	 * command has ended, and its session with it, when this answers.
	 */
	async answers(
		signal: AbortSignal,
		command: () => Promise<boolean> = () => this.exec.answers(),
	): Promise<boolean> {
		if (this.shared.lost) return false;
		signal.throwIfAborted();
		let answered =
			this.support()?.offered !== false && (await within(SFTP_ANSWER_MS, this.sftp.answers()));
		if (!answered) {
			signal.throwIfAborted();
			answered = await command();
		}
		// The connection may have gone just after the answer.
		return answered && !this.shared.lost;
	}

	private async either<T>(request: (backend: FileBackend) => Promise<T>): Promise<T> {
		const support = this.support();
		let sftpSaid: string;
		if (support?.offered === false) {
			sftpSaid = `the server does not offer SFTP (${support.reason})`;
		} else {
			try {
				return await request(this.sftp);
			} catch (error) {
				if (isDefinitive(error)) throw error;
				sftpSaid = error instanceof Error ? error.message : String(error);
			}
		}
		try {
			return await request(this.exec);
		} catch (error) {
			if (isDefinitive(error)) throw error;
			const execSaid = error instanceof Error ? error.message : String(error);
			throw new FileAccessError(
				"FILE_ACCESS_FAILED",
				`Over SFTP: ${sftpSaid}. Over SSH commands: ${execSaid}`,
				{ cause: error },
			);
		}
	}
}

/**
 * Browsing the files of the host a terminal runs on (#832): its folders, what a
 * path is, the free space, and a new folder. One interface, three ways to the
 * files: the hub's own file system for the local host, and for a remote one
 * SFTP or SSH commands over the hub's own connection to it.
 *
 * Nothing here logs: a path or a name is the user's, at any level, and a
 * listing is a routine request.
 */
export class HostFilesService {
	private readonly local: {
		backend: FileBackend;
		os: HostOs;
		upload: UploadBackend;
		read: ReadBackend;
		tree: TreeReader;
	};
	private readonly sftpIdleMs: number;
	private readonly remotes = new WeakMap<SshClient, RemoteFiles>();
	private readonly detected = new WeakMap<SshClient, Promise<HostOs | null>>();

	constructor(private readonly deps: HostFilesDeps) {
		const local = deps.local ?? { backend: new LocalFileBackend(), os: localHostOs() };
		this.local = {
			...local,
			upload: local.upload ?? new LocalUploadBackend(local.os),
			read: local.read ?? new LocalReadBackend(),
			tree: local.tree ?? localTreeReader(),
		};
		this.sftpIdleMs = deps.sftpIdleMs ?? SFTP_IDLE_MS;
	}

	/**
	 * The entries of the folder `path`, or of the folder a panel opens at
	 * without one (#836): the fallback folder the settings name for a terminal
	 * whose directory is unknown, its variables expanded on the host, else the
	 * account's home. A fallback folder that cannot be opened gives the home,
	 * and says why; a host that cannot be reached is said as it is. The
	 * terminal's live directory (#834) is the client's to ask for by its path.
	 */
	async list(channelId: string, path: string | undefined, hidden: boolean): Promise<FileListing> {
		const { backend, style } = await this.reachFiles(channelId);
		if (path !== undefined) {
			const dir = normalised(path, style);
			return finishListing(dir, await backend.list(dir, hidden), hidden);
		}
		const fallback = await this.fallbackListing(channelId, backend, style, hidden);
		if ("listing" in fallback) return fallback.listing;
		const home = await backend.home();
		return {
			...finishListing(home, await backend.list(home, hidden), hidden),
			start: "home",
			...fallback.problem,
		};
	}

	async stat(channelId: string, path: string): Promise<FileStat> {
		const { backend, style } = await this.reachFiles(channelId);
		const target = normalised(path, style);
		return { ...(await backend.stat(target)), path: target };
	}

	async freeSpace(channelId: string, path: string | undefined): Promise<FreeSpace> {
		const { backend, style } = await this.reach(channelId);
		const dir = path === undefined ? await backend.home() : normalised(path, style);
		return { path: dir, ...(await backend.freeSpace(dir)) };
	}

	/** Create the folder `path`; its parent must exist, and it must not. */
	async mkdir(channelId: string, path: string): Promise<{ path: string }> {
		const { backend, style } = await this.reach(channelId);
		const target = normalised(path, style);
		if (parentOf(target, style) === null) {
			throw new FileAccessError("UNSUPPORTED_PATH", "A root cannot be created");
		}
		await backend.mkdir(target);
		return { path: target };
	}

	/**
	 * The host a download reads from, by its terminal or by the host itself
	 * (#840: a folder download and a resume go by the host, so that closing the
	 * terminal never breaks them), and `path` normalised for it.
	 */
	async downloadTarget(
		target: DownloadTarget,
		path: string,
	): Promise<{ hostId: string; hostType: string; path: string; style: PathStyle }> {
		const host = this.hostOf(target);
		const style =
			host.hostType === "local"
				? pathStyleOf(this.local.os)
				: (await this.remote(host.hostId)).style;
		return { ...host, path: normalised(path, style), style };
	}

	/** Open the regular file `path` of a download's host (#840). */
	async openForRead(
		target: DownloadTarget,
		path: string,
	): Promise<{ hostId: string; path: string; style: PathStyle; file: OpenedFile }> {
		const resolved = await this.downloadTarget(target, path);
		const file =
			resolved.hostType === "local"
				? await this.local.read.open(resolved.path)
				: await (await this.remote(resolved.hostId)).openForRead(resolved.path);
		return { hostId: resolved.hostId, path: resolved.path, style: resolved.style, file };
	}

	/**
	 * Everything the folder `path` of a host holds (#840), read the way
	 * `openForRead` reads its files and never through the agent, until `signal`
	 * is aborted.
	 */
	async tree(
		hostId: string,
		path: string,
		signal: AbortSignal,
	): Promise<{ path: string; entries: readonly TreeEntry[] }> {
		const target = await this.downloadTarget({ hostId }, path);
		if (target.style === "windows" && target.path === WINDOWS_ROOT) {
			throw new FileAccessError("UNSUPPORTED_PATH", "The list of drives is not a folder");
		}
		const reader =
			target.hostType === "local" ? this.local.tree : (await this.remote(hostId)).treeReader();
		try {
			return await walkTree(reader, target.path, target.style, signal, this.deps.treeLimits);
		} finally {
			reader.close();
		}
	}

	/** The files of a host for one archive. */
	async archiveReader(hostId: string): Promise<ArchiveReader> {
		if (this.hostOf({ hostId }).hostType === "local") {
			const { read, tree, os } = this.local;
			return {
				open: async (path) => read.open(normalised(path, pathStyleOf(os))),
				answers: (signal) => tree.answers(signal),
			};
		}
		const remote = await this.remote(hostId);
		return {
			open: async (path) => remote.openForRead(normalised(path, remote.style)),
			answers: (signal) => remote.answers(signal),
		};
	}

	/** The host a download target names; `ChannelNotFound` or `HostNotFound` otherwise. */
	hostOf(target: DownloadTarget): { hostId: string; hostType: string } {
		if ("channelId" in target) return this.channelHost(target.channelId);
		const hostType = this.deps.hostType?.(target.hostId) ?? null;
		if (hostType === null) throw new HostNotFound();
		return { hostId: target.hostId, hostType };
	}

	/**
	 * The fallback folder's listing, or why there is none: no fallback set
	 * (no problem), or one that cannot be opened (its problem). Its variables
	 * are expanded as the agent expands a terminal's `cwd`: from the
	 * terminal's own variables, then from the host's environment, without
	 * regard to case on Windows.
	 */
	private async fallbackListing(
		channelId: string,
		backend: FileBackend,
		style: PathStyle,
		hidden: boolean,
	): Promise<{ listing: FileListing } | { problem?: ReturnType<typeof fallbackProblem> }> {
		const settings = this.deps.startFolder?.(channelId);
		const written = settings?.fallbackDir.trim() ?? "";
		if (settings === undefined || written === "") return {};
		const ignoreCase = style === "windows";
		const ownVariables = lookupIn(settings.env, ignoreCase);
		const fromHost = referencedVariables(written).filter(
			(name) => ownVariables(name) === undefined,
		);
		let hostVariables: (name: string) => string | undefined = () => undefined;
		if (fromHost.length > 0) {
			try {
				hostVariables = lookupIn(await backend.env(fromHost), ignoreCase);
			} catch (error) {
				// A connection lost is said as it is; anything else leaves the
				// variables unread, and the folder they name unknown.
				if (error instanceof FileAccessError && error.code === "HOST_NOT_CONNECTED") throw error;
				const said = error instanceof Error ? error.message : String(error);
				return {
					problem: fallbackProblem(
						written,
						"VARIABLES_UNREADABLE",
						`its variables could not be read on the host (${said})`,
						said,
					),
				};
			}
		}
		const expanded = expandVariables(written, (name) => ownVariables(name) ?? hostVariables(name));
		const dir = normaliseHostPath(expanded, style);
		if (!dir.ok)
			return { problem: fallbackProblem(expanded, "UNSUPPORTED_PATH", dir.reason, dir.reason) };
		try {
			const listing = finishListing(dir.path, await backend.list(dir.path, hidden), hidden);
			return { listing: { ...listing, start: "fallback" } };
		} catch (error) {
			if (error instanceof FileAccessError && FALLBACK_REFUSALS.has(error.code)) {
				const code = error.code as FallbackErrorCode;
				if (code === "UNSUPPORTED_PATH")
					return { problem: fallbackProblem(dir.path, code, error.message, error.message) };
				return {
					problem: fallbackProblem(dir.path, code, REASONS[code as keyof typeof REASONS]),
				};
			}
			throw error;
		}
	}

	/** The host a terminal runs on, and its type; ChannelNotFound for one this hub does not know. */
	channelHost(channelId: string): { hostId: string; hostType: string } {
		const channel = this.deps.channelHost(channelId);
		if (channel === null) throw new ChannelNotFound();
		return channel;
	}

	/**
	 * The way an upload writes on a host, for one upload, which lets go of it
	 * when it is done with it (`UploadBackend.release`). The host must be
	 * connected: `HOST_NOT_CONNECTED` otherwise.
	 */
	async uploadBackend(hostId: string, hostType: string): Promise<UploadBackend> {
		if (hostType === "local") return this.local.upload;
		return (await this.remote(hostId)).upload();
	}

	private async reach(
		channelId: string,
	): Promise<{ backend: FileBackend; style: PathStyle; hostId: string }> {
		const channel = this.channelHost(channelId);
		if (channel.hostType === "local") {
			return {
				backend: this.local.backend,
				style: pathStyleOf(this.local.os),
				hostId: channel.hostId,
			};
		}
		const remote = await this.remote(channel.hostId);
		return { backend: remote, style: remote.style, hostId: channel.hostId };
	}

	/**
	 * The way to a host's files for one listing or stat (#1201): through its agent first when it
	 * says `files`, the hub's own way behind it, all of the request's agent requests sharing one
	 * budget.
	 */
	private async reachFiles(channelId: string): Promise<{ backend: FileBackend; style: PathStyle }> {
		const { backend, style, hostId } = await this.reach(channelId);
		const agent = this.deps.agent?.(hostId) ?? null;
		if (agent === null || !speaksFiles(agent)) return { backend, style };
		const budget = new AgentBudget(this.deps.agentBudgetMs ?? AGENT_FILES_BUDGET_MS);
		return { backend: new AgentFirstFiles(agent, backend, style, budget), style };
	}

	private async remote(hostId: string): Promise<RemoteFiles> {
		const host = this.deps.sshHost(hostId);
		const client = host?.sshConnection ?? null;
		if (host === null || client === null) {
			throw new FileAccessError(
				"HOST_NOT_CONNECTED",
				"This terminal's host is not connected to the hub: connect it first",
			);
		}
		let remote = this.remotes.get(client);
		if (remote === undefined) {
			const os = this.deps.hostOs(hostId) ?? (await this.detectOs(client));
			if (os === null) {
				throw new FileAccessError(
					"FILE_ACCESS_FAILED",
					"The host's system could not be detected, so its paths cannot be read",
				);
			}
			// Another request may have set it up while this one asked the host.
			remote =
				this.remotes.get(client) ??
				new RemoteFiles(
					client,
					pathStyleOf(os),
					() => host.sftpSupport,
					this.sftpIdleMs,
					this.deps.onExecRead,
					this.deps.sftpBetweenLookAndOpen,
					this.deps.onExecClose,
					this.deps.sftpBeforeRecheck,
				);
			this.remotes.set(client, remote);
		}
		return remote;
	}

	/** The OS of a host none of whose connections has recorded it, asked once per connection. */
	private detectOs(client: SshClient): Promise<HostOs | null> {
		let detected = this.detected.get(client);
		if (detected === undefined) {
			detected = readRemoteSystem(client).then(
				(system) => system?.parsed?.os ?? null,
				() => null,
			);
			this.detected.set(client, detected);
		}
		return detected;
	}
}

/** The hub's own folders. */
function localTreeReader(): TreeReader {
	const backend = new LocalFileBackend();
	return {
		treeFolder: (dir, bounds) => backend.treeFolder(dir, bounds),
		answers: async () => true,
		close: () => {},
	};
}

function normalised(path: string, style: PathStyle): string {
	const result = normaliseHostPath(path, style);
	if (!result.ok) throw new FileAccessError("UNSUPPORTED_PATH", result.reason);
	return result.path;
}
