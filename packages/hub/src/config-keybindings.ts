import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import TOML from "@iarna/toml";
import {
	APP_SHORTCUTS,
	type AppActionId,
	parseShortcut,
	type ShortcutIssue,
	type ShortcutOverrides,
	type ShortcutSnapshot,
	shortcutValue,
	validateShortcutOverrides,
} from "@lasterm/shared";
import { replaceFileSync } from "@lasterm/shared/dist/replace-file.js";
import { edit } from "@rainbowatcher/toml-edit-js";
import { createOwnerOnlyDirectory } from "./auth.js";
import {
	configFilePath,
	describeConfigError,
	normalizeShortcutToml,
	readSharedConfigForShortcuts,
	readsSharedConfig,
} from "./config-sources.js";

export class KeybindingError extends Error {
	constructor(
		readonly status: 400 | 409 | 500,
		message: string,
	) {
		super(message);
	}
}

function describeIssue(issue: ShortcutIssue): string {
	switch (issue.kind) {
		case "table":
			return "[keybindings] must be a flat table";
		case "action":
			return "Unknown shortcut action";
		case "invalid":
			return `Invalid shortcut for ${issue.id}`;
		case "reserved":
			return `Reserved chord for ${issue.id}`;
		case "conflict":
			return `Shortcut conflict between ${issue.id} and ${issue.other}`;
	}
}

function sourceTable(config: TOML.JsonMap, source: string): Record<string, unknown> {
	const value = config.keybindings;
	if (value === undefined) return {};
	if (
		value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
	) {
		return value as Record<string, unknown>;
	}
	throw new KeybindingError(409, `${source}: [keybindings] must be a flat table.`);
}

function readOwned(file: string): { text: string; mode: number | undefined } {
	try {
		const mode = statSync(file).mode & 0o777;
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			readFileSync(file),
		);
		return { text, mode };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: "", mode: undefined };
		throw new KeybindingError(
			409,
			"The hub config cannot be read. Repair the file before editing shortcuts.",
		);
	}
}

function parseOwned(text: string): TOML.JsonMap {
	try {
		return TOML.parse(normalizeShortcutToml(text));
	} catch (error) {
		throw new KeybindingError(409, `The hub config does not parse: ${describeConfigError(error)}.`);
	}
}

function inheritedTable(): Record<string, unknown> {
	try {
		return sourceTable(readSharedConfigForShortcuts(), "Shared config");
	} catch (error) {
		if (error instanceof KeybindingError) throw error;
		throw new KeybindingError(
			409,
			error instanceof Error ? error.message : "Shared config is unavailable.",
		);
	}
}

/**
 * `panels.toggle` came with a default chord that a config may already give to another action
 * (#1560). That one keeps it: an action the config says nothing of then has no chord, where a
 * conflict would put aside every shortcut of the table. Nothing is written, so the default is
 * back once the chord is free.
 */
function yieldPanelsChord(table: object): object {
	if (Object.hasOwn(table, "panels.toggle")) return table;
	const chord = shortcutValue(APP_SHORTCUTS["panels.toggle"]);
	const taken = Object.values(table).some((value) => {
		const parsed = typeof value === "string" ? parseShortcut(value) : undefined;
		return parsed !== undefined && "chord" in parsed && parsed.value === chord;
	});
	return taken ? { ...table, "panels.toggle": "none" } : table;
}

function validateMap(
	input: object,
	source: string,
	activeCandidate?: ShortcutOverrides,
): ShortcutOverrides {
	const result = validateShortcutOverrides(yieldPanelsChord(input));
	if ("issue" in result) {
		if (result.issue.kind === "conflict" && activeCandidate) {
			const active = validateShortcutOverrides(yieldPanelsChord(activeCandidate));
			if (!("issue" in active) || !isDeepStrictEqual(result.issue, active.issue)) {
				source = "Config file (staged changes)";
			}
		}
		const hint =
			"id" in result.issue && result.issue.id === "files.toggle"
				? " Enable File Transfer to edit this row, or repair the config file."
				: "";
		throw new KeybindingError(409, `${source}: ${describeIssue(result.issue)}.${hint}`);
	}
	return result.overrides;
}

