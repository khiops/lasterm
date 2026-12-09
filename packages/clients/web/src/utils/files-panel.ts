/**
 * The files panel beside the panes (#836, part of #721): what it decides without a page. Where
 * it shows (docked, floating, a sheet), which terminal it is attached to, a host's paths as its
 * path bar reads them, a listing's rows, the settings in its Options section and where each
 * comes from. The panel (components/files/) and App.vue read them here; each is tested beside
 * this file.
 */
import {
	type CwdSource,
	type DroppedOverride,
	type FilesColumn,
	type HostOs,
	type LiveCwd,
	type ProfileWriteLayers,
	type ProfileWriteScope,
	planProfileWrite,
	type TerminalProfile,
	TRANSFER_PANEL_WIDTH_CEILING,
	TRANSFER_PANEL_WIDTH_MIN,
	type TransferOnConflict,
} from "@lasterm/shared";
import { filesMetadataMessages } from "../i18n/files-metadata-messages.js";
import {
	filesOptionsMessages,
	transferConflictLabels,
	transferConflictSummaries,
} from "../i18n/files-options-messages.js";
import { message } from "../i18n/messages.js";

/** The panel's element id, which each pane's folder button controls (`aria-controls`). */
export const FILES_PANEL_ID = "files-panel";

// ─── Where the panel shows ───────────────────────────────────────────────────

/**
 * Docked beside the panes, which it narrows; floating over the right of the pane area, below the
 * pane header, taking no room and resizing nothing; or a sheet over the whole terminal area.
 */
export type FilesPanelForm = "docked" | "overlay" | "sheet";

/** Below this window width the panel is a sheet over the terminal area. */
export const SHEET_BELOW_WINDOW_WIDTH = 560;

/** The share of the area the panes and the panel share that the panel can take (#1208). */
export const FILES_PANEL_MAX_SHARE = 0.5;

/**
 * The widest the panel can be in an area of that width: half of it, never under the narrowest
 * panel. Unmeasured (0), the ceiling a saved width can have, so that a saved width is not cut
 * before the area is known.
 */
export function filesPanelMaxWidth(areaWidth: number): number {
	if (areaWidth <= 0) return TRANSFER_PANEL_WIDTH_CEILING;
	return Math.min(
		TRANSFER_PANEL_WIDTH_CEILING,
		Math.max(TRANSFER_PANEL_WIDTH_MIN, Math.floor(areaWidth * FILES_PANEL_MAX_SHARE)),
	);
}

/** Docked only while the panes keep at least this much room beside it. */
export const DOCKED_PANES_MIN_WIDTH = 480;

export interface PanelFormFacts {
	/** The window's width. */
	readonly windowWidth: number;
	/** The width the panes and a docked panel share: the terminal area below the tab bar. */
	readonly areaWidth: number;
	/** The panel's own width. */
	readonly panelWidth: number;
	/**
	 * The panel shows only because it follows the writer's (#838): a reader's window, whose user
	 * made no choice of its own on that terminal.
	 */
	readonly follows: boolean;
}

/**
 * How the panel shows. A sheet below 560 px of window. A panel that only follows the writer's
 * floats over that terminal's pane, so that it resizes nothing (#838): docked, it would narrow
 * every pane of the reader's tab, and the reader's window would resize the terminals it writes
 * there for everyone, by a gesture of someone who does not touch them. Otherwise the window's own
 * panel, the writer's or one its reader opened, docks while the panes keep 480 px, and floats over
 * the right of the pane area when they would not.
 */
export function filesPanelForm(facts: PanelFormFacts): FilesPanelForm {
	if (facts.windowWidth < SHEET_BELOW_WINDOW_WIDTH) return "sheet";
	if (facts.follows) return "overlay";
	return facts.areaWidth - facts.panelWidth < DOCKED_PANES_MIN_WIDTH ? "overlay" : "docked";
}

// ─── Whose panel it is: the writer's, shared; a reader's, its own (#838) ─────

/**
 * What a reader chose for its panel on one terminal, kept in its browser and told to nobody:
 * `none`, it follows the writer's, floating; `closed`, it stays closed whatever the writer does;
 * `open`, it stays open and docked whatever the writer does.
 */
export type ReaderChoice = "none" | "closed" | "open";

/** A reader's gesture on its panel: opening it, closing it, or "Dock here". */
export type ReaderGesture = "open" | "close" | "dock";

/**
 * A reader's choice after its gesture. Opening follows the writer's panel when that one is open,
 * and is the reader's own otherwise; closing keeps it closed; "Dock here" makes it its own. The
 * writer's gestures change no reader's choice.
 */
