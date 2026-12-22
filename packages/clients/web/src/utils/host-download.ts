import { downloadRename } from "@lasterm/shared";
import { dialogActions } from "../i18n/dialog-messages.js";
import { downloadErrorMessages as copy } from "../i18n/download-error-messages.js";
import { formatCount, message, sizeUnits } from "../i18n/messages.js";
import { transferErrorMessages } from "../i18n/transfer-error-messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useToastStore } from "../stores/toast.js";
import type { DesktopBridge } from "./desktop-uploads.js";
import { hubUnreachable } from "./hub-answer.js";
import { hubFetch } from "./hub-fetch.js";
import { hubBaseUrl } from "./hub-url.js";
import { isTauriRuntime } from "./tauri-runtime.js";

/**
 * Downloading one file of a terminal's host (#840, phase A). The desktop asks
 * where with its native dialog and writes the bytes itself; the page hears how
 * far it got and how it ended, in a toast. A browser hands an ordinary download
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
	readonly path: string;
	readonly name: string;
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

async function tauriBridge(): Promise<DesktopBridge> {
	const [{ invoke }, { listen }] = await Promise.all([
		import("@tauri-apps/api/core"),
		import("@tauri-apps/api/event"),
	]);
	return {
		invoke: (command, args) => invoke(command, args),
		listen: (event, handler) => listen(event, (e) => handler(e.payload)),
	};
}

function contentPath(channelId: string, query: string): string {
	return `/api/channels/${encodeURIComponent(channelId)}/files/content?${query}`;
}

/** "1.2 MB", "340 KB": a size as the progress line says it. */
function sizeText(bytes: number, locale: string): string {
	const [byteUnit, kiloUnit, megaUnit, gigaUnit] = sizeUnits(locale);
	if (bytes < 1024) return `${formatCount(locale, bytes)} ${byteUnit}`;
	if (bytes < 1024 * 1024) return `${formatCount(locale, Math.round(bytes / 1024))} ${kiloUnit}`;
	const fraction = new Intl.NumberFormat(locale, {
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	});
	const megabytes = bytes / (1024 * 1024);
	return megabytes < 1024
		? `${fraction.format(megabytes)} ${megaUnit}`
		: `${fraction.format(megabytes / 1024)} ${gigaUnit}`;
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

/** Start downloading `file`: the desktop's dialog and writer, or the browser's download manager. */
export async function downloadHostFile(
	file: DownloadFile,
	bridge?: () => Promise<DesktopBridge>,
): Promise<DownloadStart> {
	if (bridge !== undefined || isTauriRuntime())
		return downloadOnDesktop(file, bridge ?? tauriBridge);
	return downloadInBrowser(file);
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
	const anchor = document.createElement("a");
	anchor.href = `${hubBaseUrl()}${contentPath(file.channelId, `ticket=${encodeURIComponent(ticket)}`)}`;
	anchor.download = file.name;
	anchor.rel = "noopener";
	anchor.style.display = "none";
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	return { kind: "started" };
}

let nextDownload = 1;

async function downloadOnDesktop(
	file: DownloadFile,
	bridgeOf: () => Promise<DesktopBridge>,
): Promise<DownloadStart> {
	const language = useDisplayLanguageStore();
	if (file.hostId === null) {
		return failure(() => refusalText("HOST_NOT_CONNECTED", file.name, null, language.locale));
	}
	const name = file.windows ? downloadRename(file.name) : file.name;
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
						: `${progressTitle()} · ${sizeText(written, language.formatLocale)}`,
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
							? refusalText(
									code,
									target.name,
									typeof payload.error === "string" ? payload.error : null,
									language.locale,
								)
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
				host_id: file.hostId,
				path: file.path,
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
