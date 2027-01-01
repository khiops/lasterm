/**
 * A chord, as data. Each modifier is either held or not held: no other modifier may be. Only a
 * chord matched on its character may leave Shift to what typing it takes (`shiftAsTyped`).
 */
export interface Chord {
	/** Ctrl, or Cmd, which stands in for it as it always has for the palette. */
	readonly ctrl: boolean;
	readonly alt: boolean;
	readonly shift: boolean;
	/** The key as it is shown, and as `ev.key` names it, in either case, unless `code` is set. */
	readonly key: string;
	/**
	 * The physical key (`ev.code`), for a key whose character depends on the layout or on Shift,
	 * or whose name is not what its cap shows (an arrow). When set, it alone decides the match:
	 * `key` is only how the chord is shown.
	 */
	readonly code?: string;
	/**
	 * For a chord matched on its character: Shift is whatever typing that character takes, and is
	 * not looked at. `/` is Shift+: on AZERTY and Shift+7 on QWERTZ; on US it is unshifted, and
	 * Shift makes it `?`, another character, so no other chord can match instead. `shift` stays
	 * false: the chord is shown without it.
	 */
	readonly shiftAsTyped?: true;
}

/** The tabs Ctrl+Alt+digit goes to: the ninth is the last one, however many there are. */
export const TAB_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export type TabNumber = (typeof TAB_NUMBERS)[number];

/** The actions a shortcut runs. An id names the action, never the keys, and does not change. */
export type AppActionId =
	| "palette.open"
	| "settings.open"
	| "help.shortcuts"
	| "tab.new"
	| "tab.next"
	| "tab.previous"
	| `tab.goTo${TabNumber}`
	| "pane.splitRight"
	| "pane.splitDown"
	| "pane.close"
	| "pane.focusLeft"
	| "pane.focusRight"
	| "pane.focusUp"
	| "pane.focusDown"
	| "pane.resizeLeft"
	| "pane.resizeRight"
	| "pane.resizeUp"
	| "pane.resizeDown"
	| "zone.next"
	| "zone.previous"
	| "files.toggle"
	| "panels.toggle";

const CTRL_ALT = { ctrl: true, alt: true, shift: false } as const;
const ALT = { ctrl: false, alt: true, shift: false } as const;
const ALT_SHIFT = { ctrl: false, alt: true, shift: true } as const;

