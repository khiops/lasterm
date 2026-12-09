/**
 * The app's own keyboard shortcuts: one table, keyed by a stable action id, each chord written as
 * data (#624, #631, #637). The chords are Windows Terminal's.
 *
 * Everything that knows a shortcut reads it here. The window's capture-phase listener runs the
 * action (App.vue), every terminal's key handler keeps the chord from its PTY
 * (`terminalKeyHandler`), and the command palette and Settings › Keybindings show it. What is
 * shown cannot drift from what works, and a shell keeps its own Ctrl+T (transpose), Ctrl+W
 * (delete a word), Ctrl+K, Ctrl+-, Ctrl+\ and Ctrl+←/→ (a word back and forth). A chord for
 * outside a terminal (F6) holds everywhere but in one, where the key stays the program's.
 *
 * The hub and browser share compiled defaults. Each window reads its confirmed overrides.
 */

import {
	APP_SHORTCUTS,
	type AppActionId,
	type Chord,
	type ExperimentalConfig,
	effectiveShortcut,
	type ShortcutOverrides,
	shortcutValue,
	TAB_NUMBERS,
	type TabNumber,
} from "@lasterm/shared";

export { APP_SHORTCUTS, type AppActionId, type Chord, TAB_NUMBERS, type TabNumber };
export type PaneDirection = "left" | "right" | "up" | "down";

let readOverrides: () => ShortcutOverrides | null = () => ({});

export function readShortcutsFrom(read: () => ShortcutOverrides | null): void {
	readOverrides = read;
}

export function activeShortcut(id: AppActionId): Chord | null {
	const map = readOverrides();
	return map === null ? null : effectiveShortcut(map, id);
}

/** An experimental switch, by its key in `[experimental]` (#835). */
export type ExperimentalSwitch = keyof ExperimentalConfig;

/**
 * The actions that wait behind an experimental switch (#835). While it is off, their chord is no
 * shortcut, so a terminal keeps the key as it did before the feature, and nothing lists them:
 * neither the palette, Settings › Keybindings nor the shortcuts overlay.
 */
export const ACTION_SWITCHES: Readonly<Partial<Record<AppActionId, ExperimentalSwitch>>> = {
	"files.toggle": "fileTransfer",
};

/** How the table reads a switch: every one off until told otherwise (`readSwitchesFrom`). */
let switchIsOn: (name: ExperimentalSwitch) => boolean = () => false;

/**
 * Tell the table how to read the experimental switches. The window hands it its UI config's
 * (App.vue), read at each call: a switch turned on in Settings holds at once, and a computed that
 * asks is told when it changes.
 */
export function readSwitchesFrom(read: (name: ExperimentalSwitch) => boolean): void {
	switchIsOn = read;
}

/** Whether an action is offered now: it waits behind no switch, or its switch is on. */
export function isActionOffered(id: AppActionId): boolean {
	const name = ACTION_SWITCHES[id];
	return name === undefined || switchIsOn(name);
}

/**
 * Chords an action has besides its own, which hold only where the keyboard is not in a terminal.
 * In a terminal the key is its program's: F6 is htop's sort and Midnight Commander's move, so it
 * reaches the PTY there, and moves between the window's zones everywhere else, as Windows' F6
 * does. Ctrl+F6, the action's own chord, moves between them from anywhere.
 */
export const OUTSIDE_TERMINAL_SHORTCUTS: Readonly<Partial<Record<AppActionId, Chord>>> = {
	"zone.next": { ctrl: false, alt: false, shift: false, key: "F6" },
	"zone.previous": { ctrl: false, alt: false, shift: true, key: "F6" },
};

/**
 * Where a key is typed: in a terminal, whose keys only an action's own chord is taken from, or
 * anywhere else in the window, where its chords for outside a terminal hold too.
 */
export type KeyboardPlace = "terminal" | "elsewhere";

/** Whether the keyboard is in a terminal: xterm's own input, inside its `.xterm` element. */
export function keyboardPlaceOf(target: EventTarget | null): KeyboardPlace {
	return target instanceof Element && target.closest(".xterm") !== null ? "terminal" : "elsewhere";
}

/**
 * Whether `ev` is `chord`: on keydown, keypress and keyup alike, since xterm hands its key handler
 * all three.
 *
 * AltGr is none of these chords. It types a character — on AZERTY, AltGr+3 is # — and a browser on
 * Windows reports it with `ctrlKey` and `altKey` both set, which would be Ctrl+Alt+3.
 */
export function matchesChord(ev: KeyboardEvent, chord: Chord): boolean {
	if (ev.isComposing || ev.getModifierState?.("AltGraph") === true) return false;
	if ((ev.ctrlKey || ev.metaKey) !== chord.ctrl) return false;
	if (ev.altKey !== chord.alt) return false;
	if (chord.shiftAsTyped !== true && ev.shiftKey !== chord.shift) return false;
	if (ev.key === "Dead" && !["Equal", "Minus", "Backslash"].includes(chord.code ?? ""))
		return false;
	if (chord.code !== undefined) return ev.code === chord.code;
	// Shift makes `key` "P", or "p" under Caps Lock. A synthetic keydown, such as one from a
	// browser's autofill, can carry no `key` at all.
	return (
		typeof ev.key === "string" &&
		(ev.key === " " ? "space" : ev.key.toLowerCase()) === chord.key.toLowerCase()
	);
}

export interface MatchedShortcut {
	id: AppActionId;
	chord: Chord;
}

