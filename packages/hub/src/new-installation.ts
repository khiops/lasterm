import { lstatSync } from "node:fs";
import path from "node:path";
import { buildChannel } from "@lasterm/shared";
import { configFilePath, describeConfigError } from "./config-sources.js";
import { createNewFileSync, isDefinitelyAbsent } from "./new-file.js";

/** What a new installation's `config.toml` holds: the neutral themes, following the system's mode. */
const NEW_INSTALLATION_CONFIG = `[appearance]
theme = "lasterm-dark"

[appearance.auto_switch]
enabled = true
dark_theme = "lasterm-dark"
light_theme = "lasterm-light"
`;

/**
 * Give a new installation the neutral themes, by creating its `config.toml`
 * (#1378). An existing one is left as it is, the theme it shows included:
 * nothing on disk tells "never chose a theme" from "chose the default".
 *
 * New means that none of `meta.db`, `config.toml` and `themes/` exists. A path
 * that cannot be examined counts as present. A development build is never new:
 * it reads the release's settings under its own (config-sources.ts).
 *
 * Called once the hub holds its lock and has checked both directories, and
 * before anything reads `config.toml`. A file that appears meanwhile wins. A
 * failed write leaves none, warns, and the hub starts on the default theme.
 */
export function initNewInstallation(stateDir: string, configDir: string): void {
	if (buildChannel() !== "release") return;
	const configFile = configFilePath(configDir);
	const traces = [path.join(stateDir, "meta.db"), configFile, path.join(configDir, "themes")];
	if (!traces.every(isAbsent)) return;
	try {
		createNewFileSync(configFile, NEW_INSTALLATION_CONFIG);
	} catch (error) {
		process.stderr.write(
			`[config] WARN ${configFile} could not be created, so this installation starts with the default theme: ${describeConfigError(error)}\n`,
		);
	}
}

function isAbsent(file: string): boolean {
	try {
		lstatSync(file);
		return false;
	} catch (error) {
		return isDefinitelyAbsent(error);
	}
}
