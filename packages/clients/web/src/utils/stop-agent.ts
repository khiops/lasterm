import type { StopKeepingAgentResponse } from "@lasterm/shared";
import { formatCount, isSingular, message } from "../i18n/messages.js";
import { stopAgentMessages as copy } from "../i18n/stop-agent-messages.js";
import type { StopKeepingAgentAnswer, StopKeepingAgentBody } from "../stores/hosts.js";
import {
	type DisplayFormat,
	type HostConnectionQuestion,
	transfersText,
} from "./host-connection.js";
import { runtimeErrorText } from "./runtime-error.js";

export interface StopAgentDeps {
	readonly post: (body: StopKeepingAgentBody) => Promise<StopKeepingAgentAnswer>;
	readonly confirm: (question: HostConnectionQuestion) => boolean | Promise<boolean>;
}

export type StopAgentResult =
	| { readonly kind: "done"; readonly outcome: StopKeepingAgentResponse }
	| { readonly kind: "declined" }
	| { readonly kind: "failed"; readonly message: string };

/** "4 uploads to this host stop.", or with downloads "1 upload and 1 download on this host stop." (#840). */
function transfersStopMessage(
	transfers: number | undefined,
	downloads: number | undefined,
	display: DisplayFormat,
): string {
	const receiving = downloads ?? 0;
	if (receiving === 0 && transfers === undefined) {
		return message(display.locale, copy.unknownUploads);
	}
	const uploads = (transfers ?? receiving) - receiving;
	return message(display.locale, receiving === 0 ? copy.uploads : copy.transfers, {
		transfers: transfersText({ uploads, downloads: receiving }, display),
	});
}

export async function stopAgentWithConsent(
	hostLabel: string,
	deps: StopAgentDeps,
	display: DisplayFormat = { locale: "en-US", formatLocale: "en-US" },
): Promise<StopAgentResult> {
	let body: StopKeepingAgentBody = {};
	while (true) {
		const answer = await deps.post(body);
		if (answer.ok && answer.body.host && answer.body.outcome) {
			return {
				kind: "done",
				outcome: { ...answer.body, host: answer.body.host, outcome: answer.body.outcome },
			};
		}
		const error = answer.body.error;
		const { locale, formatLocale } = display;
		let warning: string;
		let consent: StopKeepingAgentBody;
		if (answer.status === 409 && error?.code === "TERMINALS_WOULD_END" && !body.end_terminals) {
			const count = error.terminals ?? 0;
			warning = message(locale, isSingular(locale, count) ? copy.terminalOne : copy.terminals, {
				count: formatCount(formatLocale, count),
			});
			consent = { end_terminals: true };
		} else if (
			answer.status === 409 &&
			error?.code === "TRANSFERS_WOULD_STOP" &&
			!body.stop_transfers
		) {
			warning = transfersStopMessage(error.transfers, error.downloads, display);
			consent = { stop_transfers: true };
		} else if (answer.status === 409 && error?.code === "OTHER_HUBS_HOLD_CHANNELS" && !body.force) {
			const count = error.other_owner_channels;
			warning =
				count === undefined
					? message(locale, copy.unknownOtherTerminals)
					: message(locale, isSingular(locale, count) ? copy.otherTerminal : copy.otherTerminals, {
							count: formatCount(formatLocale, count),
						});
			consent = { force: true };
		} else {
			return {
				kind: "failed",
				message: runtimeErrorText(locale, {
					code: error?.code,
					detail: error?.message,
					status: answer.status,
				}),
			};
		}
		if (
			!(await deps.confirm({
				title: message(locale, copy.title, { host: hostLabel }),
				message: warning,
				confirmLabel: message(locale, copy.confirm),
			}))
		) {
			return { kind: "declined" };
		}
		body = { ...body, ...consent };
	}
}
