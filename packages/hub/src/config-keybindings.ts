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
		return TOML.parse(text);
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

function validateMap(
	input: object,
	source: string,
	activeCandidate?: ShortcutOverrides,
): ShortcutOverrides {
	const result = validateShortcutOverrides(input);
	if ("issue" in result) {
		if (result.issue.kind === "conflict" && activeCandidate) {
			const active = validateShortcutOverrides(activeCandidate);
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

function setOwnedShortcut(text: string, id: AppActionId, value: string | null): string {
	const path = `keybindings."${id}"`;
	if (value !== null) return edit(text, path, value);

	// The editor assigns leading standalone comments to the entry. Replace its
	// value first to locate its line, then remove the assignment without its comments.
	const marker = randomUUID();
	const marked = edit(text, path, marker);
	const lines = marked.split(/(?<=\n)/);
	const index = lines.findIndex((line) => line.includes(`"${marker}"`));
	const line = lines[index];
	const assignment =
		/^([ \t]*(?:keybindings\s*\.\s*)?["'][\w.]+["']\s*=\s*)"[^"]+"[ \t]*(#.*?)?(\r?\n)?$/;
	const single = line === undefined ? null : assignment.exec(line);
	if (!single) return edit(text, path, undefined);
	lines[index] = single[2] ? `${single[2]}${single[3] ?? ""}` : "";
	return lines.join("");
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
				: setOwnedShortcut(owned.text, id, value);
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