/** Each action's chord. */
export const APP_SHORTCUTS: Readonly<Record<AppActionId, Chord>> = {
	"palette.open": { ctrl: true, alt: false, shift: true, key: "P" },
	// Opens and closes Settings, as in Windows Terminal and VS Code. Matched on the character:
	// the comma is unshifted on US, AZERTY and QWERTZ alike, on whichever key it sits.
	"settings.open": { ctrl: true, alt: false, shift: false, key: "," },
	// The keyboard shortcuts overlay (#639), matched on the character as the comma is, with the
	// Shift that typing it takes: / is Shift+: on AZERTY, so Ctrl+Shift+: there, and Shift+7 on
	// QWERTZ; the numeric keypad's / on every layout. Taken from the shell, whose Ctrl+/ is
	// readline's undo, as Ctrl+- still is.
	"help.shortcuts": { ctrl: true, alt: false, shift: false, key: "/", shiftAsTyped: true },
	"tab.new": { ctrl: true, alt: false, shift: true, key: "T" },
	// A browser tab keeps these two for itself; the desktop app gets them.
	"tab.next": { ctrl: true, alt: false, shift: false, key: "Tab" },
	"tab.previous": { ctrl: true, alt: false, shift: true, key: "Tab" },
	// The digit row, whatever the layout prints on it: on AZERTY the 1 key types &.
	"tab.goTo1": { ...CTRL_ALT, key: "1", code: "Digit1" },
	"tab.goTo2": { ...CTRL_ALT, key: "2", code: "Digit2" },
	"tab.goTo3": { ...CTRL_ALT, key: "3", code: "Digit3" },
	"tab.goTo4": { ...CTRL_ALT, key: "4", code: "Digit4" },
	"tab.goTo5": { ...CTRL_ALT, key: "5", code: "Digit5" },
	"tab.goTo6": { ...CTRL_ALT, key: "6", code: "Digit6" },
	"tab.goTo7": { ...CTRL_ALT, key: "7", code: "Digit7" },
	"tab.goTo8": { ...CTRL_ALT, key: "8", code: "Digit8" },
	"tab.goTo9": { ...CTRL_ALT, key: "9", code: "Digit9" },
	// Matched on the physical key, not on `ev.key`: with Shift held, a US layout reports "+" and
	// "_", and AZERTY or QWERTZ put = and - on other keys, or behind Shift. The chords are the two
	// keys right of 0, where a US keyboard has - and =, whatever the layout prints on them: on
	// AZERTY, split down is Alt+Shift+).
	"pane.splitRight": { ...ALT_SHIFT, key: "=", code: "Equal" },
	"pane.splitDown": { ...ALT_SHIFT, key: "-", code: "Minus" },
	// The focused pane; a tab closes with its last one.
	"pane.close": { ctrl: true, alt: false, shift: true, key: "W" },
	// The arrow keys themselves: the numeric keypad's, with Num Lock off, are left alone.
	"pane.focusLeft": { ...ALT, key: "←", code: "ArrowLeft" },
	"pane.focusRight": { ...ALT, key: "→", code: "ArrowRight" },
	"pane.focusUp": { ...ALT, key: "↑", code: "ArrowUp" },
	"pane.focusDown": { ...ALT, key: "↓", code: "ArrowDown" },
	"pane.resizeLeft": { ...ALT_SHIFT, key: "←", code: "ArrowLeft" },
	"pane.resizeRight": { ...ALT_SHIFT, key: "→", code: "ArrowRight" },
	"pane.resizeUp": { ...ALT_SHIFT, key: "↑", code: "ArrowUp" },
	"pane.resizeDown": { ...ALT_SHIFT, key: "↓", code: "ArrowDown" },
	// Between the host rail, the terminal list, the tab bar and the pane, from anywhere; F6 alone
	// does it only outside a terminal (OUTSIDE_TERMINAL_SHORTCUTS).
	"zone.next": { ctrl: true, alt: false, shift: false, key: "F6" },
	"zone.previous": { ctrl: true, alt: false, shift: true, key: "F6" },
	// The files panel beside the panes (#836), the chord of an editor's file explorer. It opens
	// the panel with the keyboard in it, and closes it back to the pane. Windows Terminal leaves
	// it free, and a shell loses nothing Ctrl+E (end of line) does not give it.
	"files.toggle": { ctrl: true, alt: false, shift: true, key: "E" },
	// The host rail and the terminal list together (#1560). An editor's Ctrl+B, with Shift: Ctrl+B
	// is the shell's own.
	"panels.toggle": { ctrl: true, alt: false, shift: true, key: "B" },
};

const PHYSICAL_KEYS: Readonly<Record<string, { key: string; code: string }>> = {
	left: { key: "←", code: "ArrowLeft" },
	right: { key: "→", code: "ArrowRight" },
	up: { key: "↑", code: "ArrowUp" },
	down: { key: "↓", code: "ArrowDown" },
	"=": { key: "=", code: "Equal" },
	"-": { key: "-", code: "Minus" },
	"\\": { key: "\\", code: "Backslash" },
};

export type ShortcutOverrides = Partial<Record<AppActionId, string>>;
export interface ShortcutSnapshot {
	overrides: ShortcutOverrides;
	diagnostic: string | null;
}

type ChordResult =
	| { chord: Chord; value: string }
	| { error: "invalid" | "reserved"; value?: string };
export type ShortcutIssue =
	| { kind: "table" }
	| { kind: "action" }
	| { kind: "invalid" | "reserved"; id: AppActionId }
	| { kind: "conflict"; id: AppActionId; other: AppActionId };

