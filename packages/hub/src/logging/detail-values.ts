/**
 * What a line of detailed logging may hold (#1339, SECURITY.md § 7.2): numbers,
 * words of this code, and texts reduced here to something that cannot be what a
 * terminal shows or a person types. A field takes an `Admitted` and nothing else,
 * so that a text from the other side cannot be written as it came.
 */
declare const ADMITTED: unique symbol;
export type Admitted = (string | number | readonly string[]) & { readonly [ADMITTED]: true };
export type DetailFields = Readonly<Record<string, Admitted | undefined>>;

/** Stands for a text that is not one of those known. */
const OTHER = "other";
/** The most characters of a program's name that are written. */
const NAME_CHARS = 128;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/** The error codes the two sides use. Any other text is written `other`. */
const CODES: ReadonlySet<string> = new Set([
	"AGENT_BINARY_REJECTED",
	"AGENT_BINARY_UNTRUSTED",
	"AGENT_NOT_AVAILABLE",
	"AUTH_INVALID",
	"AUTH_REQUIRED",
	"CHANNEL_EXISTS",
	"CHANNEL_NOT_FOUND",
	"DISPLACED",
	"ELEVATION_CUSTOM_CMD_MISSING",
	"ELEVATION_FAILED",
	"ELEVATION_PASSWORD_REQUIRED",
	"FILE_ACCESS_FAILED",
	"INPUT_DROPPED",
	"INVALID_MESSAGE",
	"NOT_A_DIRECTORY",
	"NOT_FOUND",
	"OTHER_HUBS_HOLD_CHANNELS",
	"PERMISSION_DENIED",
	"PTY_SPAWN_FAILED",
	"SHELL_NOT_FOUND",
]);

/** A word written in this code: a type that is any string is refused. */
export function word<const Word extends string>(
	text: string extends Word ? never : Word,
): Admitted {
	return text as unknown as Admitted;
}

/** A size, a count or a duration, as a whole number. */
export function amount(value: unknown): Admitted {
	return (Number.isFinite(value) ? Math.round(value as number) : 0) as unknown as Admitted;
}

/** An id, when it has the form of the ids this product makes. */
export function id(value: unknown): Admitted {
	return (typeof value === "string" && ULID.test(value) ? value : OTHER) as unknown as Admitted;
}

export function code(value: unknown): Admitted {
	return (typeof value === "string" && CODES.has(value) ? value : OTHER) as unknown as Admitted;
}

export function version(value: unknown): Admitted {
	return (typeof value === "string" && VERSION.test(value) ? value : OTHER) as unknown as Admitted;
}

/**
 * The file name of a program, whichever system's separators its path has. Every
 * log writes a program this way: its folder can name a person or a project.
 */
export function programName(path: string): string {
	return (path.split(/[/\\]/).at(-1) ?? "").slice(0, NAME_CHARS);
}

export function program(value: unknown): Admitted | undefined {
	return typeof value === "string" ? (programName(value) as unknown as Admitted) : undefined;
}

export function programs(value: unknown): Admitted | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((path) => typeof path === "string").map(programName) as unknown as Admitted;
}