export function readerChoiceAfter(gesture: ReaderGesture, writerOpen: boolean): ReaderChoice {
	if (gesture === "close") return "closed";
	if (gesture === "dock") return "open";
	return writerOpen ? "none" : "open";
}

export interface PanelShowFacts {
	/** Whether this window writes the terminal the panel is attached to; null with none. */
	readonly writes: boolean | null;
	/** This window's own panel, open or closed as its user left it. */
	readonly ownOpen: boolean;
	/** On a terminal this window reads: its user's choice there. */
	readonly choice: ReaderChoice;
	/** Whether the writer's panel is open on that terminal, as the hub says. */
	readonly writerOpen: boolean;
}

/** Whether the panel shows, and whose it is. */
export type PanelShowing = "own" | "follows" | "hidden";

/**
 * Whether the panel shows, and whose: `own`, the window's, docked like any panel its user opens;
 * `follows`, the writer's, shown by a reader that chose nothing there, floating; or `hidden`. A
 * window that writes the terminal, or has none attached, shows its own panel as its user left
 * it; a reader, as its choice on that terminal says.
 */
export function panelShowing(facts: PanelShowFacts): PanelShowing {
	if (facts.writes !== false) return facts.ownOpen ? "own" : "hidden";
	if (facts.choice === "open") return "own";
	if (facts.choice === "closed") return "hidden";
	return facts.writerOpen ? "follows" : "hidden";
}

/** One terminal's writer panel, as a writer's window says it to the hub (FILES_PANEL). */
export interface PanelStatement {
	readonly channelId: string;
	readonly open: boolean;
}

/**
 * What a window tells the hub of its panel (#838): for each terminal it writes, whether its own
 * panel is open and attached there, only where that is not what the hub has. A panel that moves
 * from A to B says A closed and B open. A reader says nothing: its choice stays in its browser.
 */
export function writerStatements(facts: {
	/** The terminals whose write lock this window holds. */
	readonly written: Iterable<string>;
	/** The terminal the panel is attached to, focused or pinned. */
	readonly attached: string | null;
	/** Whether the window's own panel is open. */
	readonly ownOpen: boolean;
	/** Whether the hub has the writer's panel open on a terminal. */
	readonly hubOpen: (channelId: string) => boolean;
}): PanelStatement[] {
	const statements: PanelStatement[] = [];
	for (const channelId of facts.written) {
		const open = facts.ownOpen && facts.attached === channelId;
		if (open !== facts.hubOpen(channelId)) statements.push({ channelId, open });
	}
	return statements;
}

// ─── Which terminal it shows ─────────────────────────────────────────────────

/**
 * The terminal the panel is attached to: the pinned one while some tab of the window still shows
 * it, else the one whose pane has the focus, or none (an empty pane, no tab).
 */
export function attachedChannel(
	pinned: string | null,
	focused: string | null,
	isInSomeTab: (channelId: string) => boolean,
): string | null {
	return pinned !== null && isInSomeTab(pinned) ? pinned : focused;
}

// ─── A host's paths, as the hub spells them (PROTOCOL.md, Host Files) ────────

/** POSIX (`/home/pi`) or Windows (`C:\Users\pi`, `\\server\share`, `/` the drives). */
export type PathStyle = "posix" | "windows";

/** The style of a host's paths: its OS when known, else what a path it gave looks like. */
export function pathStyleOf(os: HostOs | null | undefined, path: string | null): PathStyle {
	if (os === "windows") return "windows";
	if (os === "linux" || os === "darwin") return "posix";
	return path !== null && (/^[A-Za-z]:\\/.test(path) || path.startsWith("\\\\"))
		? "windows"
		: "posix";
}

/** One folder of the path bar: what it shows, and the path it opens. */
export interface Crumb {
	readonly label: string;
	readonly path: string;
}

/** The root of a Windows host, which lists its drives. */
const WINDOWS_ROOT = "/";

/**
 * The path bar's folders, from the root to `path`. On a Windows host the root `/` lists the
 * drives, a share starts at `\\server\share`, and a drive at `C:\`.
 */