export function matchingShortcuts(
	ev: KeyboardEvent,
	place: KeyboardPlace,
	overrides?: ShortcutOverrides,
): MatchedShortcut[] {
	const candidates: MatchedShortcut[] = [];
	for (const id of Object.keys(APP_SHORTCUTS) as AppActionId[]) {
		if (!isActionOffered(id)) continue;
		const chord = overrides === undefined ? activeShortcut(id) : effectiveShortcut(overrides, id);
		if (chord && matchesChord(ev, chord)) candidates.push({ id, chord });
		const alias = place === "elsewhere" ? OUTSIDE_TERMINAL_SHORTCUTS[id] : undefined;
		if (alias && matchesChord(ev, alias)) candidates.push({ id, chord: alias });
	}
	return candidates;
}

export function isDefaultShortcut(match: MatchedShortcut): boolean {
	return shortcutValue(match.chord) === shortcutValue(APP_SHORTCUTS[match.id]);
}

/**
 * The action `ev` is the shortcut of where it is typed, or null. In a terminal — what a
 * terminal's key handler asks, and the default — only the actions' own chords count; elsewhere,
 * their chords for outside a terminal too.
 */
export function appShortcutOf(
	ev: KeyboardEvent,
	place: KeyboardPlace = "terminal",
): AppActionId | null {
	const candidates = matchingShortcuts(ev, place);
	return candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
}

/** The action a key typed anywhere in the window is the shortcut of: the window's listener asks. */
export function windowShortcutOf(ev: KeyboardEvent): AppActionId | null {
	return appShortcutOf(ev, keyboardPlaceOf(ev.target));
}

/** The tab a Ctrl+Alt+digit action goes to, or null for any other action. */
export function tabNumberOf(id: AppActionId): TabNumber | null {
	const match = /^tab\.goTo([1-9])$/.exec(id);
	return match === null ? null : (Number(match[1]) as TabNumber);
}

/** What an Alt+arrow or Alt+Shift+arrow action does, and towards which side, or null. */
export function paneMoveOf(
	id: AppActionId,
): { move: "focus" | "resize"; direction: PaneDirection } | null {
	const match = /^pane\.(focus|resize)(Left|Right|Up|Down)$/.exec(id);
	if (match === null) return null;
	return {
		move: match[1] as "focus" | "resize",
		direction: (match[2] as string).toLowerCase() as PaneDirection,
	};
}

/**
 * Whether an action runs while a modal dialog has the keyboard. Two do: the dialog's own, whose
 * chord closes it from inside (`own`: the palette's, Settings'), and the shortcuts overlay, which
 * opens over the dialog and runs nothing. Any other would act on what the dialog covers: close a
 * pane, open a tab, or take the keyboard behind it (#637, #1220).
 */
export function runsInModalDialog(id: AppActionId, own: string | null): boolean {
	return id === own || id === "help.shortcuts";
}

export function capsOf(chord: Chord): string[] {
	return [
		...(chord.ctrl ? ["Ctrl"] : []),
		...(chord.alt ? ["Alt"] : []),
		...(chord.shift ? ["Shift"] : []),
		chord.key,
	];
}

/** An action's chord as Settings › Keybindings shows it, one key a cap: ["Ctrl", "Shift", "T"]. */
export function shortcutKeys(id: AppActionId): string[] {
	const chord = activeShortcut(id);
	return chord ? capsOf(chord) : [];
}

/** An action's chord for outside a terminal, one key a cap, or null when it has none. */
export function outsideTerminalKeys(id: AppActionId): string[] | null {
	const chord = OUTSIDE_TERMINAL_SHORTCUTS[id];
	return chord === undefined ? null : capsOf(chord);
}

/** An action's chord as the command palette shows it: "Ctrl+Shift+T". */
export function shortcutLabel(id: AppActionId): string {
	return shortcutKeys(id).join("+");
}

/** What each action is called where its chord is shown: Settings › Keybindings, the overlay. */
export const APP_SHORTCUT_NAMES: Readonly<Record<AppActionId, string>> = {
	"palette.open": "Command Palette",
	"settings.open": "Settings",
	"help.shortcuts": "Keyboard Shortcuts",
	"tab.new": "New Channel",
	"tab.next": "Next Tab",
	"tab.previous": "Previous Tab",
	"tab.goTo1": "Go to Tab 1",
	"tab.goTo2": "Go to Tab 2",
	"tab.goTo3": "Go to Tab 3",
	"tab.goTo4": "Go to Tab 4",
	"tab.goTo5": "Go to Tab 5",
	"tab.goTo6": "Go to Tab 6",
	"tab.goTo7": "Go to Tab 7",
	"tab.goTo8": "Go to Tab 8",
	"tab.goTo9": "Go to Last Tab",
	"pane.splitRight": "Split Right",
	"pane.splitDown": "Split Down",
	"pane.close": "Close Pane",
	"pane.focusLeft": "Focus Left",
	"pane.focusRight": "Focus Right",
	"pane.focusUp": "Focus Up",
	"pane.focusDown": "Focus Down",
	"pane.resizeLeft": "Resize Left",
	"pane.resizeRight": "Resize Right",
	"pane.resizeUp": "Resize Up",
	"pane.resizeDown": "Resize Down",
	"zone.next": "Next Area (rail, list, tabs, pane)",
	"zone.previous": "Previous Area",
	"files.toggle": "Files Panel",
};
