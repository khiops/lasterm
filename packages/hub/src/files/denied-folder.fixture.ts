import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";

/**
 * Make `folder` one this account may look at but not list, for real (#840):
 * its mode on POSIX, a deny entry for everyone on Windows. The returned
 * function gives it back, which removing it needs.
 */
export function denyListing(folder: string): () => void {
	if (process.platform !== "win32") {
		chmodSync(folder, 0o000);
		return () => chmodSync(folder, 0o700);
	}
	// S-1-1-0 is Everyone, whatever the system's language calls it.
	const icacls = (...args: string[]) =>
		execFileSync("icacls.exe", [folder, ...args], { stdio: "ignore", windowsHide: true });
	icacls("/deny", "*S-1-1-0:(RD)");
	return () => icacls("/remove:d", "*S-1-1-0");
}
