const prefix = "printf '\\000lasterm-posix-reply\\000' && ";
const suffix = " && printf '\\000'";

/** Recover the command a scripted SSH test endpoint is asked to run. */
export function fixturePosixCommand(command: string): string | null {
	command = command.replace(/^sh -c "(.*)"$/, "$1");
	return command.startsWith(prefix) && command.endsWith(suffix)
		? command.slice(prefix.length, -suffix.length)
		: null;
}

/** What the shell writes around a successful command's output. */
export function fixturePosixReply(payload: string, prelude = "", trailing = ""): string {
	return `${prelude}\0lasterm-posix-reply\0${payload}\0${trailing}`;
}
