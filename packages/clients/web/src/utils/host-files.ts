/**
 * The hub's routes for a terminal's host files (#832, PROTOCOL.md § 6, Host Files), as the files
 * panel asks them (#836): a folder's listing, the folder it opens at, and a new folder. Answers
 * come back as values, never thrown: the panel shows each failure where it happened.
 */
import { type FallbackError, fallbackFolderMessages } from "../i18n/files-status-messages.js";
import { message } from "../i18n/messages.js";
import { transferErrorMessages, transferRemoteError } from "../i18n/transfer-error-messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { tauriBridge } from "./desktop-uploads.js";
import type { FileEntryView } from "./files-panel.js";
import { hubUnreachable } from "./hub-answer.js";
import { hubFetch } from "./hub-fetch.js";
import { hubBaseUrl } from "./hub-url.js";
import { isTauriRuntime } from "./tauri-runtime.js";

/** A folder's listing, as the panel reads it. */
export interface FileListingView {
	readonly path: string;
	readonly entries: readonly FileEntryView[];
	/** How many more entries the folder holds than the hub sent. */
	readonly truncated: number;
	/** Only for a listing asked without a path: which folder the hub opened at. */
	readonly start?: "fallback" | "home";
	/** With `start: "home"`, when a fallback folder is set but cannot be opened: why. */
	readonly fallbackProblem?: string;
	/** The same, as a path and a code; absent from an older hub. */
	readonly fallbackError?: FallbackError;
}

/** An entry somewhere below a folder read whole. */
export interface TreeEntry {
	/** Its path below the folder, `/`-separated. */
	readonly relPath: string;
	readonly kind: "file" | "directory" | "link" | "other" | "unreadable";
	readonly size: number | null;
	/** Why it could not be read. */
	readonly code?: string;
}

/** Everything a folder holds, a folder before what is in it. */
export interface FolderTree {
	readonly entries: readonly TreeEntry[];
}

/** What a request answered: its value, or why not, with the hub's code when it gave one. */
export type FilesAnswer<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly code: string; readonly message: string };

/** The code of an answer that never reached the hub. */
export const HUB_UNREACHABLE = "HUB_UNREACHABLE";

type FileRefusal = Extract<FilesAnswer<never>, { ok: false }>;

function channelUrl(channelId: string, route: string): string {
	return `${hubBaseUrl()}/api/channels/${encodeURIComponent(channelId)}${route}`;
}

async function refusal(response: Response, language: { locale: string }): Promise<FileRefusal> {
	let code = `HTTP_${response.status}`;
	let detail: string | undefined;
	try {
		const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
		if (typeof body.error?.code === "string") code = body.error.code;
		if (typeof body.error?.message === "string") detail = body.error.message;
	} catch {
		// If there is no JSON refusal, the response status still identifies the failure.
	}
	return {
		ok: false,
		code,
		get message() {
			return detail !== undefined
				? transferRemoteError(language.locale, code, detail)
				: message(language.locale, transferErrorMessages.httpStatus, { status: response.status });
		},
	};
}

function unreachable(error: unknown, language: { locale: string }): FileRefusal {
	const detail = error instanceof Error ? error.message : String(error);
	return {
		ok: false,
		code: HUB_UNREACHABLE,
		get message() {
			return hubUnreachable(detail, language.locale);
		},
	};
}

function entryOf(raw: Record<string, unknown>): FileEntryView | null {
	const { name, kind, size, mtime } = raw;
	if (typeof name !== "string") return null;
	if (kind !== "file" && kind !== "directory" && kind !== "symlink" && kind !== "other")
		return null;
	const linkKind = raw.link_kind;
	return {
		name,
		kind,
		size: typeof size === "number" ? size : null,
		mtime: typeof mtime === "string" ? mtime : null,
		// A hub without permissions sends no mode: none is known.
		mode: typeof raw.mode === "number" ? raw.mode : null,
		// A hub that lists without the agent sends none of these (#1201).
		attributes: typeof raw.attributes === "number" ? raw.attributes : null,
		owner: typeof raw.owner === "string" ? raw.owner : null,
		group: typeof raw.group === "string" ? raw.group : null,
		...(typeof raw.link_target === "string" ? { linkTarget: raw.link_target } : {}),
		...(linkKind === "file" ||
		linkKind === "directory" ||
		linkKind === "other" ||
		linkKind === "missing"
			? { linkKind }
			: {}),
	};
}

/** The fallback folder's error as the hub sent it; nothing for a code this client does not know. */
function fallbackErrorOf(value: unknown): { fallbackError?: FallbackError } {
	const { path, code, detail } = (value ?? {}) as Record<string, unknown>;
	if (typeof path !== "string" || typeof code !== "string") return {};
	if (!Object.hasOwn(fallbackFolderMessages, code)) return {};
	return {
		fallbackError: {
			path,
			code: code as FallbackError["code"],
			...(typeof detail === "string" ? { detail } : {}),
		},
	};
}

/**
 * The entries of the folder `path` on the terminal's host, hidden ones too when `hidden`; without
 * a path, the folder the panel opens at when the terminal's own is unknown: its host's fallback
 * folder, its variables expanded there, else the home (#836).
 */
