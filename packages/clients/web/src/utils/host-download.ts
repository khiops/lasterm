import { downloadRename } from "@lasterm/shared";
import { dialogActions } from "../i18n/dialog-messages.js";
import { downloadErrorMessages as copy } from "../i18n/download-error-messages.js";
import { logsMessages } from "../i18n/logs-messages.js";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { transferErrorMessages } from "../i18n/transfer-error-messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useToastStore } from "../stores/toast.js";
import { downloadsEngine, shellRefusal } from "./desktop-downloads.js";
import { type DesktopBridge, tauriBridge } from "./desktop-uploads.js";
import { formatSize } from "./files-panel.js";
import { hubRefusal, hubUnreachable } from "./hub-answer.js";
import { hubFetch } from "./hub-fetch.js";
import { hubBaseUrl } from "./hub-url.js";
import { isTauriRuntime } from "./tauri-runtime.js";

/**
 * Downloading one file of a terminal's host (#840, phase A), or the logs of a
 * machine as one ZIP (#1339). The desktop asks where with its native dialog and
 * writes the bytes itself: a file as one of its downloads, with a row in
 * Transfers; logs followed in a toast. A browser hands an ordinary download
 * of a ticketed URL to its own download manager: the URL carries the ticket,
 * never the bearer.
 */

export const PICK_TARGET_COMMAND = "pick_download_target";
export const DOWNLOAD_COMMAND = "download_hub_file_to";
export const CANCEL_COMMAND = "cancel_hub_download";
export const REVEAL_COMMAND = "reveal_downloaded";
export const PROGRESS_EVENT = "download-progress";
export const ENDED_EVENT = "download-ended";

/** What a download needs of the file. */
export interface DownloadFile {
	readonly channelId: string;
	/** The terminal's host: the desktop fetches by host, so closing the terminal breaks nothing. */
	readonly hostId: string | null;
	/** What the host is called, for when it is no longer in Lasterm. */
	readonly hostLabel: string;
	readonly path: string;
	readonly name: string;
	/** Bytes; null when the host did not say. */
	readonly size: number | null;
	/** The browser's or desktop's system, for the default name the dialog shows. */
	readonly windows: boolean;
}

/** How a download went, said once it is known. */
export type DownloadStart =
	| { readonly kind: "started" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "failed"; readonly message: string };

function failure(text: () => string): Extract<DownloadStart, { kind: "failed" }> {
	return {
		kind: "failed",
		get message() {
			return text();
		},
	};
}

function contentPath(channelId: string, query: string): string {
	return `/api/channels/${encodeURIComponent(channelId)}/files/content?${query}`;
}

/**
 * What the hub's refusal of a download says to the person: a sentence of its
 * own for the codes a person meets most, otherwise the hub's own words.
 */
export function refusalText(
	code: string | null | undefined,
	name: string,
	hubMessage?: string | null,
	locale = "en-US",
): string {
	switch (code) {
		case "LINK_NOT_FOLLOWED":
			return message(locale, copy.link, { name });
		case "NOT_FOUND":
			return message(locale, copy.missing, { name });
		case "NOT_A_FILE":
			return message(locale, copy.notFile, { name });
		case "PERMISSION_DENIED":
			return message(locale, copy.denied, { name });
		case "HOST_NOT_CONNECTED":
			return message(locale, copy.offline, { name });
		default: {
			const summary = message(locale, copy.failed, { name });
			return hubMessage
				? message(locale, transferErrorMessages.remoteError, { summary, detail: hubMessage })
				: summary;
		}
	}
}

/**
 * What a refusal to give a machine's logs says (#1339), on its row and, for one
 * that comes after the save dialog, in the toast.
 */
export function logsRefusalText(code: string | null, locale = "en-US"): string {
	switch (code) {
		case "AGENT_TOO_OLD":
			return message(locale, logsMessages.agentTooOld);
		case "NO_LOGS":
			return message(locale, logsMessages.noLogs);
		case "HOST_NOT_CONNECTED":
			return message(locale, logsMessages.notConnected);
		default:
			return message(locale, logsMessages.unreadable);
	}
}

/**
 * Download the logs of a machine. The ticket is asked first, on the desktop too:
 * a refusal is then known before any dialog.
 */
