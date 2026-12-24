import type { LastermTheme } from "@lasterm/shared";
import { contrastRatio, parseHex, readableText, TEXT_CONTRAST_AA } from "./colour.js";

/**
 * The window's colours, worked out from the few a theme gives (#1378).
 *
 * Three surfaces: the ground the window is made of, the cards on it (panes, the files panel) and
 * what floats over both (the palette). Each has one strong and one soft text colour that read on
 * every state the surface can show, so a theme, a user's own included, never has to be written for
 * these surfaces. A theme whose colours cannot reach that gets weaker washes first, then black or
 * white text.
 */

type Rgb = readonly [number, number, number];

/** How much of the text colour a surface takes when hovered, selected and pressed. */
const WASHES = [0.07, 0.12, 0.18] as const;
/** How much of the danger colour a destructive button has at rest, hovered and pressed. */
const DANGER_WASHES = [0.12, 0.18, 0.24] as const;
/** How far a main button's fill fades towards its surface when hovered and pressed. */
const MAIN_FADES = [0, 0.14, 0.26] as const;
/** How much of a host's colour its badge has at rest, and when hovered or selected. */
const HOST_TINTS = [0.2, 0.32] as const;

/** Above the thresholds of WCAG by what rounding a colour to 8 bits can take away. */
const MARGIN = 0.05;
const TEXT = TEXT_CONTRAST_AA + MARGIN;
const MARK = 3 + MARGIN;

const SOLID_HEX = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** `value` without its alpha when it is a hex colour, else undefined: an optional colour of a theme is not checked. */
export function optionalHex(value: unknown): string | undefined {
	return typeof value === "string" && SOLID_HEX.test(value) ? value.slice(0, 7) : undefined;
}

/** A required colour of a theme, without the alpha it may carry. */
export function solid(value: string): string {
	return optionalHex(value) ?? "#808080";
}

function rgb(hex: string): Rgb {
	return parseHex(hex) ?? [128, 128, 128];
}