export async function listHostFiles(
	channelId: string,
	path: string | undefined,
	hidden: boolean,
): Promise<FilesAnswer<FileListingView>> {
	const language = useDisplayLanguageStore();
	const query = new URLSearchParams();
	if (path !== undefined) query.set("path", path);
	if (hidden) query.set("hidden", "1");
	const qs = query.toString();
	try {
		const response = await hubFetch(channelUrl(channelId, `/files${qs ? `?${qs}` : ""}`), {
			headers: { Authorization: `Bearer ${useAuthStore().token}` },
		});
		if (!response.ok) return refusal(response, language);
		const body = (await response.json()) as Record<string, unknown>;
		const entries = Array.isArray(body.entries)
			? body.entries
					.map((entry) => entryOf((entry ?? {}) as Record<string, unknown>))
					.filter((entry): entry is FileEntryView => entry !== null)
			: [];
		return {
			ok: true,
			value: {
				path: typeof body.path === "string" ? body.path : (path ?? ""),
				entries,
				truncated: typeof body.truncated === "number" ? body.truncated : 0,
				...(body.start === "fallback" || body.start === "home" ? { start: body.start } : {}),
				...(typeof body.fallback_problem === "string"
					? { fallbackProblem: body.fallback_problem }
					: {}),
				...fallbackErrorOf(body.fallback_error),
			},
		};
	} catch (error) {
		return unreachable(error, language);
	}
}

const TREE_KINDS: ReadonlySet<unknown> = new Set([
	"file",
	"directory",
	"link",
	"other",
	"unreadable",
]);

/**
 * The desktop's requests all end after 25 s, and a large folder takes longer: the shell has a
 * command of its own for this one, which ends with the hub's answer or with `signal`.
 */
async function treeByShell(hostId: string, path: string, signal: AbortSignal): Promise<Response> {
	const { invoke } = await tauriBridge();
	signal.throwIfAborted();
	const readId = crypto.randomUUID();
	const leave = () => void invoke("cancel_host_tree", { readId }).catch(() => undefined);
	signal.addEventListener("abort", leave, { once: true });
	try {
		// The status in two bytes, then the hub's answer as it came.
		const answer = (await invoke("read_host_tree", { hostId, path, readId })) as ArrayBuffer;
		return new Response(answer.slice(2), { status: new DataView(answer).getUint16(0) });
	} finally {
		signal.removeEventListener("abort", leave);
	}
}

/**
 * Everything the folder `path` of a host holds, hidden entries included, for a download (#840).
 * A large folder takes long, which the 25 s of other requests do not bound; `signal` ends it.
 */
export async function readHostTree(
	hostId: string,
	path: string,
	signal: AbortSignal,
): Promise<FilesAnswer<FolderTree>> {
	const language = useDisplayLanguageStore();
	try {
		const response = isTauriRuntime()
			? await treeByShell(hostId, path, signal)
			: await hubFetch(
					`${hubBaseUrl()}/api/hosts/${encodeURIComponent(hostId)}/files/tree?${new URLSearchParams({ path })}`,
					{ headers: { Authorization: `Bearer ${useAuthStore().token}` }, signal },
				);
		if (!response.ok) return refusal(response, language);
		const body = (await response.json()) as { entries?: unknown };
		if (!Array.isArray(body.entries)) return unreachable("no entries in the answer", language);
		const entries: TreeEntry[] = [];
		for (const raw of body.entries as Record<string, unknown>[]) {
			// An answer that cannot be read whole would be a download with files missing.
			if (typeof raw?.rel_path !== "string" || !TREE_KINDS.has(raw.kind)) {
				return unreachable("an entry of the answer cannot be read", language);
			}
			entries.push({
				relPath: raw.rel_path,
				kind: raw.kind as TreeEntry["kind"],
				size: typeof raw.size === "number" ? raw.size : null,
				...(typeof raw.code === "string" ? { code: raw.code } : {}),
			});
		}
		return { ok: true, value: { entries } };
	} catch (error) {
		return unreachable(error, language);
	}
}

/**
 * Create the folder `path` on the terminal's host. Only the window holding the terminal's write
 * lock may: the request names this window, as its socket's AUTH_OK did (`X-Lasterm-Client-Id`).
 */
export async function createHostFolder(
	channelId: string,
	path: string,
): Promise<FilesAnswer<{ path: string }>> {
	const auth = useAuthStore();
	const language = useDisplayLanguageStore();
	try {
		const response = await hubFetch(channelUrl(channelId, "/folders"), {
			method: "POST",
			headers: {
				Authorization: `Bearer ${auth.token}`,
				"Content-Type": "application/json",
				...(auth.clientId !== null ? { "X-Lasterm-Client-Id": auth.clientId } : {}),
			},
			body: JSON.stringify({ path }),
		});
		if (!response.ok) return refusal(response, language);
		const body = (await response.json()) as { path?: unknown };
		return { ok: true, value: { path: typeof body.path === "string" ? body.path : path } };
	} catch (error) {
		return unreachable(error, language);
	}
}