export function breadcrumbOf(path: string, style: PathStyle): Crumb[] {
	if (style === "posix") {
		const crumbs: Crumb[] = [{ label: "/", path: "/" }];
		let at = "";
		for (const part of path.split("/").filter((p) => p !== "")) {
			at = `${at}/${part}`;
			crumbs.push({ label: part, path: at });
		}
		return crumbs;
	}
	const crumbs: Crumb[] = [{ label: "Drives", path: WINDOWS_ROOT }];
	if (path === WINDOWS_ROOT) return crumbs;
	if (path.startsWith("\\\\")) {
		const [server = "", share = "", ...rest] = path.slice(2).split("\\");
		let at = `\\\\${server}\\${share}`;
		crumbs.push({ label: at, path: at });
		for (const part of rest.filter((p) => p !== "")) {
			at = `${at}\\${part}`;
			crumbs.push({ label: part, path: at });
		}
		return crumbs;
	}
	const [drive = "", ...rest] = path.split("\\");
	let at = `${drive}\\`;
	crumbs.push({ label: drive, path: at });
	for (const part of rest.filter((p) => p !== "")) {
		at = at.endsWith("\\") ? `${at}${part}` : `${at}\\${part}`;
		crumbs.push({ label: part, path: at });
	}
	return crumbs;
}

/** The folder `path` is in, or null at the top: `/`, or a Windows share. */
export function parentPath(path: string, style: PathStyle): string | null {
	const crumbs = breadcrumbOf(path, style);
	if (crumbs.length < 2) return null;
	// A share has no folder above it that a request can list.
	if (style === "windows" && crumbs.length === 2 && path.startsWith("\\\\")) return null;
	return crumbs[crumbs.length - 2]?.path ?? null;
}

/** `name` in the folder `dir`, as the host spells it. */
export function joinPath(dir: string, name: string, style: PathStyle): string {
	if (style === "posix") return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
	if (dir === WINDOWS_ROOT) return /^[A-Za-z]:$/.test(name) ? `${name}\\` : `/${name}`;
	return dir.endsWith("\\") ? `${dir}${name}` : `${dir}\\${name}`;
}

// ─── A listing's rows ────────────────────────────────────────────────────────

/** An entry of a listing, as the hub answers it (`GET /api/channels/:id/files`). */
export interface FileEntryView {
	readonly name: string;
	readonly kind: "file" | "directory" | "symlink" | "other";
	readonly size: number | null;
	readonly mtime: string | null;
	/** The POSIX `st_mode`, type and permission bits; null when the host gives none. */
	readonly mode: number | null;
	/** A Windows entry's attributes (`dwFileAttributes`); null when the host gives none (#1201). */
	readonly attributes: number | null;
	/** Who owns it, by name (or by id when the host has no name for it); null when unknown. */
	readonly owner: string | null;
	/** Its group, as `owner`. */
	readonly group: string | null;
	readonly linkTarget?: string;
	readonly linkKind?: "file" | "directory" | "other" | "missing";
}

// ─── The columns: their order, what the width shows, and the sort ────────────

/** What the listing sorts by: Name, or one of the columns after it. */
export type SortKey = "name" | FilesColumn;

export interface FilesSort {
	readonly key: SortKey;
	readonly descending: boolean;
}

export const DEFAULT_FILES_SORT: FilesSort = { key: "name", descending: false };

/** What a click on a column's header does: sort by it, ascending; again, descending; again, ascending. */
export function sortAfterClick(current: FilesSort, key: SortKey): FilesSort {
	if (current.key !== key) return { key, descending: false };
	return { key, descending: !current.descending };
}

const NAMES = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Nulls last, whichever way the column runs: -1, 0 or 1 for `a` before `b`, or undefined when both have a value. */
function missing(a: unknown, b: unknown): number | undefined {
	if (a === null && b === null) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	return undefined;
}

