import { Readable } from "node:stream";
import type { Client as SshClient } from "ssh2";
import { quotePosix } from "../session/remote-daemon.js";
import { sshExec } from "../session/ssh-exec.js";
import {
	describeError,
	encodedPowerShell,
	execWithStdin,
	exitFailure,
	powerShellPathVariable,
	readableStderr,
	WINDOWS_REPLY_MARKER,
	windowsReply,
} from "../session/ssh-file-transport.js";
import {
	entryFromMode,
	FileAccessError,
	type FileBackend,
	type FileEntry,
	type FileErrorCode,
	isoFromSeconds,
	type LinkKind,
	linkKindOfMode,
	REASONS,
	rootEntry,
} from "./host-files.js";
import { baseNameOf, normaliseHostPath, type PathStyle, parentOf } from "./host-paths.js";
import { type TreeBackend, type TreeItem, treeItemOf, unreadable } from "./tree.js";

/**
 * A host's files over SSH commands, for a server that offers no SFTP (#722,
 * #723) or whose SFTP failed: a POSIX `sh` script, or an encoded PowerShell on
 * a Windows host. Every path reaches the host as data — single-quoted for `sh`,
 * Base64 for PowerShell (#714) — and every name comes back as Base64 of its
 * bytes, so nothing in a name is read by a shell, and any byte survives.
 *
 * The answer follows `WINDOWS_REPLY_MARKER`, on POSIX hosts too: whatever the
 * account's shell prints first (#749) comes before it. Its first line is `OK`
 * or what went wrong, by its error code.
 */

/** How long a POSIX script may go without a byte moving before it is given up. */
const POSIX_STALL_MS = 30_000;

/** How long a PowerShell command may take, on top of the shell's start-up (`sshExec`). */
const WINDOWS_TIMEOUT_MS = 30_000;

/** The codes a script may answer instead of `OK`. */
const SCRIPT_CODES: ReadonlySet<string> = new Set<FileErrorCode>([
	"NOT_FOUND",
	"NOT_A_DIRECTORY",
	"ALREADY_EXISTS",
	"PERMISSION_DENIED",
	"LINK_NOT_FOLLOWED",
]);

function decodeBase64(text: string): Buffer {
	return Buffer.from(text.replace(/\s+/g, ""), "base64");
}

