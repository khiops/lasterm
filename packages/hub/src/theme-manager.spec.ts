import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LastermTheme } from "@lasterm/shared";
import { BUNDLED_THEME_NAMES, BUNDLED_THEMES } from "@lasterm/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeError, ThemeManager } from "./theme-manager.js";

/** What a test makes the file calls do: throw, or act first. Absent, the real call runs. */
const fsHooks = vi.hoisted(() => ({
	readFile: undefined as ((path: string) => void) | undefined,
	open: undefined as ((path: string) => void) | undefined,
	write: undefined as ((write: (text: string) => void) => void) | undefined,
	/** A finished file about to take its name, by a link or a rename. */
	publish: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (async (path: string, ...rest: []) => {
			fsHooks.readFile?.(String(path));
			return actual.readFile(path, ...rest);
		}) as typeof actual.readFile,
		// Asking whether a file can be read is refused as reading it is; whether it exists is not.
		access: (async (path: string, mode = actual.constants.F_OK) => {
			if (mode & actual.constants.R_OK) fsHooks.readFile?.(String(path));
			return actual.access(path, mode);
		}) as typeof actual.access,
	};
});
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		openSync: ((path: string, ...rest: [string]) => {
			fsHooks.open?.(String(path));
			return actual.openSync(path, ...rest);
		}) as typeof actual.openSync,
		writeFileSync: ((target: number | string, ...rest: [string]) => {
			if (typeof target === "number") {
				fsHooks.write?.((text) => actual.writeFileSync(target, text));
			}
			actual.writeFileSync(target, ...rest);
		}) as typeof actual.writeFileSync,
		linkSync: ((from: string, to: string) => {
			fsHooks.publish?.(String(to));
			actual.linkSync(from, to);
		}) as typeof actual.linkSync,
		renameSync: ((from: string, to: string) => {
			fsHooks.publish?.(String(to));
			actual.renameSync(from, to);
		}) as typeof actual.renameSync,
	};
});

const VALID_CUSTOM_THEME: LastermTheme = {
	name: "test-custom",
	type: "dark",
	colors: {
		foreground: "#f8f8f2",
		background: "#282a36",
		cursor: "#f8f8f2",
		selectionBackground: "#44475a",
		black: "#21222c",
		red: "#ff5555",
		green: "#50fa7b",
		yellow: "#f1fa8c",
		blue: "#bd93f9",
		magenta: "#ff79c6",
		cyan: "#8be9fd",
		white: "#f8f8f2",
		brightBlack: "#6272a4",
		brightRed: "#ff6e6e",
		brightGreen: "#69ff94",
		brightYellow: "#ffffa5",
		brightBlue: "#d6acff",
		brightMagenta: "#ff92df",
		brightCyan: "#a4ffff",
		brightWhite: "#ffffff",
	},
	ui: {
		tabBar: "#21222c",
		tabActive: "#282a36",
		tabInactive: "#21222c",
		tabHover: "#343746",
		sidebar: "#21222c",
		sidebarText: "#f8f8f2",
		sidebarActive: "#343746",
		hostRail: "#191a21",
		border: "#191a21",
		accent: "#bd93f9",
		badge: "#ff5555",
		scrollbarThumb: "#6272a4",
		scrollbarTrack: "#00000000",
		searchHighlight: "#f1fa8c40",
		searchHighlightActive: "#f1fa8caa",
	},
};

let tempDir: string;
let manager: ThemeManager;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "lasterm-theme-test-"));
	manager = new ThemeManager(tempDir);
});

// No afterEach cleanup needed — OS cleans tmpdir

