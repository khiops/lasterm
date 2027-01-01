import { isIPv4 } from "node:net";
import type TOML from "@iarna/toml";
import { configFilePath, readOverlay } from "./config-sources.js";

/**
 * The `[access]` section of config.toml: whether, where and under which address the hub also
 * serves what a private network or a proxy sends it (#96).
 */

/** Clear of 4100, the private port of the documented manual start (DEVELOPMENT.md). */
export const DEFAULT_ACCESS_PORT = 4300;

export type AccessField = "enabled" | "address" | "port";

/** A setting judged: the value the hub keeps, or why it is refused. */
export type Judged<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly message: string };

const refused = (message: string) => ({ ok: false, message }) as const;

/**
 * The address the devices open: an `https` origin with a name. It is read as a browser reads it,
 * and kept as a browser writes an origin, which is what an `Origin` header is compared with.
 */
export function judgeAccessAddress(value: unknown): Judged<string> {
	if (typeof value !== "string" || value === "") {
		return refused("The address is missing: give the https address the devices open");
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return refused("The address is not a web address");
	}
	if (url.protocol !== "https:") return refused("The address must start with https://");
	if (isIPv4(url.hostname) || url.hostname.startsWith("[")) {
		return refused("The address must have a name, not an IP address");
	}
	if (url.username !== "" || url.password !== "") {
		return refused("The address must not have a user");
	}
	if (url.pathname !== "/") return refused("The address must not have a path");
	if (url.search !== "") return refused("The address must not have a query");
	if (url.hash !== "") return refused("The address must not have a fragment");
	if (url.port === "0") return refused("No browser opens port 0");
	return { ok: true, value: url.origin };
}

export function judgeAccessPort(value: unknown): Judged<number> {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
		? { ok: true, value }
		: refused("The port must be a whole number from 1 to 65535");
}

export function judgeAccessEnabled(value: unknown): Judged<boolean> {
	return typeof value === "boolean"
		? { ok: true, value }
		: refused("enabled must be true or false");
}

/** What the hub does with the settings it read. */
export type AccessDecision =
	| { readonly kind: "off" }
	| { readonly kind: "open"; readonly address: string; readonly port: number }
	| {
			readonly kind: "refused";
			/** The setting at fault; `access` when the section is not a table. */
			readonly field: AccessField | "access";
			readonly message: string;
	  };

/** The three settings as they are shown, and what they ask for. */
export interface AccessSettings {
	/** A right value as the hub keeps it, a wrong one as text, an absent one as its default. */
	readonly shown: {
		readonly enabled: boolean | string;
		readonly address: string | null;
		readonly port: number | string;
	};
	readonly decision: AccessDecision;
}

/** A value of the file that is not a setting, as text: TOML's integers can exceed JSON's. */
function asText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "object" && value !== null) {
		return JSON.stringify(value, (_key, inner: unknown) =>
			typeof inner === "bigint" ? inner.toString() : inner,
		);
	}
	return String(value);
}

function isTable(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
	);
}

/** Judge the `[access]` of a parsed config.toml; absent, the access is off. */
export function judgeAccess(section: unknown): AccessSettings {
	if (section !== undefined && !isTable(section)) {
		return {
			shown: { enabled: false, address: null, port: DEFAULT_ACCESS_PORT },
			decision: { kind: "refused", field: "access", message: "access must be a section, [access]" },
		};
	}
	const { enabled: rawEnabled = false, address: rawAddress, port: rawPort } = section ?? {};
	const enabled = judgeAccessEnabled(rawEnabled);
	const address = judgeAccessAddress(rawAddress);
	const port = judgeAccessPort(rawPort ?? DEFAULT_ACCESS_PORT);
	const shown = {
		enabled: enabled.ok ? enabled.value : asText(rawEnabled),
		address: address.ok ? address.value : rawAddress === undefined ? null : asText(rawAddress),
		port: port.ok ? port.value : asText(rawPort),
	};
	const refusal = (field: AccessField, message: string): AccessSettings => ({
		shown,
		decision: { kind: "refused", field, message },
	});
	if (!enabled.ok) return refusal("enabled", enabled.message);
	if (!enabled.value) return { shown, decision: { kind: "off" } };
	if (!address.ok) return refusal("address", address.message);
	if (!port.ok) return refusal("port", port.message);
	return { shown, decision: { kind: "open", address: address.value, port: port.value } };
}

/**
 * The `[access]` of the hub's own config.toml. A development build reads the installed
 * application's file for everything else (config-sources.ts), never for this: it would open that
 * application's port. A file that does not parse gives none; an installed hub has refused to
 * start on it by then.
 */
export function readAccess(configDir: string): AccessSettings {
	const own = readOverlay(configFilePath(configDir));
	return judgeAccess(own.ok ? own.value.access : undefined);
}

/** Why config.toml cannot take a change of the access; null when it can. */
export function accessFileProblem(configDir: string): string | null {
	const own = readOverlay(configFilePath(configDir));
	if (!own.ok) return "config.toml cannot be read: repair it, then try again";
	const section: TOML.AnyJson | undefined = own.value.access;
	return section === undefined || isTable(section)
		? null
		: "In config.toml, access is not a section: repair the file, then try again";
}
