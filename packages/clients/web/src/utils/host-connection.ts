/**
 * A host's Reconnect and Disconnect, as its menu asks for them (#648).
 *
 * Closing a connection ends the terminals it runs, and stops the uploads and
 * downloads it carries (#833, #840). The hub says so, and how many, and does
 * nothing; the question goes to the person, and only a yes sends the request
 * again with `force`. A host whose daemon keeps its terminals, with nothing
 * being transferred, is never asked about: nothing ends.
 */

import { ErrorCode } from "@lasterm/shared";
import { hostConnectionMessages as copy } from "../i18n/host-connection-messages.js";
import { hostPickerMessages } from "../i18n/host-picker-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import type { HostConnectionAnswer } from "../stores/hosts.js";
import { runtimeErrorText } from "./runtime-error.js";

/** The two gestures that close a connection. */
export type HostConnectionAction = "reconnect" | "disconnect";

/** What the confirmation shows. */
export interface HostConnectionQuestion {
	readonly title: string;
	readonly message: string;
	readonly confirmLabel: string;
}

/** The uploads to a host and the downloads from it that would stop (#840). */
export interface StoppingTransfers {
	readonly uploads: number;
	readonly downloads: number;
}

export interface HostConnectionDeps {
	/** POST the action, with `force` or without. */
	readonly post: (force: boolean) => Promise<HostConnectionAnswer>;
	/** Ask the person; true only on an explicit yes. */
	readonly confirm: (question: HostConnectionQuestion) => boolean | Promise<boolean>;
}

export interface DisplayFormat {
	locale: string;
	formatLocale: string;
}

const english: DisplayFormat = { locale: "en-US", formatLocale: "en-US" };

/** How it went: done, declined at the question, or refused, with the hub's reason. */
export type HostConnectionResult =
	| { readonly kind: "done" }
	| { readonly kind: "declined" }
	| { readonly kind: "failed"; readonly message: string };

/** "1 terminal", "3 terminals". */
function counted(
	count: number,
	one: LocalizedMessage,
	other: LocalizedMessage,
	display: DisplayFormat,
): string {
	return message(display.locale, isSingular(display.locale, count) ? one : other, {
		count: formatCount(display.formatLocale, count),
	});
}

/** "1 upload", "2 downloads", "1 upload and 2 downloads" (#840). */
export function transfersText(
	{ uploads, downloads }: StoppingTransfers,
	display = english,
): string {
	const sending = counted(uploads, copy.oneUpload, copy.otherUploads, display);
	if (downloads === 0) return sending;
	const receiving = counted(downloads, copy.oneDownload, copy.otherDownloads, display);
	return uploads > 0
		? message(display.locale, copy.transferPair, { uploads: sending, downloads: receiving })
		: receiving;
}

/** "2 uploads to pi", "1 download on pi", "1 upload and 1 download on pi", as the hub says them. */
function transfersAt(transfers: StoppingTransfers, host: string, display: DisplayFormat): string {
	return message(display.locale, transfers.downloads > 0 ? copy.transfersOn : copy.uploadsTo, {
		transfers: transfersText(transfers, display),
		host,
	});
}

/**
 * The question asked before closing a connection that ends `count` terminals,
 * and stops `transfers` with them when any.
 */
export function terminalsEndQuestion(
	action: HostConnectionAction,
	hostLabel: string,
	count: number,
	transfers?: StoppingTransfers,
	display = english,
): HostConnectionQuestion {
	const locale = display.locale;
	const terminals = counted(
		count,
		hostPickerMessages.terminalCountOne,
		hostPickerMessages.terminalCountOther,
		display,
	);
	return {
		title: message(locale, action === "reconnect" ? copy.reconnectAsk : copy.disconnectAsk, {
			host: hostLabel,
		}),
		message:
			transfers === undefined
				? message(locale, copy.endTerminals, { terminals, host: hostLabel })
				: message(locale, copy.endWithTransfers, {
						terminals,
						host: hostLabel,
						transfers: transfersAt(transfers, message(locale, copy.itsHost), display),
					}),
		confirmLabel: message(locale, copy[action]),
	};
}

/** The question asked before closing a connection that stops transfers and ends no terminal (#840). */
function transfersStopQuestion(
	action: HostConnectionAction,
	hostLabel: string,
	transfers: StoppingTransfers,
	display: DisplayFormat,
): HostConnectionQuestion {
	const locale = display.locale;
	return {
		title: message(locale, action === "reconnect" ? copy.reconnectAsk : copy.disconnectAsk, {
			host: hostLabel,
		}),
		message: message(locale, copy.stopTransfers, {
			transfers: transfersAt(transfers, hostLabel, display),
		}),
		confirmLabel: message(locale, copy[action]),
	};
}

/** What a refusal counts as transferring: the hub's `transfers` holds its `downloads`. */
function stoppingTransfers(refusal: {
	readonly transfers?: number;
	readonly downloads?: number;
}): StoppingTransfers | undefined {
	if (refusal.transfers === undefined) return undefined;
	const downloads = refusal.downloads ?? 0;
	return { uploads: refusal.transfers - downloads, downloads };
}

/** The hub's reason for refusing, as a sentence to show. */
export function hostConnectionFailure(answer: HostConnectionAnswer, locale = "en-US"): string {
	return runtimeErrorText(locale, {
		code: answer.body.error?.code,
		detail: answer.body.error?.message,
		status: answer.status,
	});
}

/** Ask for the action, and for its forced form only after a yes. */
export async function closeConnectionWithConsent(
	action: HostConnectionAction,
	hostLabel: string,
	deps: HostConnectionDeps,
	display = english,
): Promise<HostConnectionResult> {
	const first = await deps.post(false);
	if (first.ok) return { kind: "done" };
	const refusal = first.body.error;
	let question: HostConnectionQuestion;
	if (first.status === 409 && refusal?.code === ErrorCode.TERMINALS_WOULD_END) {
		question = terminalsEndQuestion(
			action,
			hostLabel,
			refusal.terminals ?? 0,
			stoppingTransfers(refusal),
			display,
		);
	} else if (first.status === 409 && refusal?.code === ErrorCode.TRANSFERS_WOULD_STOP) {
		question = transfersStopQuestion(
			action,
			hostLabel,
			stoppingTransfers(refusal) ?? { uploads: 0, downloads: 0 },
			display,
		);
	} else {
		return { kind: "failed", message: hostConnectionFailure(first, display.locale) };
	}
	if (!(await deps.confirm(question))) return { kind: "declined" };
	const forced = await deps.post(true);
	return forced.ok
		? { kind: "done" }
		: { kind: "failed", message: hostConnectionFailure(forced, display.locale) };
}