describe("ThemeManager", () => {
	describe("init()", () => {
		it("creates themes dir and copies bundled themes", async () => {
			await manager.init();

			const themesDir = join(tempDir, "themes");
			const files = await readdir(themesDir);

			for (const name of BUNDLED_THEME_NAMES) {
				expect(files).toContain(`${name}.json`);
			}
		});

		it("preserves existing files (copy-if-missing)", async () => {
			// First init — copies bundled themes
			await manager.init();

			// Overwrite one bundled theme file with custom content
			const draculaPath = join(tempDir, "themes", "dracula.json");
			const customContent = JSON.stringify({ ...BUNDLED_THEMES.dracula, author: "Modified" });
			await writeFile(draculaPath, customContent, "utf-8");

			// Second init — should NOT overwrite the modified file
			await manager.init();

			const raw = await readFile(draculaPath, "utf-8");
			const parsed = JSON.parse(raw) as LastermTheme;
			expect(parsed.author).toBe("Modified");
		});

		describe("a bundled theme's file", () => {
			const THEIRS = "someone else's file\n";
			let file: string;
			let warnings: string[];
			beforeEach(async () => {
				await mkdir(join(tempDir, "themes"));
				file = join(tempDir, "themes", "lasterm-dark.json");
				warnings = [];
				vi.spyOn(process.stderr, "write").mockImplementation((text) => {
					warnings.push(String(text));
					return true;
				});
			});
			afterEach(() => {
				fsHooks.readFile = undefined;
				fsHooks.open = undefined;
				fsHooks.write = undefined;
				fsHooks.publish = undefined;
				vi.restoreAllMocks();
			});

			it("keeps its bytes when it is a valid theme of the user's", async () => {
				const dark = BUNDLED_THEMES["lasterm-dark"] as LastermTheme;
				const theirs = JSON.stringify({
					...dark,
					colors: { ...dark.colors, background: "#101418" },
				});
				await writeFile(file, theirs);

				await manager.init();

				expect(await readFile(file, "utf-8")).toBe(theirs);
				expect(warnings).toEqual([]);
			});

			it("keeps its bytes when it cannot be read", async () => {
				await writeFile(file, THEIRS);
				fsHooks.readFile = (path) => {
					if (path === file) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
				};

				await manager.init();

				fsHooks.readFile = undefined;
				expect(await readFile(file, "utf-8")).toBe(THEIRS);
				expect(warnings).toEqual([]);
			});

			it("keeps its bytes when it appears while the hub adds its own", async () => {
				// At the last moment: a look just before taking the name would find nothing.
				fsHooks.publish = (path) => {
					if (path !== file) return;
					fsHooks.publish = undefined;
					writeFileSync(file, THEIRS);
				};

				await manager.init();

				expect(await readFile(file, "utf-8")).toBe(THEIRS);
				expect(warnings).toEqual([]);
			});

			it("is not left half written, and is added at the next start", async () => {
				let failed = false;
				let seenHalfWritten: boolean | undefined;
				fsHooks.open = (path) => {
					if (failed || !path.startsWith(file)) return;
					failed = true;
					fsHooks.write = (write) => {
						fsHooks.write = undefined;
						write('{ "name": "las');
						seenHalfWritten = existsSync(file);
						throw Object.assign(new Error("ENOSPC: injected"), { code: "ENOSPC" });
					};
				};

				await manager.init();

				expect(failed).toBe(true);
				expect(seenHalfWritten).toBe(false);
				expect(existsSync(file)).toBe(false);
				// Every other one is added all the same, and nothing else is left.
				expect((await readdir(join(tempDir, "themes"))).length).toBe(10);
				expect(warnings).toEqual([expect.stringMatching(/lasterm-dark.*ENOSPC/)]);

				await manager.init();

				expect(JSON.parse(await readFile(file, "utf-8"))).toEqual(BUNDLED_THEMES["lasterm-dark"]);
				expect(warnings).toHaveLength(1);
			});
		});

		it("warns once and goes on when the folder cannot be made", async () => {
			await writeFile(join(tempDir, "themes"), "");
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			try {
				await manager.init();
				expect(stderr).toHaveBeenCalledTimes(1);
			} finally {
				stderr.mockRestore();
			}
		});
	});

	describe("list()", () => {
		it("returns all valid themes", async () => {
			await manager.init();

			const themes = await manager.list();
			expect(themes.length).toBeGreaterThanOrEqual(BUNDLED_THEME_NAMES.size);

			for (const name of BUNDLED_THEME_NAMES) {
				expect(themes.find((t) => t.name === name)).toBeTruthy();
			}
		});

		it("skips invalid JSON files", async () => {
			await manager.init();

			// Write an invalid JSON file
			await writeFile(join(tempDir, "themes", "broken.json"), "not valid json", "utf-8");

			const themes = await manager.list();
			// Should still have all bundled themes and no "broken" entry
			expect(themes.find((t) => t.name === "broken")).toBeUndefined();
			expect(themes.length).toBeGreaterThanOrEqual(BUNDLED_THEME_NAMES.size);
		});
	});

	describe("get()", () => {
		it("returns theme by name", async () => {
			await manager.init();

			const theme = await manager.get("dracula");
			expect(theme).not.toBeNull();
			expect(theme?.name).toBe("dracula");
			expect(theme?.type).toBe("dark");
		});

		it("returns null for missing theme", async () => {
			await manager.init();

			const theme = await manager.get("nonexistent");
			expect(theme).toBeNull();
		});

		it("returns null for path traversal names", async () => {
			await manager.init();

			expect(await manager.get("../../etc/passwd")).toBeNull();
			expect(await manager.get("../evil")).toBeNull();
			expect(await manager.get("foo/bar")).toBeNull();
			expect(await manager.get("UPPERCASE")).toBeNull();
		});
	});

	describe("save()", () => {
		it("writes valid theme to disk", async () => {
			await manager.init();

			await manager.save(VALID_CUSTOM_THEME);

			const raw = await readFile(join(tempDir, "themes", "test-custom.json"), "utf-8");
			const parsed = JSON.parse(raw) as LastermTheme;
			expect(parsed.name).toBe("test-custom");
			expect(parsed.type).toBe("dark");
		});

		it("rejects invalid theme", async () => {
			await manager.init();

			const invalid = { name: "bad", type: "dark" } as unknown as LastermTheme;
			await expect(manager.save(invalid)).rejects.toThrow(ThemeError);
		});

		it("rejects invalid name", async () => {
			await manager.init();

			const badName = { ...VALID_CUSTOM_THEME, name: "INVALID NAME!" };
			await expect(manager.save(badName)).rejects.toThrow(ThemeError);
			try {
				await manager.save(badName);
			} catch (err) {
				expect(err).toBeInstanceOf(ThemeError);
				expect((err as ThemeError).code).toBe("INVALID_NAME");
			}
		});

		it("rejects a bundled theme's name with specific error", async () => {
			await manager.init();

			await expect(manager.save({ ...VALID_CUSTOM_THEME, name: "dracula" })).rejects.toMatchObject({
				code: "BUNDLED_THEME",
			});
		});
	});

	describe("delete()", () => {
		it("removes custom theme file", async () => {
			await manager.init();
			await manager.save(VALID_CUSTOM_THEME);

			// Verify it exists
			const before = await manager.get("test-custom");
			expect(before).not.toBeNull();

			await manager.delete("test-custom");

			const after = await manager.get("test-custom");
			expect(after).toBeNull();
		});

		it("rejects bundled theme with specific error", async () => {
			await manager.init();

			try {
				await manager.delete("dracula");
				expect.fail("Should have thrown");
			} catch (err) {
				expect(err).toBeInstanceOf(ThemeError);
				expect((err as ThemeError).code).toBe("BUNDLED_THEME");
			}
		});

		it("rejects path traversal names", async () => {
			await manager.init();

			try {
				await manager.delete("../evil");
				expect.fail("Should have thrown");
			} catch (err) {
				expect(err).toBeInstanceOf(ThemeError);
				expect((err as ThemeError).code).toBe("INVALID_NAME");
			}
		});
	});

	describe("isBundled()", () => {
		it("returns true for bundled theme names", () => {
			for (const name of BUNDLED_THEME_NAMES) {
				expect(manager.isBundled(name)).toBe(true);
			}
		});

		it("returns false for custom theme names", () => {
			expect(manager.isBundled("my-custom-theme")).toBe(false);
		});
	});
});