function hex(colour: Rgb): string {
	return `#${colour.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

/** `share` of `over`, on `under`. */
function mix(over: string, under: string, share: number): string {
	const [a, b] = [rgb(over), rgb(under)];
	return hex([
		a[0] * share + b[0] * (1 - share),
		a[1] * share + b[1] * (1 - share),
		a[2] * share + b[2] * (1 - share),
	]);
}

function worst(text: string, grounds: readonly string[]): number {
	return Math.min(...grounds.map((ground) => contrastRatio(rgb(text), rgb(ground))));
}

/** `colour`, darkened or lightened by small steps until it reads on every one of `grounds`; else black or white, whichever reads best. */
function fit(colour: string, grounds: readonly string[], min: number): string {
	let candidate = colour;
	// A change made for one ground can undo another's: a few rounds settle it, or nothing does.
	for (let round = 0; round < 4; round++) {
		for (const ground of grounds) candidate = readableText(candidate, ground, min);
	}
	if (worst(candidate, grounds) >= min) return candidate;
	return worst("#000000", grounds) >= worst("#ffffff", grounds) ? "#000000" : "#ffffff";
}

/**
 * `grounds(strength)` and the texts fitted to them, at the greatest strength, from 1 down to 0,
 * where each text reads on all of them. At 0 the grounds are one colour, on which black or white
 * always reads.
 */
function strongest(
	grounds: (strength: number) => string[],
	colours: readonly string[],
): { strength: number; grounds: string[]; texts: string[] } {
	for (let tenths = 10; ; tenths--) {
		const strength = tenths / 10;
		const at = grounds(strength);
		const texts = colours.map((colour) => fit(colour, at, TEXT));
		if (tenths === 0 || texts.every((text) => worst(text, at) >= TEXT)) {
			return { strength, grounds: at, texts };
		}
	}
}

function wash(tint: string, share: number): string {
	const [r, g, b] = rgb(tint);
	return `rgba(${r}, ${g}, ${b}, ${Number(share.toFixed(3))})`;
}

/** The colours of one surface, by the end of their variable's name. */
function surface(ground: string, theme: LastermTheme): Record<string, string> {
	const fg = solid(theme.colors.foreground);
	const accent = solid(theme.ui.accent);
	const danger = optionalHex(theme.ui.badgeDanger) ?? solid(theme.ui.badge);
	const warning = optionalHex(theme.ui.badgeWarning) ?? solid(theme.colors.yellow);
	const success = optionalHex(theme.ui.badgeSuccess) ?? solid(theme.colors.green);

	const tint = fit(fg, [ground], TEXT);
	const states = strongest(
		(k) => [ground, ...WASHES.map((share) => mix(tint, ground, share * k))],
		[fg, mix(fg, ground, 0.8)],
	);
	const [text, soft] = states.texts as [string, string];
	const main = strongest(
		(k) => MAIN_FADES.map((share) => mix(text, ground, 1 - share * k)),
		[ground],
	);
	const destructive = strongest(
		(k) => [...states.grounds, ...DANGER_WASHES.map((share) => mix(danger, ground, share * k))],
		[danger],
	);
	const [hover, selected, pressed] = WASHES.map((share) => wash(tint, share * states.strength));
	const [dangerRest, dangerHover, dangerPressed] = DANGER_WASHES.map((share) =>
		wash(danger, share * destructive.strength),
	);
	return {
		"": ground,
		"-text": text,
		"-text-soft": soft,
		"-text-disabled": fit(mix(fg, ground, 0.45), [ground], MARK),
		"-hover": hover as string,
		"-selected": selected as string,
		"-pressed": pressed as string,
		"-line": mix(tint, ground, 0.09),
		"-mark": fit(accent, states.grounds, MARK),
		"-edge": fit(mix(fg, ground, 0.45), states.grounds, MARK),
		"-warning": fit(warning, states.grounds, TEXT),
		"-success": fit(success, states.grounds, TEXT),
		"-main": main.grounds[0] as string,
		"-main-hover": main.grounds[1] as string,
		"-main-pressed": main.grounds[2] as string,
		"-main-text": main.texts[0] as string,
		"-danger": destructive.texts[0] as string,
		"-danger-rest": dangerRest as string,
		"-danger-hover": dangerHover as string,
		"-danger-pressed": dangerPressed as string,
	};
}

/** The three surfaces of a theme. */
function groundsOf(theme: LastermTheme): { ground: string; card: string; float: string } {
	const card = solid(theme.colors.background);
	return {
		ground: solid(theme.ui.sidebar),
		card,
		float: theme.type === "dark" ? mix(solid(theme.colors.foreground), card, 0.06) : card,
	};
}

/**
 * The active pane's line lies between its card, under `tint` where the terminal takes one, and the
 * window's ground: seen on all of them, or on the card's alone where no colour is.
 */
export function activeLine(theme: LastermTheme, tint?: { color: string; share: number }): string {
	const { ground, card } = groundsOf(theme);
	const inside = tint === undefined ? [card] : [card, mix(solid(tint.color), card, tint.share)];
	const line = mix(solid(theme.ui.accent), card, 0.6);
	const everywhere = fit(line, [...inside, ground], MARK);
	return worst(everywhere, inside) >= MARK ? everywhere : fit(line, inside, MARK);
}

/** Every variable of the three surfaces, ready to set on the root element. */
export function surfaceVariables(theme: LastermTheme): Record<string, string> {
	const variables: Record<string, string> = {};
	const surfaces = groundsOf(theme);
	for (const [name, colour] of Object.entries(surfaces)) {
		for (const [end, value] of Object.entries(surface(colour, theme))) {
			variables[`--nt-${name}${end}`] = value;
		}
	}
	const { ground, card } = surfaces;
	variables["--nt-card-active-line"] = activeLine(theme);
	variables["--nt-ground-rgb"] = rgb(ground).join(", ");
	variables["--nt-card-rgb"] = rgb(card).join(", ");
	// The write dot, in a pane's header.
	variables["--nt-card-live"] = fit(solid(theme.colors.green), [card], MARK);
	variables["--nt-card-waiting"] = fit(solid(theme.colors.yellow), [card], MARK);
	return variables;
}

/** The colours of a host's badge: a tint of its own colour, and its initials readable on it. */
export function hostTint(
	colour: string,
	theme: LastermTheme,
): { rest: string; raised: string; text: string } {
	const { ground } = groundsOf(theme);
	const own = solid(colour);
	const badge = strongest(
		(k) => HOST_TINTS.map((share) => mix(own, ground, share * k)),
		[mix(own, solid(theme.colors.foreground), 0.45)],
	);
	return {
		rest: badge.grounds[0] as string,
		raised: badge.grounds[1] as string,
		text: badge.texts[0] as string,
	};
}
