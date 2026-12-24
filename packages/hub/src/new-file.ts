import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";

/**
 * Create `filePath` with `content`, whole or not at all, and only where nothing
 * bears that name.
 *
 * The content goes to a temporary file beside it, which then takes the name by a
 * hard link: unlike a rename, a link refuses a name that exists, whatever is
 * there, a file this process cannot read or a dangling link included. Gives
 * whether it created the file; false means the name was taken, and what bears it
 * is untouched. Any other failure is thrown, with no file left under the name.
 *
 * The temporary file has a name of its own, and its removal is tried on every way
 * out. A process killed in between, or a removal that fails, leaves an unread
 * `<file>.<uuid>.tmp`. Nothing sweeps those: one could be another process's, still
 * being written.
 */
export function createNewFileSync(filePath: string, content: string): boolean {
	const temporary = `${filePath}.${randomUUID()}.tmp`;
	const descriptor = openSync(temporary, "wx");
	try {
		try {
			writeFileSync(descriptor, content, "utf8");
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
		linkSync(temporary, filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		try {
			unlinkSync(temporary);
		} catch {
			// An unread leftover; the outcome above is what the caller needs.
		}
	}
}

/**
 * Whether `lstat` finds nothing under this name: only a definite "does not
 * exist". The caller decides what any other failure to look means.
 */
export function isDefinitelyAbsent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