export function isAppActionId(id: string): id is AppActionId {
	return Object.hasOwn(APP_SHORTCUTS, id);
}

export function parseShortcut(input: string): ChordResult {
	const tokens = input.toLowerCase().split("+");
	const key = tokens.pop();
	const modifiers = new Set(tokens);
	const ctrl = modifiers.has("ctrl");
	const alt = modifiers.has("alt");
	const shift = modifiers.has("shift");
	if (
		!key ||
		(!ctrl && !alt) ||
		modifiers.size !== tokens.length ||
		tokens.some((token) => !["ctrl", "alt", "shift"].includes(token)) ||
		(key === "/" && shift)
	)
		return { error: "invalid" };

	const physical = Object.hasOwn(PHYSICAL_KEYS, key) ? PHYSICAL_KEYS[key] : undefined;
	const modifiersOfChord = { ctrl, alt, shift };
	let chord: Chord;
	if (physical) chord = { ...modifiersOfChord, ...physical };
	else if (/^[0-9]$/.test(key)) chord = { ...modifiersOfChord, key, code: `Digit${key}` };
	else if (key === "/") chord = { ...modifiersOfChord, key, shiftAsTyped: true };
	else if (/^(?:[a-z,]|f[1-9]|f1[0-2]|tab|space)$/.test(key)) {
		chord = {
			...modifiersOfChord,
			key:
				key.length === 1 || key.startsWith("f")
					? key.toUpperCase()
					: key[0]?.toUpperCase() + key.slice(1),
		};
	} else
		return { error: ["escape", "enter", "contextmenu"].includes(key) ? "reserved" : "invalid" };

	if (
		(ctrl && (key === "v" || key === "c")) ||
		(ctrl && !alt && !shift && ["a", "d", "l", "r", "z"].includes(key)) ||
		(ctrl && shift && (key === "f" || /^[1-9]$/.test(key))) ||
		(alt && ["c", "r", "w"].includes(key))
	)
		return { error: "reserved", value: shortcutValue(chord) };
	return { chord, value: shortcutValue(chord) };
}

export function shortcutValue(chord: Chord): string {
	const key =
		Object.entries(PHYSICAL_KEYS).find(([, physical]) => physical.code === chord.code)?.[0] ??
		chord.key.toLowerCase();
	return [
		...(chord.ctrl ? ["ctrl"] : []),
		...(chord.alt ? ["alt"] : []),
		...(chord.shift ? ["shift"] : []),
		key,
	].join("+");
}

export function effectiveShortcut(overrides: ShortcutOverrides, id: AppActionId): Chord | null {
	const value = overrides[id];
	if (value === undefined) return APP_SHORTCUTS[id];
	if (value === "none") return null;
	const parsed = parseShortcut(value);
	return "chord" in parsed ? parsed.chord : APP_SHORTCUTS[id];
}

export function validateShortcutOverrides(
	input: unknown,
): { overrides: ShortcutOverrides } | { issue: ShortcutIssue } {
	if (
		typeof input !== "object" ||
		input === null ||
		Array.isArray(input) ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
	) {
		return { issue: { kind: "table" } };
	}
	const overrides: ShortcutOverrides = {};
	for (const [id, value] of Object.entries(input)) {
		if (!isAppActionId(id)) return { issue: { kind: "action" } };
		if (typeof value !== "string") return { issue: { kind: "invalid", id } };
		if (value.toLowerCase() === "none") {
			overrides[id] = "none";
			continue;
		}
		const parsed = parseShortcut(value);
		if ("error" in parsed) return { issue: { kind: parsed.error, id } };
		overrides[id] = parsed.value;
	}
	const assigned = new Map<string, AppActionId>();
	for (const id of Object.keys(APP_SHORTCUTS).filter(isAppActionId)) {
		const chord = effectiveShortcut(overrides, id);
		if (!chord) continue;
		const value = shortcutValue(chord);
		const other = assigned.get(value);
		if (other) return { issue: { kind: "conflict", id, other } };
		assigned.set(value, id);
	}
	return { overrides };
}