export function loadKeybindings(configDir: string, previous: ShortcutSnapshot): ShortcutSnapshot {
	try {
		const own = sourceTable(parseOwned(readOwned(configFilePath(configDir)).text), "Hub config");
		return {
			overrides: validateMap({ ...inheritedTable(), ...own }, "Config file"),
			diagnostic: null,
		};
	} catch (error) {
		return {
			overrides: previous.overrides,
			diagnostic:
				error instanceof KeybindingError ? error.message : "Could not read the shortcut config.",
		};
	}
}

/** The TOML editor uses LF. Keep the original bytes of lines outside its edit. */
function restoreLineEndings(original: string, updated: string): string {
	if (original === "" || (original.endsWith("\n") && !original.includes("\r\n"))) {
		return updated;
	}
	const before = original.split(/(?<=\n)/);
	const normalized = before.map(normalizeShortcutToml);
	const after = updated.split(/(?<=\n)/);
	// The editor may add a final newline to an otherwise untouched last line.
	const last = after.length - 1;
	if (
		!original.endsWith("\n") &&
		(after[last]?.replace(/\n$/, "") === normalized.at(-1) || before.length === after.length)
	) {
		after[last] = after[last]?.replace(/\n$/, "") ?? "";
	}
	let start = 0;
	while (start < before.length && start < after.length && normalized[start] === after[start]) {
		start++;
	}
	let oldEnd = before.length;
	let newEnd = after.length;
	while (oldEnd > start && newEnd > start && normalized[oldEnd - 1] === after[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	const nearbyEnding =
		/\r?\n/.exec(before[start] ?? before[start - 1] ?? "")?.[0] ??
		/\r?\n/.exec(original)?.[0] ??
		"\n";
	const changed = after.slice(start, newEnd).map((line, index) => {
		const priorEnding =
			start + index < oldEnd ? /\r?\n/.exec(before[start + index] ?? "")?.[0] : undefined;
		return line.replace(/\n$/, priorEnding ?? nearbyEnding);
	});
	return [...before.slice(0, start), ...changed, ...before.slice(oldEnd)].join("");
}

// The editor resolves TOML keys, including escapes. The marker identifies the
// selected value, so this expression only needs to recognize an assignment's extent.
const TOML_KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const TOML_ASSIGNMENT = new RegExp(
	String.raw`^([ \t]*)${TOML_KEY_PART}(?:[ \t]*\.[ \t]*${TOML_KEY_PART})*[ \t]*=[ \t]*"[^"]+"[ \t]*(#.*?)?(\n)?$`,
);

// A token consumes its quoted text before the newline branch can see it.
// The parser already checked the syntax. This scan only keeps strings intact
// while aligning the editor output with the original text.
const TOML_TEXT_TOKEN =
	/"""(?:\\[\s\S]|(?!""")[^\\])*"{3,5}|'''(?:(?!''')[\s\S])*'{3,5}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|\n/g;

function tomlSourceChunks(text: string): string[] {
	const chunks: string[] = [];
	let start = 0;
	for (const { 0: token, index } of text.matchAll(TOML_TEXT_TOKEN)) {
		if (token !== "\n") continue;
		chunks.push(text.slice(start, index));
		start = index + 1;
	}
	chunks.push(text.slice(start));
	return chunks;
}

