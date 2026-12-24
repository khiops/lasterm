/**
 * Several files and folders of a host as one `.zip`, in a browser (#840): the hub takes the plan
 * the card showed and gives a ticket, and the browser downloads the archive by itself. Lasterm
 * holds nothing of that download.
 */
import { withSuffix } from "@lasterm/shared";
import { downloadCardMessages } from "../i18n/download-card-messages.js";
import { message } from "../i18n/messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { type DownloadPlan, heldName } from "./download-plan.js";
import { breadcrumbOf, type FileEntryView, type PathStyle } from "./files-panel.js";
import { type DownloadStart, openInBrowser, refusalText } from "./host-download.js";
import { hubRefusal, hubUnreachable } from "./hub-answer.js";
import { hubFetch } from "./hub-fetch.js";
import { hubBaseUrl } from "./hub-url.js";

/** The largest plan the hub takes; past it, it may cut the connection instead of answering. */
export const MAX_PLAN_BYTES = 64 * 1024 * 1024;

/** The archive's own name: its folder's, the folder shown when several entries are in it, or the host's. */
export function archiveName(asked: {
	readonly dir: string;
	readonly style: PathStyle;
	readonly hostLabel: string;
	readonly entries: readonly FileEntryView[];
	readonly windows: boolean;
}): string {
	const [only, ...others] = asked.entries;
	// The first crumb is the host's root, and the second a drive's or a share's on Windows.
	const above = breadcrumbOf(asked.dir, asked.style).slice(asked.style === "windows" ? 2 : 1);
	const name =
		only?.kind === "directory" && others.length === 0
			? only.name
			: (above.at(-1)?.label ?? asked.hostLabel);
	const held = heldName(`${name.replaceAll("/", "_")}.zip`, { windows: asked.windows, top: true });
	return withSuffix(held, "");
}

/** Ask the ticket of `plan`, then hand the archive to the browser's own downloads. */
export async function downloadArchive(
	hostId: string,
	name: string,
	plan: DownloadPlan,
): Promise<DownloadStart> {
	const language = useDisplayLanguageStore();
	const failed = (text: () => string): DownloadStart => ({
		kind: "failed",
		get message() {
			return text();
		},
	});
	const tooLarge = () => message(language.locale, downloadCardMessages.archiveTooLarge);
	// Never shorter as JSON: past this, the text itself may be more than the browser can make.
	let length = 0;
	for (const { source, path } of plan.items) length += source.length + path.length;
	for (const { source } of plan.leftOut) length += source.length;
	if (length > MAX_PLAN_BYTES) return failed(tooLarge);
	const body = new TextEncoder().encode(
		JSON.stringify({
			name,
			entries: plan.items.map(({ source, path, kind }) => ({
				source,
				dest: path,
				kind: kind === "folder" ? "directory" : "file",
			})),
			skipped: plan.leftOut,
		}),
	);
	if (body.length > MAX_PLAN_BYTES) return failed(tooLarge);
	const route = `${hubBaseUrl()}/api/hosts/${encodeURIComponent(hostId)}/files/archive`;
	let ticket: string;
	try {
		const response = await hubFetch(`${route}-ticket`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${useAuthStore().token ?? ""}`,
				"Content-Type": "application/json",
			},
			body,
		});
		if (!response.ok) {
			const { code, message: said } = await hubRefusal(response);
			if (code === "TOO_MANY_ARCHIVES") {
				return failed(() => message(language.locale, downloadCardMessages.archivesFull));
			}
			if (code === "PLAN_TOO_LARGE" || code === "TOO_MANY_ITEMS") return failed(tooLarge);
			return failed(() => refusalText(code, name, said, language.locale));
		}
		const given = ((await response.json()) as { ticket?: unknown } | null)?.ticket;
		if (typeof given !== "string" || given === "") {
			return failed(() => refusalText(null, name, null, language.locale));
		}
		ticket = given;
	} catch (error) {
		return failed(() => hubUnreachable(error, language.locale));
	}
	openInBrowser(`${route}?ticket=${encodeURIComponent(ticket)}`, name);
	return { kind: "started" };
}
