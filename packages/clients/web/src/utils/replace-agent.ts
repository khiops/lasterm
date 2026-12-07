/**
 * Replacing the agent that serves a host, as the host dialog asks for it.
 *
 * An agent other Lasterm hubs also use refuses while they hold terminals
 * there, and says how many (#127). Ending those is a second decision, taken
 * by a person who has been told, so the refusal becomes a question and only a
 * yes sends the request again with `force`.
 */

import { hostConnectionMessages as copy } from "../i18n/host-connection-messages.js";
import { formatCount, isSingular, message } from "../i18n/messages.js";
import { uploadPreflightMessages } from "../i18n/upload-preflight-messages.js";
import { runtimeErrorText } from "./runtime-error.js";
import { type HostConnectionQuestion, transfersText } from "./host-connection.js";

/** What the hub answered, reduced to what this flow reads. */
export interface ReplaceAgentResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly body: {
		readonly message?: string;
		readonly error?: {
			readonly code?: string;
			readonly message?: string;
			readonly other_owner_channels?: number;
			readonly transfers?: number;
			/** How many of `transfers` are downloads (#840). */
			readonly downloads?: number;
		};
	};
}

/** What the person agreed to so far, as the request carries it. */
export interface ReplaceAgentConsent {
	readonly force: boolean;
	readonly stop_transfers: boolean;
}

export interface ReplaceAgentDeps {
	/** POST /api/hosts/:id/agent/replace with `{ force, stop_transfers }`. */
	readonly post: (consent: ReplaceAgentConsent) => Promise<ReplaceAgentResponse>;
	/** Ask the person; true only on an explicit yes. */
	readonly confirm: (question: string) => boolean | Promise<boolean>;
}

/** The question asked first, from the host menu: updating ends what the agent holds (#1185). */
export function replaceAgentQuestion(
	hostLabel: string,
	agent: { readonly running: string; readonly expected: string },
	locale = "en-US",
): HostConnectionQuestion {
	return {
		title: message(locale, copy.updateAsk, { host: hostLabel }),
		message: message(locale, copy.updateWarning, {
			host: hostLabel,
			running: agent.running,
			expected: agent.expected,
		}),
		confirmLabel: message(locale, copy.updateAgent),
	};
}

/** The question asked before ending terminals that other hubs opened. */
export function otherHubsQuestion(
	count: number | undefined,
	locale = "en-US",
	formatLocale = locale,
): string {
	if (count === undefined) return message(locale, copy.otherHubsUnknown);
	return message(locale, isSingular(locale, count) ? copy.otherHubOne : copy.otherHubsMany, {
		count: formatCount(formatLocale, count),
	});
}

/**
 * The question asked before interrupting the uploads to the host, and the
 * downloads from it, which `count` holds and `downloads` names apart (#840).
 */
export function transfersQuestion(
	count: number | undefined,
	downloads = 0,
	locale = "en-US",
	formatLocale = locale,
): string {
	if (count === undefined && downloads === 0) return message(locale, copy.replaceUnknownUploads);
	const transfers = transfersText(
		{ uploads: (count ?? downloads) - downloads, downloads },
		{ locale, formatLocale },
	);
	const place = message(locale, downloads > 0 ? copy.transfersOn : copy.uploadsTo, {
		transfers,
		host: message(locale, uploadPreflightMessages.thisHost),
	});
	return message(locale, copy.replaceTransfers, { transfers: place });
}

/** What a no to that question leaves running: the uploads, the downloads, or both (#840). */
function transfersDeclined(count: number | undefined, downloads: number, locale: string): string {
	if (downloads === 0) return message(locale, copy.declinedUploads);
	return message(
		locale,
		(count ?? downloads) > downloads ? copy.declinedTransfers : copy.declinedDownloads,
	);
}

/** Ask for the replacement, and for each wider one only after a yes. Resolves to what to show. */
export async function replaceAgentWithConsent(
	deps: ReplaceAgentDeps,
	locale = "en-US",
	formatLocale = locale,
): Promise<string> {
	let consent: ReplaceAgentConsent = { force: false, stop_transfers: false };
	while (true) {
		const answer = await deps.post(consent);
		if (answer.ok) return answer.body.message ?? message(locale, copy.agentStopped);
		const error = answer.body.error;
		let question: string;
		let declined: string;
		let next: ReplaceAgentConsent;
		if (answer.status === 409 && error?.code === "OTHER_HUBS_HOLD_CHANNELS" && !consent.force) {
			question = otherHubsQuestion(error.other_owner_channels, locale, formatLocale);
			declined = message(locale, copy.declinedHubs);
			next = { ...consent, force: true };
		} else if (
			answer.status === 409 &&
			error?.code === "TRANSFERS_WOULD_STOP" &&
			!consent.stop_transfers
		) {
			question = transfersQuestion(error.transfers, error.downloads, locale, formatLocale);
			declined = transfersDeclined(error.transfers, error.downloads ?? 0, locale);
			next = { ...consent, stop_transfers: true };
		} else {
			return runtimeErrorText(locale, {
				code: error?.code,
				detail: error?.message,
				status: answer.status,
			});
		}
		if (!(await deps.confirm(question))) return declined;
		consent = next;
	}
}