/** Restore standalone comments that the editor removed with a structured value. */
function restoreShortcutComments(original: string, edited: string): string {
	const before = tomlSourceChunks(original);
	const kept = [];
	const added = [];
	let cursor = 0;
	for (const line of tomlSourceChunks(edited)) {
		const match = before.indexOf(line, cursor);
		if (match < 0) {
			added.push(line);
			continue;
		}
		kept.push(
			...before.slice(cursor, match).filter((line) => /^[ \t]*#/.test(line)),
			...added,
			line,
		);
		added.length = 0;
		cursor = match + 1;
	}
	kept.push(...before.slice(cursor).filter((line) => /^[ \t]*#/.test(line)), ...added);
	return kept.join("\n");
}

function setOwnedShortcut(
	text: string,
	id: AppActionId,
	value: string | null,
	previous: unknown,
): string {
	const path = `keybindings."${id}"`;
	const normalized = normalizeShortcutToml(text);
	if (previous !== null && typeof previous === "object") {
		// Editing a TOML table as a scalar can produce invalid syntax. Remove
		// the table first and let the editor insert the replacement separately.
		const removed = edit(normalized, path, undefined);
		const updated = value === null ? removed : edit(removed, path, value);
		return restoreLineEndings(text, restoreShortcutComments(normalized, updated));
	}
	if (value !== null) return restoreLineEndings(text, edit(normalized, path, value));

	// Removing a standalone entry through the editor also removes its leading comment.
	const marker = randomUUID();
	const marked = edit(normalized, path, marker);
	const lines = marked.split(/(?<=\n)/);
	const index = lines.findIndex((line) => line.includes(`"${marker}"`));
	const line = lines[index];
	const assignment = line === undefined ? null : TOML_ASSIGNMENT.exec(line);
	if (assignment) {
		lines[index] = assignment[2] ? `${assignment[1]}${assignment[2]}${assignment[3] ?? ""}` : "";
		return restoreLineEndings(text, lines.join(""));
	}
	// Inline tables can only have a comment on the enclosing assignment.
	if (line?.slice(0, line.indexOf(marker)).includes("{") && line.includes("}")) {
		return restoreLineEndings(text, edit(normalized, path, undefined));
	}
	throw new KeybindingError(
		409,
		"Could not locate the shortcut entry without changing neighboring text.",
	);
}

export function writeKeybinding(
	configDir: string,
	id: AppActionId,
	requested: string | null,
	published: ShortcutSnapshot,
): ShortcutSnapshot {
	let value = requested;
	if (value !== null && value.toLowerCase() !== "none") {
		const parsed = parseShortcut(value);
		if ("error" in parsed) {
			throw new KeybindingError(
				400,
				parsed.error === "reserved" && parsed.value
					? `Reserved chord ${parsed.value} for ${id}.`
					: `${describeIssue({ kind: parsed.error, id })}.`,
			);
		}
		value = parsed.value;
	} else if (value !== null) value = "none";

	const file = configFilePath(configDir);
	const owned = readOwned(file);
	const config = parseOwned(owned.text);
	const own = sourceTable(config, "Hub config");
	const inherited = inheritedTable();
	if (value === null && readsSharedConfig() && Object.hasOwn(inherited, id)) {
		const expected = shortcutValue(APP_SHORTCUTS[id]);
		const stored = inherited[id];
		const parsed = typeof stored === "string" ? parseShortcut(stored) : undefined;
		if (parsed === undefined || !("chord" in parsed) || parsed.value !== expected) value = expected;
	}
	const candidate = { ...own };
	if (value === null) delete candidate[id];
	else candidate[id] = value;
	const activeCandidate = { ...published.overrides };
	if (requested === null) delete activeCandidate[id];
	else if (value !== null) activeCandidate[id] = value;
	const overrides = validateMap({ ...inherited, ...candidate }, "Config file", activeCandidate);
	const unchangedSources = () => {
		const latest = readOwned(file);
		if (!isDeepStrictEqual(latest, owned) || !isDeepStrictEqual(inheritedTable(), inherited)) {
			throw new KeybindingError(
				409,
				"The config file changed during the shortcut edit. Try again.",
			);
		}
	};
	const temp = `${file}.keybindings-${randomUUID()}.tmp`;
	try {
		const updated =
			value === null && !Object.hasOwn(own, id)
				? owned.text
				: setOwnedShortcut(owned.text, id, value, own[id]);
		const { keybindings: _own, ...before } = config;
		const updatedConfig = parseOwned(updated);
		const { keybindings: _updated, ...after } = updatedConfig;
		const updatedTable = sourceTable(updatedConfig, "Hub config");
		if (!isDeepStrictEqual(updatedTable, candidate) || !isDeepStrictEqual(before, after)) {
			throw new Error("Shortcut edit did not round-trip");
		}
		createOwnerOnlyDirectory(configDir);
		writeFileSync(temp, updated, { encoding: "utf8", flag: "wx", mode: owned.mode ?? 0o600 });
		if (process.platform !== "win32" && owned.mode !== undefined) chmodSync(temp, owned.mode);
		unchangedSources();
		replaceFileSync(temp, file);
	} catch (error) {
		if (error instanceof KeybindingError) throw error;
		throw new KeybindingError(500, "Could not save the shortcut config.");
	} finally {
		try {
			rmSync(temp, { force: true });
		} catch {
			/* The edit result belongs to the owned file. */
		}
	}
	return { overrides, diagnostic: null };
}
