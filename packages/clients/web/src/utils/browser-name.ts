/**
 * The name a browser gives itself when it pairs (#96), "Edge on Windows", from its user agent. It is
 * a help to tell the devices of the list apart, never a proof of anything. Null when either half is
 * not one of those below: another browser usually calls itself Chrome or Safari too, and says what
 * it is with a word of its own, so a word that is not known here means no name. One that adds no word
 * gets the name it borrows.
 */
import { type LocalizedMessage, message } from "../i18n/messages.js";

const NAME: LocalizedMessage = [
	"{browser} on {system}",
	"{browser} sur {system}",
	"{browser} en {system}",
	"{browser} unter {system}",
	"{browser} no {system}",
	"{system} 上的 {browser}",
	"{system} の {browser}",
];

/** By the word that gives the browser away; the first found names it, since Edge says "Chrome" too. */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
	[/^(?:Edg|EdgA|EdgiOS)$/, "Edge"],
	[/^OPR$/, "Opera"],
	[/^SamsungBrowser$/, "Samsung Internet"],
	[/^(?:Firefox|FxiOS)$/, "Firefox"],
	[/^(?:Chrome|CriOS)$/, "Chrome"],
	[/^Safari$/, "Safari"],
];

/** The words that name an engine or a version, in the browsers above. */
const PLAIN = /^(?:Mozilla|AppleWebKit|Gecko|Version|Mobile|Safari|Chrome)$/;

function browserOf(userAgent: string): string | null {
	const words = [...userAgent.replace(/\([^)]*\)/g, " ").matchAll(/([^\s/]+)(?:\/\S*)?/g)].map(
		(match) => match[1] ?? "",
	);
	const found = BROWSERS.find(([word]) => words.some((said) => word.test(said)));
	if (found === undefined) return null;
	const [word, name] = found;
	return words.every((said) => PLAIN.test(said) || word.test(said)) ? name : null;
}

function systemOf(userAgent: string, touchPoints: number): string | null {
	if (/\bWindows NT\b/.test(userAgent)) return "Windows";
	if (/\bAndroid\b/.test(userAgent)) return "Android";
	if (/\biPhone\b/.test(userAgent)) return "iPhone";
	if (/\biPad\b/.test(userAgent)) return "iPad";
	// An iPad asks for the sites of a computer, and says it is a Mac; no Mac has a touch screen.
	if (/\bMacintosh\b/.test(userAgent)) return touchPoints > 1 ? "iPad" : "macOS";
	if (/\bCrOS\b/.test(userAgent)) return "ChromeOS";
	if (/\bLinux\b/.test(userAgent)) return "Linux";
	return null;
}

export function browserName(
	locale: string,
	{ userAgent, maxTouchPoints }: Pick<Navigator, "userAgent" | "maxTouchPoints"> = navigator,
): string | null {
	const browser = browserOf(userAgent);
	const system = systemOf(userAgent, maxTouchPoints);
	return browser === null || system === null ? null : message(locale, NAME, { browser, system });
}