/** Bytes a host printed for a name, as text: UTF-8, as SFTP reads names too, a leading U+FEFF kept. */
function decodeName(bytes: Buffer): string {
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

// ─── POSIX ────────────────────────────────────────────────────────────────────

/**
 * The shell's prelude: `r` prints the marker and an answer, and ends the
 * script. The script reads nothing on its stdin, which carries the script
 * itself (`sh -s`).
 */
const POSIX_PRELUDE = `M=${WINDOWS_REPLY_MARKER}
r() { printf '%s\\n%s\\n' "$M" "$1"; exit 0; }
`;

export function posixScript(body: string): string {
	return `{\n${POSIX_PRELUDE}${body}\n} </dev/null\n`;
}

/**
 * Prints, for the names a glob gave (none when it matched nothing, and is itself
 * the one name): `S` then `stat -c '%f %s %Y'` per name (raw mode in
 * hexadecimal, size, mtime), `- - -` for one that could not be read, gone or
 * not; `N` then every name, each followed by `/` (the one byte no name holds),
 * as Base64; `L` then, unless `T` is set, per link, its index, the followed mode (`-` when it
 * leads nowhere) and its target as Base64; then `E`. `stat -c` is GNU
 * coreutils' and BusyBox's alike. One `stat` for the whole group, unless one
 * name fails it.
 */
const POSIX_GROUP = `T=
g() {
	case $1 in '*'|'.[!.]*'|'..?*') [ "$#" -gt 1 ] || [ -e "$1" ] || [ -L "$1" ] || return 0;; esac
	echo S
	if s=$(stat -c '%f %s %Y' -- "$@" 2>/dev/null); then printf '%s\\n' "$s"
	else for f do stat -c '%f %s %Y' -- "$f" 2>/dev/null || echo '- - -'; done
	fi
	echo N
	printf '%s/' "$@" | base64
	echo L
	i=0
	for f do
		i=$((i+1))
		[ -z "$T" ] && [ -L "$f" ] || continue
		k=$(stat -L -c %f -- "$f" 2>/dev/null) || k=-
		printf '%s %s ' "$i" "$k"
		readlink -- "$f" | base64 | tr -d '\\n'
		echo
	done
	echo E
}
`;

/** The last line of a folder listed for a download: without it, the answer was cut short. */
const LISTED = "Z";

/**
 * The script that lists `dir`, its hidden entries too when `hidden` (see
 * `POSIX_GROUP`); with `tree`, for a download of it, a `dir` that is a link is
 * refused, nothing is asked of its links, and `LISTED` ends the answer.
 */
export function posixListScript(dir: string, hidden: boolean, tree = false): string {
	return posixScript(
		[
			`d=${quotePosix(dir)}`,
			...(tree ? [`[ ! -L "$d" ] || r LINK_NOT_FOLLOWED`] : []),
			`[ -e "$d" ] || [ -L "$d" ] || r NOT_FOUND`,
			`[ -d "$d" ] || r NOT_A_DIRECTORY`,
			`cd -- "$d" 2>/dev/null && [ -r . ] || r PERMISSION_DENIED`,
			`printf '%s\\nOK\\n' "$M"`,
			POSIX_GROUP,
			...(tree ? ["T=1"] : []),
			...(hidden ? ["g .[!.]*", "g ..?*"] : []),
			"g *",
			...(tree ? [`echo ${LISTED}`] : []),
		].join("\n"),
	);
}

/** The script that says what `path` is, as one group of `POSIX_GROUP`. */
export function posixStatScript(path: string): string {
	return posixScript(
		[
			`p=${quotePosix(path)}`,
			`[ -e "$p" ] || [ -L "$p" ] || r NOT_FOUND`,
			`stat -c %f -- "$p" >/dev/null 2>&1 || r PERMISSION_DENIED`,
			`printf '%s\\nOK\\n' "$M"`,
			POSIX_GROUP,
			`g "$p"`,
		].join("\n"),
	);
}

/** The script that prints `df -Pk` for `dir`. */
export function posixFreeSpaceScript(dir: string): string {
	return posixScript(
		[
			`d=${quotePosix(dir)}`,
			`[ -e "$d" ] || r NOT_FOUND`,
			`o=$(df -Pk -- "$d") || r FAILED`,
			`printf '%s\\nOK\\n%s\\n' "$M" "$o"`,
		].join("\n"),
	);
}

/** The script that creates the folder `path` in `parent`, and only that one. */
export function posixMkdirScript(path: string, parent: string): string {
	return posixScript(
		[
			`p=${quotePosix(path)}`,
			`q=${quotePosix(parent)}`,
			`[ -e "$p" ] || [ -L "$p" ] && r ALREADY_EXISTS`,
			`if e=$(mkdir -- "$p" 2>&1); then r OK; fi`,
			`[ -e "$p" ] && r ALREADY_EXISTS`,
			`[ -e "$q" ] || r NOT_FOUND`,
			`[ -d "$q" ] || r NOT_A_DIRECTORY`,
			`[ -w "$q" ] && [ -x "$q" ] || r PERMISSION_DENIED`,
			`printf '%s\\n' "$e" >&2`,
			"r FAILED",
		].join("\n"),
	);
}

/** The script that prints the account's home folder as Base64. */
export function posixHomeScript(): string {
	return posixScript(
		[
			`[ -n "\${HOME:-}" ] || r NOT_FOUND`,
			`printf '%s\\nOK\\n' "$M"`,
			`printf '%s' "$HOME" | base64 | tr -d '\\n'`,
			"echo",
		].join("\n"),
	);
}

/** A name a POSIX shell holds a variable under: the only ones read from its environment. */
export function isPosixVariableName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/**
 * The script that prints the variables `names` (each a POSIX name: see
 * `isPosixVariableName`): per variable set, its index in `names` and Base64
 * of `S` and its value, an empty value included; nothing for one unset.
 *
 * Every value is taken before the prelude sets the script's own `M`, each
 * into a variable of its own, so that a variable the folder names is never
 * one the script itself set. Names are written into the script, which only a
 * name of letters, digits and `_` can be.
 */
export function posixEnvScript(names: readonly string[]): string {
	const taken = names.map((name, i) => `__lasterm_env_${i}=\${${name}+S\${${name}}}`);
	const printed = names.map(
		(_, i) =>
			`[ -z "$__lasterm_env_${i}" ] || { printf '${i} '; printf '%s' "$__lasterm_env_${i}" | base64 | tr -d '\\n'; echo; }`,
	);
	return `{\n${taken.join("\n")}\n${POSIX_PRELUDE}printf '%s\\nOK\\n' "$M"\n${printed.join("\n")}\n} </dev/null\n`;
}

/**
 * The variables a script printed as `<index> <Base64 of S and the value>`
 * lines, keyed by the name at that index of `names`.
 */
export function parseEnvLines(
	names: readonly string[],
	lines: readonly string[],
): Map<string, string> {
	const found = new Map<string, string>();
	for (const line of lines) {
		const match = /^(\d+) ([A-Za-z0-9+/=]+)$/.exec(line.trim());
		if (!match) continue;
		const name = names[Number(match[1])];
		const value = decodeName(decodeBase64(match[2] ?? ""));
		if (name === undefined || !value.startsWith("S")) continue;
		found.set(name, value.slice(1));
	}
	return found;
}

/** One entry of a POSIX group, before its name is known. */
interface PosixStat {
	mode: number;
	size: number;
	mtime: number;
}

/**
 * The entries of the groups `POSIX_GROUP` printed, named by `names` when given
 * (a stat names its one entry itself). An entry that could not be read is left
 * out, and its name given to `unread`.
 */
export function parsePosixGroups(
	lines: readonly string[],
	name?: string,
	unread?: (name: string) => void,
): FileEntry[] {
	const entries: FileEntry[] = [];
	let at = 0;
	const next = (): string => lines[at++] ?? "";
	while (at < lines.length) {
		const line = next();
		if (line === "") continue;
		if (line !== "S") throw new Error(`unexpected line in the listing: ${line.slice(0, 20)}`);
		const stats: (PosixStat | null)[] = [];
		for (let row = next(); row !== "N"; row = next()) {
			if (at > lines.length) throw new Error("the listing ended early");
			const match = /^([0-9a-fA-F]+) (\d+) (-?\d+)$/.exec(row);
			stats.push(
				match
					? {
							mode: Number.parseInt(match[1] ?? "", 16),
							size: Number(match[2]),
							mtime: Number(match[3]),
						}
					: null,
			);
		}
		let encoded = "";
		for (let row = next(); row !== "L"; row = next()) {
			if (at > lines.length) throw new Error("the listing ended early");
			encoded += row;
		}
		const bytes = decodeBase64(encoded);
		const names: string[] = [];
		let start = 0;
		for (let i = 0; i < bytes.length; i++) {
			if (bytes[i] !== 0x2f) continue;
			names.push(decodeName(bytes.subarray(start, i)));
			start = i + 1;
		}
		if (name === undefined && names.length !== stats.length) {
			throw new Error(`the listing named ${names.length} entries for ${stats.length}`);
		}
		const links = new Map<number, { linkKind: LinkKind; linkTarget?: string }>();
		for (let row = next(); row !== "E"; row = next()) {
			if (at > lines.length) throw new Error("the listing ended early");
			const match = /^(\d+) ([0-9a-fA-F]+|-) ?(\S*)$/.exec(row);
			if (!match) continue;
			const target = decodeName(decodeBase64(match[3] ?? "")).replace(/\n$/, "");
			links.set(Number(match[1]), {
				linkKind:
					match[2] === "-" ? "missing" : linkKindOfMode(Number.parseInt(match[2] ?? "", 16)),
				...(target !== "" ? { linkTarget: target } : {}),
			});
		}
		stats.forEach((stat, index) => {
			const named = name ?? names[index] ?? "";
			if (stat === null) {
				unread?.(named);
				return;
			}
			const entry = entryFromMode(named, stat.mode, stat.size, stat.mtime);
			const link = entry.kind === "symlink" ? links.get(index + 1) : undefined;
			entries.push(link ? { ...entry, ...link } : entry);
		});
	}
	return entries;
}

/** What `df -Pk` printed, in bytes; null when it printed no line it can be read from. */
export function parseDfOutput(
	lines: readonly string[],
): { available: number; total: number } | null {
	for (const line of [...lines].reverse()) {
		const match = /\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s/.exec(line);
		if (match) return { total: Number(match[1]) * 1024, available: Number(match[3]) * 1024 };
	}
	return null;
}

// ─── Windows ──────────────────────────────────────────────────────────────────

/**
 * What every Windows script starts with: `Ans` prints the marker and an answer
 * and exits 0, `B64` is Base64 of a text's UTF-8 bytes. Not one-letter names:
 * an alias comes before a function, and `r` is `Invoke-History`. Only .NET is
 * called, no cmdlet: under a pwsh parent, Windows PowerShell may not load its
 * own modules (#722), so `Get-ChildItem -Force` is
 * `DirectoryInfo.GetFileSystemInfos`, which lists hidden and system entries
 * alike.
 */
export function windowsScript(path: string | null, ...body: string[]): string {
	return [
		"$ErrorActionPreference='Stop'",
		...(path === null ? [] : [powerShellPathVariable(path)]),
		`function Ans($s){[Console]::Out.Write('${WINDOWS_REPLY_MARKER}'+[char]10+$s);exit 0}`,
		"function B64($s){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s))}",
		...body,
	].join(";");
}

/**
 * `Ent` prints an entry's line: `d` for a folder, `l` for a folder that is a
 * reparse point (a junction or a link to a folder), `f` otherwise; its size
 * (`-` for a folder), its mtime in seconds, and its name as Base64. A file that
 * is a reparse point stays a file: telling a link from a cloud placeholder
 * needs the reparse tag, which .NET Framework does not give.
 */
const WINDOWS_ENTRY =
	"function Ent($e){$a=[int]$e.Attributes;$d=($a -band 16) -ne 0;$k=if($d){if(($a -band 1024) -ne 0){'l'}else{'d'}}else{'f'};$s=if($d){'-'}else{$e.Length};$t=[DateTimeOffset]::new($e.LastWriteTimeUtc).ToUnixTimeSeconds();$k+' '+$s+' '+$t+' '+(B64 $e.Name)+[char]10}";

/** `$p` missing or a file is said; anything else goes on. */
const WINDOWS_FOLDER_CHECK =
	"if(-not [IO.Directory]::Exists($p)){if([IO.File]::Exists($p)){Ans 'NOT_A_DIRECTORY'};Ans 'NOT_FOUND'}";

/** An access refused is said; anything else ends the script with its error. */
function windowsDenied(statement: string): string {
	return `try{${statement}}catch{if($_.Exception.GetBaseException() -is [UnauthorizedAccessException]){Ans 'PERMISSION_DENIED'};throw}`;
}

/** The script that lists `dir`, or the drives for `/` (see `WINDOWS_ENTRY`). */
export function windowsListScript(dir: string): string {
	return windowsScript(
		dir,
		WINDOWS_ENTRY,
		"$o=[Text.StringBuilder]::new()",
		"if($p -eq '/'){foreach($v in [IO.DriveInfo]::GetDrives()){[void]$o.Append('d - - '+(B64 $v.Name.TrimEnd('\\'))+[char]10)};Ans ('OK'+[char]10+$o)}",
		WINDOWS_FOLDER_CHECK,
		windowsDenied("$i=[IO.DirectoryInfo]::new($p).GetFileSystemInfos()"),
		"foreach($e in $i){[void]$o.Append((Ent $e))}",
		"Ans ('OK'+[char]10+$o)",
	);
}

/**
 * The script that lists `dir` for a download of it (see `WINDOWS_ENTRY`). Its
 * attributes come first: they tell a folder that is gone from one that may not
 * be looked at, which `Directory.Exists` does not. An entry whose attributes
 * cannot be read is `u - - ` and its name; `LISTED` ends the answer.
 */
export function windowsTreeScript(dir: string): string {
	return windowsScript(
		dir,
		WINDOWS_ENTRY,
		"try{$a=[int][IO.File]::GetAttributes($p)}catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{Ans 'NOT_FOUND'}catch [UnauthorizedAccessException]{Ans 'PERMISSION_DENIED'}",
		"if(($a -band 16) -eq 0){Ans 'NOT_A_DIRECTORY'}",
		"if(($a -band 1024) -ne 0){Ans 'LINK_NOT_FOLLOWED'}",
		"$o=[Text.StringBuilder]::new()",
		windowsDenied(
			"try{$i=[IO.DirectoryInfo]::new($p).GetFileSystemInfos()}catch [IO.DirectoryNotFoundException]{Ans 'NOT_FOUND'}",
		),
		"foreach($e in $i){try{$l=Ent $e}catch{$l='u - - '+(B64 $e.Name)+[char]10};[void]$o.Append($l)}",
		`Ans ('OK'+[char]10+$o+'${LISTED}')`,
	);
}

/** The script that says what `path` is, as one line of `WINDOWS_ENTRY`. */
export function windowsStatScript(path: string): string {
	return windowsScript(
		path,
		WINDOWS_ENTRY,
		windowsDenied(
			"if([IO.Directory]::Exists($p)){$e=[IO.DirectoryInfo]::new($p)}elseif([IO.File]::Exists($p)){$e=[IO.FileInfo]::new($p)}else{Ans 'NOT_FOUND'};$l=Ent $e",
		),
		"Ans ('OK'+[char]10+$l)",
	);
}

/** The script that prints the free and total bytes of `dir`'s drive; `- -` on a share. */
export function windowsFreeSpaceScript(dir: string): string {
	return windowsScript(
		dir,
		WINDOWS_FOLDER_CHECK,
		"$r=[IO.Path]::GetPathRoot($p)",
		"if($r.StartsWith('\\\\')){Ans ('OK'+[char]10+'- -')}",
		"$v=[IO.DriveInfo]::new($r)",
		"Ans ('OK'+[char]10+$v.AvailableFreeSpace+' '+$v.TotalSize)",
	);
}

/** The script that creates the folder `path`, and only that one: its parent must exist. */
export function windowsMkdirScript(path: string): string {
	return windowsScript(
		path,
		"if([IO.Directory]::Exists($p) -or [IO.File]::Exists($p)){Ans 'ALREADY_EXISTS'}",
		"$d=[IO.Path]::GetDirectoryName($p)",
		"if($d -and -not [IO.Directory]::Exists($d)){if([IO.File]::Exists($d)){Ans 'NOT_A_DIRECTORY'};Ans 'NOT_FOUND'}",
		windowsDenied("[void][IO.Directory]::CreateDirectory($p)"),
		"Ans 'OK'",
	);
}

/** The script that prints the account's profile folder as Base64. */
export function windowsHomeScript(): string {
	return windowsScript(
		null,
		"Ans ('OK'+[char]10+(B64 ([Environment]::GetFolderPath('UserProfile'))))",
	);
}

/** A name Windows can hold a variable under: not empty, and without `=` or NUL. */
export function isWindowsVariableName(name: string): boolean {
	return name !== "" && !/[=\0]/.test(name);
}

/**
 * The script that prints the variables `names` of the process, as
 * `posixEnvScript` does: per variable set, its index and Base64 of `S` and its
 * value. Each name travels as Base64 data, so nothing in it is read as code;
 * Windows compares names without regard to case.
 */
export function windowsEnvScript(names: readonly string[]): string {
	const list = names
		.map((name) => {
			const encoded = Buffer.from(name, "utf8").toString("base64");
			return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`;
		})
		.join(",");
	return windowsScript(
		null,
		`$n=@(${list})`,
		"$o=[Text.StringBuilder]::new()",
		"for($i=0;$i -lt $n.Count;$i++){$v=[Environment]::GetEnvironmentVariable($n[$i]);if($null -ne $v){[void]$o.Append([string]$i+' '+(B64 ('S'+$v))+[char]10)}}",
		"Ans ('OK'+[char]10+$o)",
	);
}

/**
 * The entries of `WINDOWS_ENTRY` lines, named by `name` when given. The name of
 * one `windowsTreeScript` could not read is given to `unread`.
 */
export function parseWindowsEntries(
	lines: readonly string[],
	name?: string,
	unread?: (name: string) => void,
): FileEntry[] {
	const entries: FileEntry[] = [];
	for (const line of lines) {
		const match = /^([dflu]) (\d+|-) (-?\d+|-) (\S*)$/.exec(line.trim());
		if (!match) continue;
		const [, kind, size, mtime, encoded = ""] = match;
		const entryName = name ?? decodeName(decodeBase64(encoded));
		if (kind === "u") {
			unread?.(entryName);
			continue;
		}
		const time = mtime === "-" ? null : isoFromSeconds(Number(mtime));
		if (kind === "l") {
			entries.push({
				name: entryName,
				kind: "symlink",
				size: null,
				mtime: time,
				mode: null,
				attributes: null,
				owner: null,
				group: null,
				linkKind: "directory",
			});
		} else {
			entries.push({
				name: entryName,
				kind: kind === "d" ? "directory" : "file",
				size: kind === "d" || size === "-" ? null : Number(size),
				mtime: time,
				mode: null,
				attributes: null,
				owner: null,
				group: null,
			});
		}
	}
	return entries;
}

/** Whether a command failed on the server's own refusal: of a channel, or to run it on one. */
function isRefusal(error: unknown): boolean {
	const { reason, message } = (error ?? {}) as { reason?: unknown; message?: unknown };
	return typeof reason === "number" || message === "Unable to exec";
}

// ─── The backend ──────────────────────────────────────────────────────────────

/** What runs a Windows script in place of an SSH command of its own: a `PowerShellLoop`. */
export type WindowsRunner = (
	script: string,
	timeoutMs: number,
) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;

/**
 * A host's files over SSH commands, on the hub's own connection: POSIX or
 * Windows, as the host's style says.
 */
export class ExecFileBackend implements FileBackend, TreeBackend {
	constructor(
		private readonly client: SshClient,
		private readonly style: PathStyle,
		/** Whether the connection is gone, so that a failure is said as `HOST_NOT_CONNECTED`. */
		private readonly lost: () => boolean,
		private readonly runWindows: WindowsRunner | null = null,
	) {}

	/** The same files, with each Windows script run by `run` (#865). */
	through(run: WindowsRunner): ExecFileBackend {
		return new ExecFileBackend(this.client, this.style, this.lost, run);
	}

	async home(): Promise<string> {
		const what = "The home folder could not be found";
		const [line = ""] =
			this.style === "windows"
				? await this.windows(windowsHomeScript(), what)
				: await this.posix(posixHomeScript(), what);
		const home = normaliseHostPath(decodeName(decodeBase64(line)), this.style);
		if (!home.ok) {
			throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: ${home.reason}`);
		}
		return home.path;
	}

	async list(dir: string, hidden: boolean): Promise<FileEntry[]> {
		const what = "The folder could not be listed";
		if (this.style === "windows") {
			return parseWindowsEntries(await this.windows(windowsListScript(dir), what));
		}
		return this.parsed(what, await this.posix(posixListScript(dir, hidden), what));
	}

	/**
	 * What a folder holds, for a download of it (#840). A POSIX shell cannot tell
	 * an entry that went from one it may not look at: neither is said to be gone.
	 */
	async treeFolder(dir: string): Promise<readonly TreeItem[] | "gone"> {
		const what = "The folder could not be listed";
		const unread: TreeItem[] = [];
		const unreadName = (name: string): void => {
			unread.push(unreadable(name, "FILE_ACCESS_FAILED"));
		};
		if (this.style === "windows") {
			try {
				const lines = this.whole(await this.windows(windowsTreeScript(dir), what), what);
				return [...parseWindowsEntries(lines, undefined, unreadName).map(treeItemOf), ...unread];
			} catch (error) {
				if (error instanceof FileAccessError && error.code === "NOT_FOUND") return "gone";
				throw error;
			}
		}
		const lines = this.whole(await this.posix(posixListScript(dir, true, true), what), what);
		const read = this.parsed(what, lines, undefined, unreadName);
		return [...read.map(treeItemOf), ...unread];
	}

	/** The lines before `LISTED`; an answer that does not end with it was cut short. */
	private whole(lines: readonly string[], what: string): readonly string[] {
		if (lines.at(-1) === LISTED) return lines.slice(0, -1);
		if (this.lost()) throw this.gone();
		throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: the host's answer was cut short`);
	}

	/** Whether the host still answers: a command it runs, or refuses to run. */
	async answers(): Promise<boolean> {
		const what = "The host did not answer";
		try {
			if (this.style === "windows") await this.windows(windowsScript(null, "Ans 'OK'"), what);
			else await this.posix(posixScript("r OK"), what);
			return true;
		} catch (error) {
			return !this.lost() && isRefusal((error as Error).cause);
		}
	}

	async stat(path: string): Promise<FileEntry> {
		const what = "The path could not be read";
		const name = baseNameOf(path, this.style);
		if (this.style === "windows") {
			if (path === "/") return { name, ...rootEntry() };
			const [entry] = parseWindowsEntries(await this.windows(windowsStatScript(path), what), name);
			if (entry) return entry;
		} else {
			const [entry] = this.parsed(what, await this.posix(posixStatScript(path), what), name);
			if (entry) return entry;
		}
		throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: the host gave no answer`);
	}

	async freeSpace(dir: string): Promise<{ available: number | null; total: number | null }> {
		const what = "The free space could not be read";
		if (this.style === "windows") {
			const [line = ""] = await this.windows(windowsFreeSpaceScript(dir), what);
			const match = /^(\d+|-) (\d+|-)$/.exec(line.trim());
			if (!match)
				throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: the host gave no answer`);
			const [, available, total] = match;
			return {
				available: available === "-" ? null : Number(available),
				total: total === "-" ? null : Number(total),
			};
		}
		const space = parseDfOutput(await this.posix(posixFreeSpaceScript(dir), what));
		if (space === null) {
			throw new FileAccessError(
				"FILE_ACCESS_FAILED",
				`${what}: df printed nothing it can be read from`,
			);
		}
		return space;
	}

	async mkdir(path: string): Promise<void> {
		const what = "The folder could not be created";
		if (this.style === "windows") {
			await this.windows(windowsMkdirScript(path), what, true);
			return;
		}
		await this.posix(posixMkdirScript(path, parentOf(path, "posix") ?? "/"), what, true);
	}

	/**
	 * The variables `names` of the environment an SSH command gets: the one a
	 * remote agent started over SSH gets too. A name the host's shell cannot
	 * hold is not asked, and reads as unset.
	 */
	async env(names: readonly string[]): Promise<ReadonlyMap<string, string>> {
		const what = "The environment could not be read";
		const asked = names.filter(
			this.style === "windows" ? isWindowsVariableName : isPosixVariableName,
		);
		if (asked.length === 0) return new Map();
		const lines =
			this.style === "windows"
				? await this.windows(windowsEnvScript(asked), what)
				: await this.posix(posixEnvScript(asked), what);
		return parseEnvLines(asked, lines);
	}

	private parsed(
		what: string,
		lines: readonly string[],
		name?: string,
		unread?: (name: string) => void,
	): FileEntry[] {
		try {
			return parsePosixGroups(lines, name, unread);
		} catch (error) {
			throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: ${describeError(error)}`, {
				cause: error,
			});
		}
	}

	private gone(error?: unknown): FileAccessError {
		return new FileAccessError("HOST_NOT_CONNECTED", "The connection to the host was lost", {
			cause: error,
		});
	}

	/**
	 * Run a `sh` script fed on its stdin, and answer the lines after its `OK`.
	 * `parent`: a missing folder, or one that is not, is the new path's parent.
	 */
	private async posix(script: string, what: string, parent = false): Promise<string[]> {
		let result: Awaited<ReturnType<typeof execWithStdin>>;
		try {
			result = await execWithStdin(
				this.client,
				"sh -s",
				() => Readable.from(Buffer.from(script, "utf8")),
				POSIX_STALL_MS,
				"the request",
			);
		} catch (error) {
			if (this.lost()) throw this.gone(error);
			throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: ${describeError(error)}`, {
				cause: error,
			});
		}
		if (result.exitCode === null && this.lost()) throw this.gone();
		return this.answer(
			result.stdout.toString("utf8"),
			result.exitCode,
			result.stderr,
			what,
			parent,
		);
	}

	/** Run an encoded PowerShell, or the script through `runWindows`, and answer the lines after its `OK` (see `posix`). */
	private async windows(script: string, what: string, parent = false): Promise<string[]> {
		let result: { stdout: string; stderr: string; exitCode: number | null };
		try {
			result =
				this.runWindows !== null
					? await this.runWindows(script, WINDOWS_TIMEOUT_MS)
					: await sshExec(this.client, encodedPowerShell(script), WINDOWS_TIMEOUT_MS);
		} catch (error) {
			if (this.lost()) throw this.gone(error);
			throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: ${describeError(error)}`, {
				cause: error,
			});
		}
		return this.answer(result.stdout, result.exitCode, result.stderr, what, parent);
	}

	private answer(
		stdout: string,
		exitCode: number | null,
		stderr: string,
		what: string,
		parent: boolean,
	): string[] {
		const reply = windowsReply(stdout);
		const [status = "", ...lines] = reply === null ? [] : reply.split(/\r?\n/);
		if (status === "OK") return lines;
		if (SCRIPT_CODES.has(status)) {
			const code = status as keyof typeof REASONS & FileErrorCode;
			const reason =
				parent && code === "NOT_FOUND"
					? REASONS.PARENT_NOT_FOUND
					: parent && code === "NOT_A_DIRECTORY"
						? REASONS.PARENT_NOT_A_DIRECTORY
						: REASONS[code];
			throw new FileAccessError(code, `${what}: ${reason}`);
		}
		if (this.lost()) throw this.gone();
		// FAILED: the script ran, and the command it ran said why on stderr.
		const said =
			status === "FAILED"
				? readableStderr(stderr) || "the host gave no reason"
				: exitFailure(exitCode, stderr).message;
		throw new FileAccessError("FILE_ACCESS_FAILED", `${what}: ${said}`);
	}
}
