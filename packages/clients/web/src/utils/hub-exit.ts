/**
 * What the desktop window says when the hub it was using has died (#143).
 * Local terminals live in the agent, not the hub, so they survive it and a
 * new hub reattaches them; the message says so rather than leaving the
 * terminals on "Reconnecting" for ever.
 */
export function hubExitMessage(code: number | null, locale = "en-US"): string {
	return code === null
		? message(locale, hubExitMessages.stopped)
		: message(locale, hubExitMessages.withCode, { code });
}

import { hubExitMessages } from "../i18n/hub-exit-messages.js";
import { message } from "../i18n/messages.js";