function byName(a: FileEntryView, b: FileEntryView): number {
	return NAMES.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** The value a column sorts on; null where the host gave none. */
function sortValue(entry: FileEntryView, key: Exclude<SortKey, "name">): number | string | null {
	if (key === "size") return entry.size;
	if (key === "modified") {
		const at = entry.mtime === null ? Number.NaN : Date.parse(entry.mtime);
		return Number.isNaN(at) ? null : at;
	}
	if (key === "mode") {
		const text = formatPermissions(entry);
		return text === "" ? null : text;
	}
	return entry.owner;
}

/**
 * The entries in the order the list shows them: folders before files, in either direction, each
 * group by the column, a tie by name. A folder has no size, so by Size the folders keep to name
 * order; an entry the host gave no value for goes last, the direction notwithstanding.
 */
export function sortEntries(entries: readonly FileEntryView[], sort: FilesSort): FileEntryView[] {
	const sign = sort.descending ? -1 : 1;
	return [...entries].sort((a, b) => {
		const folders = Number(isFolderEntry(b)) - Number(isFolderEntry(a));
		if (folders !== 0) return folders;
		if (sort.key === "name") return sign * byName(a, b);
		if (sort.key === "size" && isFolderEntry(a)) return byName(a, b);
		const left = sortValue(a, sort.key);
		const right = sortValue(b, sort.key);
		const absent = missing(left, right);
		if (absent !== undefined) return absent !== 0 ? absent : byName(a, b);
		if (left === right) return byName(a, b);
		const order =
			typeof left === "number" && typeof right === "number"
				? left - right
				: NAMES.compare(String(left), String(right));
		return order !== 0 ? sign * order : byName(a, b);
	});
}

/** The narrowest list, in pixels, that shows each column; below, a tooltip says what it held. */
export const COLUMN_MIN_LIST_WIDTH: Readonly<Record<FilesColumn, number>> = {
	size: 200,
	modified: 260,
	mode: 400,
	owner: 480,
};

/** What a row spends besides its columns: its padding, the icon, and a gap between cells. */
export const ROW_PADDING = 10;
export const ROW_ICON = 14;
export const ROW_GAP = 8;
/** The Name column gets this much when the list allows it: the columns that would take it go instead. */
export const NAME_MIN_WIDTH = 96;

/**
 * The widest `column` can be at this list width: the room that leaves Name `NAME_MIN_WIDTH`
 * beside the other columns shown, so that dragging it never drops it. Never under the least width
 * a column has; the most, when the list is not measured.
 */
export function columnRoom(
	listWidth: number | null,
	othersShown: readonly number[],
	least: number,
	most: number,
): number {
	if (listWidth === null) return most;
	const taken = othersShown.reduce((sum, width) => sum + width + ROW_GAP, 0);
	const room = listWidth - 2 * ROW_PADDING - ROW_ICON - ROW_GAP - NAME_MIN_WIDTH - taken - ROW_GAP;
	return Math.min(most, Math.max(least, room));
}

/**
 * The columns the list shows: those chosen, minus those its width drops, the owner first, then
 * Mode, Modified and Size, and minus any more that would leave Name under `NAME_MIN_WIDTH` at the
 * widths they have. Before the list is measured, the chosen Size and Modified show and the others
 * do not.
 */
export function shownColumns(
	chosen: readonly FilesColumn[],
	widths: Readonly<Record<FilesColumn, number>>,
	listWidth: number | null,
): FilesColumn[] {
	if (listWidth === null) return chosen.filter((c) => c === "size" || c === "modified");
	const shown = chosen.filter((column) => listWidth >= COLUMN_MIN_LIST_WIDTH[column]);
	const nameWidth = (): number =>
		listWidth -
		2 * ROW_PADDING -
		ROW_ICON -
		ROW_GAP -
		shown.reduce((sum, column) => sum + widths[column] + ROW_GAP, 0);
	while (shown.length > 0 && nameWidth() < NAME_MIN_WIDTH) shown.pop();
	return shown;
}

/** The Windows attributes PowerShell's `Mode` spells, in its order: `darhsl`. */
const ATTRIBUTE_LETTERS: readonly (readonly [number, string])[] = [
	[0x10, "d"],
	[0x20, "a"],
	[0x1, "r"],
	[0x2, "h"],
	[0x4, "s"],
	[0x400, "l"],
];

/**
 * Windows attributes as Windows PowerShell's `Mode` spells them, six letters: "d-----", "-a----",
 * "-ar---", "d----l"; "" when the host gave none. Other attributes are not spelled.
 */
export function formatAttributes(attributes: number | null): string {
	if (attributes === null) return "";
	return ATTRIBUTE_LETTERS.map(([bit, letter]) => ((attributes & bit) !== 0 ? letter : "-")).join(
		"",
	);
}

/** What the Mode column shows: the POSIX mode, else the Windows attributes, else "". */
export function formatPermissions(entry: FileEntryView): string {
	if (entry.mode !== null) return formatMode(entry.mode);
	return formatAttributes(entry.attributes);
}

/** The letter `ls -l` gives each file type, by the type bits of a mode. */
const TYPE_LETTERS: ReadonlyMap<number, string> = new Map([
	[0o040000, "d"],
	[0o120000, "l"],
	[0o100000, "-"],
	[0o020000, "c"],
	[0o060000, "b"],
	[0o010000, "p"],
	[0o140000, "s"],
]);

/** One `rwx` triple; `special` replaces its `x` with `on` (`s`, `t`), or its capital without `x`. */
function triple(mode: number, shift: number, special: boolean, on: string): string {
	const bits = (mode >> shift) & 0o7;
	const x = (bits & 0o1) !== 0;
	const last = special ? (x ? on : on.toUpperCase()) : x ? "x" : "-";
	return `${bits & 0o4 ? "r" : "-"}${bits & 0o2 ? "w" : "-"}${last}`;
}

/**
 * A mode as `ls -l` spells its first ten characters: "drwxr-xr-x", "-rwsr-xr-x", "drwxrwxrwt";
 * "" when the host gave none. A type `ls` has no letter for here is `?`.
 */
export function formatMode(mode: number | null): string {
	if (mode === null) return "";
	const type = TYPE_LETTERS.get(mode & 0o170000) ?? "?";
	return (
		type +
		triple(mode, 6, (mode & 0o4000) !== 0, "s") +
		triple(mode, 3, (mode & 0o2000) !== 0, "s") +
		triple(mode, 0, (mode & 0o1000) !== 0, "t")
	);
}

/** Whether a row opens as a folder: a folder, or a link to one. */
export function isFolderEntry(entry: FileEntryView): boolean {
	return entry.kind === "directory" || (entry.kind === "symlink" && entry.linkKind === "directory");
}

const sizeFormatters = new Map<string, Intl.NumberFormat>();

/** A size as the list shows it: "812 B", "4 KB", "2.1 MB"; "" when the host did not say. */
export function formatSize(bytes: number | null, formatLocale = "en-US"): string {
	if (bytes === null) return "";
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	let formatter = sizeFormatters.get(formatLocale);
	if (!formatter) {
		formatter = new Intl.NumberFormat(formatLocale, { maximumFractionDigits: 1 });
		sizeFormatters.set(formatLocale, formatter);
	}
	const shown = formatter.format(value >= 10 ? Math.round(value) : value);
	return `${shown} ${units[unit]}`;
}

/** When an entry was modified, as the list shows it: the time today, else the day, with the year when not this one. */
export function formatModified(iso: string | null, now: Date, formatLocale?: string): string {
	if (iso === null) return "";
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	if (at.toDateString() === now.toDateString()) {
		return at.toLocaleTimeString(formatLocale, { hour: "2-digit", minute: "2-digit" });
	}
	return at.toLocaleDateString(formatLocale, {
		month: "short",
		day: "numeric",
		...(at.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
	});
}

/**
 * What a screen reader says of a row: "folder src", "file notes.md, 4 KB, modified Oct 30,
 * permissions -rw-r--r--".
 */
export function entryLabel(
	entry: FileEntryView,
	now: Date,
	display?: { locale: string; formatLocale: string },
): string {
	const locale = display?.locale ?? "en-US";
	const what = isFolderEntry(entry)
		? "folder"
		: entry.kind === "symlink"
			? "link"
			: entry.kind === "file"
				? "file"
				: "item";
	const size = isFolderEntry(entry) ? "" : formatSize(entry.size, display?.formatLocale);
	const modified = formatModified(entry.mtime, now, display?.formatLocale);
	const mode = formatMode(entry.mode);
	const attributes = formatAttributes(entry.attributes);
	return [
		message(locale, filesMetadataMessages[what], { name: entry.name }),
		...(size !== "" ? [size] : []),
		...(modified !== ""
			? [message(locale, filesMetadataMessages.modified, { value: modified })]
			: []),
		...(mode !== ""
			? [message(locale, filesMetadataMessages.permissions, { value: mode })]
			: attributes !== ""
				? [message(locale, filesMetadataMessages.attributes, { value: attributes })]
				: []),
		...(entry.owner !== null
			? [message(locale, filesMetadataMessages.owner, { value: entry.owner })]
			: []),
		...(entry.group !== null
			? [message(locale, filesMetadataMessages.group, { value: entry.group })]
			: []),
	].join(", ");
}

/**
 * Type-ahead: the first row after `from`, wrapping, whose name starts with `typed`, without regard
 * to case; the row itself only when no other matches. Null when none does.
 */
export function typeAheadIndex(
	names: readonly string[],
	from: number,
	typed: string,
): number | null {
	if (typed === "" || names.length === 0) return null;
	const wanted = typed.toLowerCase();
	// Typing the same letter again moves on; a longer prefix may stay on the row.
	const start = typed.length > 1 ? from : from + 1;
	for (let i = 0; i < names.length; i++) {
		const index = (((start + i) % names.length) + names.length) % names.length;
		if (names[index]?.toLowerCase().startsWith(wanted)) return index;
	}
	return null;
}

// ─── The status line ─────────────────────────────────────────────────────────

/** A terminal's working directory as it is now, as the hub last relayed it (#834). */
export type { CwdSource, LiveCwd };

/** Web-only live state: a resync may carry the local directory a remote session left behind. */
export interface PanelLiveCwd extends LiveCwd {
	readonly remote?: { readonly host: string };
}

/** The facts the status line is made of. */
export interface StatusFacts {
	/** The panel follows the terminal's directory. */
	readonly following: boolean;
	/** What the hub last said of it; undefined when nothing ever did. */
	readonly live: PanelLiveCwd | undefined;
	/** The folder listed now, once a listing came back. */
	readonly shown: string | null;
	/** For a listing asked without a path: which folder the hub opened at. */
	readonly start: "fallback" | "home" | undefined;
	/** Why the fallback folder was not used, as the hub said it. */
	readonly fallbackProblem: string | undefined;
	readonly hostLabel: string;
	/** The terminal's shell, or its foreground program, for what can be said of it. */
	readonly shell: string | undefined;
	/** The host's SSH server offers no SFTP: its files go over SSH commands. */
	readonly sftpUnavailable: boolean;
	/** The host's menu offers Update agent: an SSH host served by an older agent. */
	readonly agentUpdatable: boolean;
}

export interface StatusLine {
	readonly id: string;
	readonly text: string;
	/** A path the line names, shown as code; with `goThere`, the button that resumes following. */
	readonly path?: string;
	readonly goThere?: true;
	readonly tone: "info" | "warn";
}

const POWERSHELL = /(^|[\\/])(pwsh|powershell)(\.exe)?$/i;
const WSL = /(^|[\\/])wsl(\.exe)?$/i;
const CMD = /(^|[\\/])cmd(\.exe)?$/i;

/**
 * What the panel says under its path bar: where the terminal is when the panel does not show it
 * ("Terminal is in … · Go there"), why it cannot follow it and where it opened instead, a program
 * holding the terminal, a nested session on another host, and a host without SFTP.
 */
export function statusLines(facts: StatusFacts): StatusLine[] {
	const lines: StatusLine[] = [];
	const live = facts.live;
	const cwd = live?.cwd ?? null;
	if (live?.otherHost !== undefined) {
		lines.push({
			id: "other-host",
			text: `This terminal shows ${live.otherHost}; these are the files of ${facts.hostLabel}`,
			tone: "warn",
		});
	} else if (cwd !== null) {
		if (live?.remote !== undefined) {
			lines.push({
				id: "remote",
				text: `The terminal was in a session on ${live.remote.host === "" ? "another host" : live.remote.host}; the files it was left in stand until it reports one of its own`,
				tone: "warn",
			});
		} else if (!facts.following || (facts.shown !== null && facts.shown !== cwd)) {
			lines.push({
				id: "elsewhere",
				text: "Terminal is in",
				path: cwd,
				goThere: true,
				tone: "info",
			});
		} else {
			lines.push({ id: "following", text: "Following the terminal", tone: "info" });
		}
		if (
			live?.atPrompt === false &&
			live.foreground !== undefined &&
			/^ssh$/i.test(live.foreground)
		) {
			lines.push({
				id: "foreground",
				text: "ssh is running in this terminal: showing the shell's directory",
				tone: "warn",
			});
		}
	} else if (facts.following) {
		if (live === undefined) {
			lines.push({
				id: "unknown",
				text: facts.agentUpdatable
					? `Update the agent on ${facts.hostLabel} (host menu › Update agent) to follow this terminal's directory`
					: "This terminal's directory is not known",
				tone: "info",
			});
		} else if (facts.shell !== undefined && POWERSHELL.test(facts.shell.trim())) {
			lines.push({
				id: "powershell",
				text: "PowerShell does not tell other programs its directory",
				tone: "info",
			});
		} else if (facts.shell !== undefined && WSL.test(facts.shell.trim())) {
			lines.push({
				id: "wsl",
				text: "WSL does not tell other programs its directory",
				tone: "info",
			});
		} else {
			lines.push({ id: "cannot", text: "Can't follow this shell's directory", tone: "info" });
		}
	}
	if (facts.start !== undefined) {
		lines.push({
			id: "start",
			text:
				facts.start === "fallback"
					? "Showing the folder set for unknown directories"
					: "Showing the home folder",
			tone: "info",
		});
	}
	if (facts.fallbackProblem !== undefined) {
		lines.push({ id: "fallback", text: facts.fallbackProblem, tone: "warn" });
	}
	if (facts.sftpUnavailable) {
		lines.push({ id: "sftp", text: "Over SSH commands: this server offers no SFTP", tone: "info" });
	}
	return lines;
}

// ─── Where Follow cannot work (#1196) ────────────────────────────────────────

/**
 * Why following cannot work for a terminal. Known before it reports anything: `agent`, an agent
 * too old to report directories; `powershell`, `wsl` and `unread`, a program whose directory the
 * agent does not read, so that it must report it itself. Known from what it reported: `nested`, a
 * session on another host, whose directories are not this host's; `remote`, a program that reads
 * no directory on its own, still where a session on another host left it.
 */
export type FollowBlock = "agent" | "powershell" | "wsl" | "unread" | "nested" | "remote";

export interface FollowFacts {
	/** What the hub last said of the terminal's directory; undefined when nothing ever did. */
	readonly live: PanelLiveCwd | undefined;
	/** The terminal's program, as its agent started it; undefined when not known. */
	readonly program: string | undefined;
	readonly hostOs: HostOs | null;
	/** The host's menu offers Update agent: an SSH host served by an older agent. */
	readonly agentUpdatable: boolean;
}

/**
 * Why Follow is disabled, or null when it works or may work soon. Only a reason that lasts
 * disables it: an older agent that never said a directory; a program the agent does not read
 * (PowerShell anywhere; on a Windows host anything but cmd, WSL first) that has reported no
 * directory yet; or a session nested on another host, for as long as the terminal reports that
 * host. A terminal that has a directory, read or reported (OSC 7, 9;9, 633, 1337), is followed; a
 * program the agent reads whose directory is null for the moment (before its first read, a
 * deleted folder, an elevated shell) never disables it. Leaving a session on another host gives
 * the host's last directory back (cmd.exe, an unread program on Windows), which a reporting
 * program overwrites with its own: Follow waits for that report where it would wait for one anyway.
 */
export function followBlock(facts: FollowFacts): FollowBlock | null {
	const live = facts.live;
	if (live?.otherHost !== undefined) return "nested";
	const program = facts.program?.trim();
	if (live !== undefined && live.cwd !== null) {
		// The directory of the other host, stood behind the terminal's own: not to follow.
		if (live.remote === undefined) return null;
	} else if (live === undefined && facts.agentUpdatable) return "agent";
	if (program === undefined || program === "") return live?.remote !== undefined ? "remote" : null;
	if (POWERSHELL.test(program)) return "powershell";
	if (WSL.test(program)) return "wsl";
	if (facts.hostOs === "windows" && !CMD.test(program)) return "unread";
	return live?.remote !== undefined ? "remote" : null;
}

/** What the disabled Follow button says: why, and what makes it work. */
export function followBlockText(block: FollowBlock, hostLabel: string): string {
	switch (block) {
		case "agent":
			return `Update the agent on ${hostLabel} (host menu › Update agent) to follow this terminal's directory`;
		case "powershell":
			return "PowerShell does not tell other programs its directory. Turn on Report its directory in this terminal's launch profile, or add report-directory.ps1 to $PROFILE, to follow it";
		case "wsl":
			return "WSL does not tell other programs its directory. Have its prompt report it as a Windows path (OSC 9;9, with wslpath -w) to follow it: see the README, Following PowerShell's directory";
		case "unread":
			return "Lasterm does not read this program's directory. Follow works once the program reports it (OSC 7 or OSC 9;9)";
		case "nested":
			return `This terminal is in a session on another host, and Lasterm follows directories on ${hostLabel} only. Follow works again when the terminal next reports a directory on its own host`;
		case "remote":
			return `This terminal was in a session on another host, and ${hostLabel} shows the directory it was left in. Follow works again when the terminal next reports a directory on its own host`;
	}
}

// ─── Options: the file transfer settings of the attached host ────────────────

/** The terminal-profile keys Options shows, each written for a host or everywhere. */
export const SCOPED_OPTION_KEYS = [
	"transferOnConflict",
	"transferConfirmDrop",
	"transferFollowCwd",
	"transferVerify",
] as const;
export type ScopedOptionKey = (typeof SCOPED_OPTION_KEYS)[number];

/** What a scoped option's value comes from, nearest first, as the cascade resolves it. */
export type OptionSource = "terminal" | "host" | "everywhere";

/** The layers of a terminal's profile, as `GET /api/config/cascade` gives them. */
export interface OptionLayers {
	readonly global?: Partial<TerminalProfile> | undefined;
	readonly host?: Partial<TerminalProfile> | undefined;
	readonly channel?: Partial<TerminalProfile> | undefined;
}

function holds(layer: Partial<TerminalProfile> | undefined, key: string): boolean {
	const value = layer?.[key];
	return value !== undefined && value !== null;
}

/** Where `key`'s value comes from for the terminal: its own profile, its host's, or everywhere. */
export function optionSource(layers: OptionLayers, key: ScopedOptionKey): OptionSource {
	if (holds(layers.channel, key)) return "terminal";
	if (holds(layers.host, key)) return "host";
	return "everywhere";
}

/** A source in words: "this terminal", the host's name, or "everywhere". */
export function sourceLabel(source: OptionSource, hostLabel: string): string {
	return source === "terminal" ? "this terminal" : source === "host" ? hostLabel : "everywhere";
}

/** A source caption in the active display language, with a host's name treated as data. */
export function optionSourceDescription(
	source: OptionSource,
	host: string,
	locale: string,
): string {
	const entry =
		source === "terminal"
			? filesOptionsMessages.fromTerminal
			: source === "host"
				? filesOptionsMessages.fromHost
				: filesOptionsMessages.fromEverywhere;
	return message(locale, entry, { host });
}

/** The effective values the collapsed line names. */
export interface OptionsSummaryFacts {
	readonly onConflict: TransferOnConflict;
	readonly followCwd: boolean;
	readonly verify: boolean;
	/** Verify only applies to a host reached over SSH commands, which offers no SFTP. */
	readonly verifyApplies: boolean;
}

/**
 * Options collapsed: one line naming the effective values in words, "Options · Ask if a file
 * exists · Following · Verify", the last only on a host without SFTP.
 */
export function optionsSummary(facts: OptionsSummaryFacts, locale = "en-US"): string {
	return [
		message(locale, filesOptionsMessages.options),
		message(locale, transferConflictSummaries[facts.onConflict]),
		message(
			locale,
			facts.followCwd ? filesOptionsMessages.following : filesOptionsMessages.notFollowing,
		),
		...(facts.verifyApplies && facts.verify ? [message(locale, filesOptionsMessages.verify)] : []),
	].join(" · ");
}

/** A value of an option, in words: On, Off, or the answer's name. */
export function optionValueText(value: unknown, locale = "en-US"): string {
	if (value === true) return message(locale, filesOptionsMessages.on);
	if (value === false) return message(locale, filesOptionsMessages.off);
	if (typeof value === "string" && Object.hasOwn(transferConflictLabels, value)) {
		return message(locale, transferConflictLabels[value as TransferOnConflict]);
	}
	return String(value);
}

/** The question a change asks before anything is written: one choice per scope. */
export interface ScopeChoice {
	readonly scope: ProfileWriteScope;
	/** What the button says: the host's name, or "Everywhere". */
	readonly label: string;
	/** What else the write drops, said before it is made; null when it drops nothing. */
	readonly drops: string | null;
}

function dropsText(
	label: string,
	dropped: readonly DroppedOverride[],
	hostLabel: string,
	locale: string,
): string | null {
	if (dropped.length === 0) return null;
	const parts = dropped.map((drop) =>
		message(
			locale,
			drop.scope === "host" ? filesOptionsMessages.hostOwn : filesOptionsMessages.terminalOwn,
			{
				host: hostLabel,
				value: optionValueText(drop.value, locale),
			},
		),
	);
	const items = new Intl.ListFormat(locale).format(parts);
	return message(locale, filesOptionsMessages.drops, { scope: label, items });
}

/**
 * The scopes a change of `key` offers, this host and everywhere, each saying what nearer
 * override it would drop (`planProfileWrite`, #835), so that the question says it first.
 */
export function scopeChoices(
	key: ScopedOptionKey,
	value: unknown,
	target: { hostId: string | null; channelId: string | null },
	layers: ProfileWriteLayers,
	hostLabel: string,
	locale = "en-US",
): ScopeChoice[] {
	const choices: ScopeChoice[] = [];
	for (const [scope, label] of [
		["host", hostLabel],
		["global", message(locale, filesOptionsMessages.everywhere)],
	] as const) {
		const plan = planProfileWrite(key, value, scope, target, layers);
		if (plan === null) continue;
		choices.push({ scope, label, drops: dropsText(label, plan.dropped, hostLabel, locale) });
	}
	return choices;
}

// The Transfers part's groups and rows: `transfers-view.ts` (#837).

// ─── The split between Files and Transfers ───────────────────────────────────

/** The share of the panel Transfers takes: at most 70 %. */
export const TRANSFERS_SHARE_MAX = 0.7;
export const TRANSFERS_SHARE_MIN = 0.15;
export const TRANSFERS_SHARE_DEFAULT = 0.3;

/** A share Transfers may take; anything else is the default. */
export function clampTransfersShare(share: number): number {
	if (!Number.isFinite(share)) return TRANSFERS_SHARE_DEFAULT;
	return Math.min(TRANSFERS_SHARE_MAX, Math.max(TRANSFERS_SHARE_MIN, share));
}

/** What each column's header and menu entry say. */
export const FILES_COLUMN_LABELS: Readonly<Record<SortKey, string>> = {
	name: "Name",
	size: "Size",
	modified: "Modified",
	mode: "Mode",
	owner: "Owner",
};