export async function downloadMachineLogs(machineId: string): Promise<DownloadStart> {
	const language = useDisplayLanguageStore();
	const route = `${hubBaseUrl()}/api/logs/machines/${encodeURIComponent(machineId)}`;
	const refused = (code: string | null) => failure(() => logsRefusalText(code, language.locale));
	let ticket: string;
	let name: string;
	try {
		const response = await hubFetch(`${route}/ticket`, {
			method: "POST",
			headers: { Authorization: `Bearer ${useAuthStore().token ?? ""}` },
		});
		if (!response.ok) return refused((await hubRefusal(response)).code);
		({ ticket, name } = (await response.json()) as { ticket: string; name: string });
	} catch {
		return refused(null);
	}
	if (isTauriRuntime()) {
		return saveOnDesktop(
			name,
			{ machine_id: machineId },
			(code) => logsRefusalText(code, language.locale),
			tauriBridge,
		);
	}
	openInBrowser(`${route}/content?ticket=${encodeURIComponent(ticket)}`, name);
	return { kind: "started" };
}

/** Start downloading `file`: the desktop's dialog and engine, or the browser's download manager. */
export async function downloadHostFile(file: DownloadFile): Promise<DownloadStart> {
	return isTauriRuntime() ? downloadOnDesktop(file) : downloadInBrowser(file);
}

async function downloadInBrowser(file: DownloadFile): Promise<DownloadStart> {
	const auth = useAuthStore();
	const language = useDisplayLanguageStore();
	let ticket: string;
	try {
		const response = await hubFetch(
			`${hubBaseUrl()}/api/channels/${encodeURIComponent(file.channelId)}/files/content-ticket`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ path: file.path }),
			},
		);
		const body = (await response.json().catch(() => ({}))) as {
			ticket?: unknown;
			error?: { code?: unknown; message?: unknown };
		};
		if (!response.ok || typeof body.ticket !== "string") {
			const code = typeof body.error?.code === "string" ? body.error.code : null;
			const said = typeof body.error?.message === "string" ? body.error.message : null;
			return failure(() => refusalText(code, file.name, said, language.locale));
		}
		ticket = body.ticket;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return failure(() => hubUnreachable(detail, language.locale));
	}
	openInBrowser(
		`${hubBaseUrl()}${contentPath(file.channelId, `ticket=${encodeURIComponent(ticket)}`)}`,
		file.name,
	);
	return { kind: "started" };
}

/** Hand a ticketed URL to the browser's own downloads. */
export function openInBrowser(url: string, name: string): void {
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = name;
	anchor.rel = "noopener";
	anchor.style.display = "none";
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
}

/** The save dialog asks where, and about a name that is taken; the shell's engine does the rest. */
async function downloadOnDesktop(file: DownloadFile): Promise<DownloadStart> {
	const language = useDisplayLanguageStore();
	const { hostId } = file;
	if (hostId === null) {
		return failure(() => refusalText("HOST_NOT_CONNECTED", file.name, null, language.locale));
	}
	const refused = (key: LocalizedMessage, error: unknown) =>
		failure(() => message(language.locale, key, { detail: shellRefusal(error).text }));
	const engine = downloadsEngine();
	let chosen: Awaited<ReturnType<typeof engine.chooseFile>>;
	try {
		chosen = await engine.chooseFile(file.windows ? downloadRename(file.name) : file.name);
	} catch (error) {
		return refused(copy.saveDialog, error);
	}
	if (chosen === null) return { kind: "cancelled" };
	try {
		await engine.start({
			folderId: chosen.folder.id,
			countId: null,
			hostId,
			hostLabel: file.hostLabel,
			channelId: file.channelId,
			label: chosen.name,
			items: [{ source: file.path, path: chosen.name, kind: "file", size: file.size }],
			existing: null,
		});
	} catch (error) {
		return refused(copy.start, error);
	}
	return { kind: "started" };
}

let nextDownload = 1;

/**
 * Ask where to save `name`, have the shell fetch `wanted` there, and follow it in
 * a toast. `refusal` words a refusal that comes once the dialog closed.
 */
