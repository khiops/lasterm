import { lstat, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LastermTheme } from "@lasterm/shared";
import {
	BUNDLED_THEME_NAMES,
	BUNDLED_THEMES,
	THEME_NAME_REGEX,
	validateTheme,
} from "@lasterm/shared";
import { createNewFileSync, isDefinitelyAbsent } from "./new-file.js";

export class ThemeManager {
	private readonly themesDir: string;

	constructor(configDir: string) {
		this.themesDir = join(configDir, "themes");
	}

	/**
	 * Add each bundled theme to the themes directory where no file bears its name.
	 * What is there keeps its bytes, readable or not. What cannot be added is left
	 * for the next start, with one warning for them all: the hub starts without it.
	 */
	async init(): Promise<void> {
		const failures: string[] = [];
		const attempt = async (what: string, action: () => Promise<void>): Promise<boolean> => {
			try {
				await action();
				return true;
			} catch (error) {
				failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
				return false;
			}
		};

		const ready = await attempt("themes folder", async () => {
			await mkdir(this.themesDir, { recursive: true });
		});
		if (ready) {
			for (const [name, theme] of Object.entries(BUNDLED_THEMES)) {
				await attempt(name, async () => {
					const filePath = join(this.themesDir, `${name}.json`);
					if (await isAbsent(filePath)) {
						createNewFileSync(filePath, JSON.stringify(theme, null, "\t"));
					}
				});
			}
		}
		if (failures.length > 0) {
			process.stderr.write(
				`[themes] WARN bundled themes not added to ${this.themesDir}: ${failures.join("; ")}\n`,
			);
		}
	}

	/**
	 * List all valid themes from the themes directory.
	 * Invalid JSON files are silently skipped with a warning log.
	 */
	async list(): Promise<LastermTheme[]> {
		const themes: LastermTheme[] = [];

		let entries: string[];
		try {
			entries = await readdir(this.themesDir);
		} catch {
			return themes;
		}

		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;

			try {
				const raw = await readFile(join(this.themesDir, entry), "utf-8");
				const parsed: unknown = JSON.parse(raw);
				const result = validateTheme(parsed);
				if (result.valid) {
					themes.push(parsed as LastermTheme);
				}
			} catch {
				// skip invalid files
			}
		}

		return themes;
	}

	/**
	 * Get a specific theme by name.
	 * Returns null if the file is missing or invalid.
	 */
	async get(name: string): Promise<LastermTheme | null> {
		if (!THEME_NAME_REGEX.test(name)) return null;
		try {
			const raw = await readFile(join(this.themesDir, `${name}.json`), "utf-8");
			const parsed: unknown = JSON.parse(raw);
			const result = validateTheme(parsed);
			if (!result.valid) return null;
			return parsed as LastermTheme;
		} catch {
			return null;
		}
	}

	/**
	 * Save a theme to disk. Validates before writing.
	 * Throws on invalid theme, invalid name or the name of a bundled theme.
	 */
	async save(theme: LastermTheme): Promise<void> {
		if (!THEME_NAME_REGEX.test(theme.name)) {
			throw new ThemeError("INVALID_NAME", `Theme name must match ${THEME_NAME_REGEX}`);
		}
		if (this.isBundled(theme.name)) {
			throw new ThemeError("BUNDLED_THEME", `Cannot replace bundled theme "${theme.name}"`);
		}

		const result = validateTheme(theme);
		if (!result.valid) {
			throw new ThemeError("INVALID_THEME", `Validation failed: ${result.errors.join("; ")}`);
		}

		await writeFile(
			join(this.themesDir, `${theme.name}.json`),
			JSON.stringify(theme, null, "\t"),
			"utf-8",
		);
	}

	/**
	 * Delete a custom theme file. Rejects deletion of bundled themes.
	 */
	async delete(name: string): Promise<void> {
		if (!THEME_NAME_REGEX.test(name)) {
			throw new ThemeError("INVALID_NAME", `Invalid theme name: ${name}`);
		}
		if (this.isBundled(name)) {
			throw new ThemeError("BUNDLED_THEME", `Cannot delete bundled theme "${name}"`);
		}

		await unlink(join(this.themesDir, `${name}.json`));
	}

	/**
	 * Check whether a theme name is bundled.
	 */
	isBundled(name: string): boolean {
		return BUNDLED_THEME_NAMES.has(name);
	}
}

/** Whether nothing bears this name; a path that cannot be examined is thrown. */
async function isAbsent(filePath: string): Promise<boolean> {
	try {
		await lstat(filePath);
		return false;
	} catch (error) {
		if (isDefinitelyAbsent(error)) return true;
		throw error;
	}
}

export class ThemeError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "ThemeError";
		this.code = code;
	}
}