async function saveOnDesktop(
	name: string,
	wanted: { machine_id: string },
	refusal: (code: string) => string,
	bridgeOf: () => Promise<DesktopBridge>,
): Promise<DownloadStart> {
	const language = useDisplayLanguageStore();
	let bridge: DesktopBridge;
	let target: { outcome: "cancelled" } | { outcome: "chosen"; root_id: string; name: string };
	try {
		bridge = await bridgeOf();
		target = (await bridge.invoke(PICK_TARGET_COMMAND, { name })) as typeof target;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return failure(() => message(language.locale, copy.saveDialog, { detail }));
	}
	if (target.outcome !== "chosen") return { kind: "cancelled" };
	const downloadId = `d${Date.now().toString(36)}${nextDownload++}`;
	const itemId = "1";
	const toasts = useToastStore();
	let cancelled = false;
	const cancel = () => {
		cancelled = true;
		void bridge.invoke(CANCEL_COMMAND, { downloadId, itemId }).catch(() => {});
	};
	const progressTitle = () => message(language.locale, copy.downloading, { name: target.name });
	const toast = toasts.show("info", progressTitle, null, {
		label: () => message(language.locale, dialogActions.cancel),
		run: cancel,
	});
	const mine = (payload: unknown): payload is Record<string, unknown> =>
		(payload as { download_id?: unknown } | null)?.download_id === downloadId &&
		(payload as { item_id?: unknown } | null)?.item_id === itemId;
	const unlisten: Array<() => void> = [];
	const stop = () => {
		for (const off of unlisten.splice(0)) off();
	};
	try {
		unlisten.push(
			await bridge.listen(PROGRESS_EVENT, (payload) => {
				if (!mine(payload)) return;
				const written = Number(payload.written);
				const total = typeof payload.total === "number" ? payload.total : null;
				toasts.update(toast, () =>
					total !== null && total > 0
						? `${progressTitle()} · ${formatCount(language.formatLocale, Math.floor((written / total) * 100))} %`
						: `${progressTitle()} · ${formatSize(written, language.formatLocale)}`,
				);
			}),
		);
		unlisten.push(
			await bridge.listen(ENDED_EVENT, (payload) => {
				if (!mine(payload)) return;
				stop();
				toasts.dismiss(toast);
				if (payload.outcome === "done") {
					const saved = typeof payload.final_name === "string" ? payload.final_name : target.name;
					const partial = payload.kept_partial;
					const savedText = () =>
						typeof partial === "string"
							? message(language.locale, copy.savedWithPartial, {
									name: saved,
									partial,
								})
							: message(language.locale, copy.saved, { name: saved });
					toasts.show("info", savedText, 8000, {
						label: () => message(language.locale, copy.reveal),
						run: () => {
							void bridge
								.invoke(REVEAL_COMMAND, { rootId: target.root_id, relPath: saved })
								.catch(() => {});
						},
					});
				} else if (payload.outcome === "failed") {
					const code = typeof payload.code === "string" ? payload.code : null;
					const text =
						code !== null
							? refusal(code)
							: typeof payload.error === "string"
								? payload.error
								: refusalText(null, target.name, null, language.locale);
					toasts.show("error", text, 10000);
				}
			}),
		);
	} catch (error) {
		// Without its events the download could not be followed: none is started.
		stop();
		toasts.dismiss(toast);
		const detail = error instanceof Error ? error.message : String(error);
		return failure(() => message(language.locale, copy.start, { detail }));
	}
	if (cancelled) {
		stop();
		toasts.dismiss(toast);
		return { kind: "cancelled" };
	}
	const port = Number(new URL(hubBaseUrl(), window.location.href).port || 443);
	try {
		await bridge.invoke(DOWNLOAD_COMMAND, {
			request: {
				download_id: downloadId,
				item_id: itemId,
				root_id: target.root_id,
				rel_path: target.name,
				...wanted,
				port,
			},
		});
	} catch (error) {
		stop();
		toasts.dismiss(toast);
		const detail = error instanceof Error ? error.message : String(error);
		return failure(() => message(language.locale, copy.start, { detail }));
	}
	// A Cancel before the shell held the job found nothing to stop: ask again now.
	if (cancelled) cancel();
	return { kind: "started" };
}
