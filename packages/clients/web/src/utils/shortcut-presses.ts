import { shortcutValue } from "@lasterm/shared";
import {
	activeShortcut,
	type MatchedShortcut,
	OUTSIDE_TERMINAL_SHORTCUTS,
} from "./app-shortcuts.js";

interface Press {
	owned: boolean;
	invalidated: boolean;
	context: readonly unknown[];
	action: MatchedShortcut | null;
	shiftForTypedKey: boolean;
}

const disposition = new WeakMap<KeyboardEvent, boolean>();
const settingsAction = new WeakMap<KeyboardEvent, MatchedShortcut["id"]>();
let recorder: ((event: KeyboardEvent) => boolean) | null = null;

export function installShortcutRecorder(handle: (event: KeyboardEvent) => boolean): () => void {
	recorder = handle;
	return () => {
		if (recorder === handle) recorder = null;
	};
}

export function recordShortcutKey(event: KeyboardEvent): boolean {
	return recorder?.(event) === true;
}

export function routedShortcut(event: KeyboardEvent): boolean | undefined {
	return disposition.get(event);
}

export function routeSettingsShortcut(event: KeyboardEvent, id: MatchedShortcut["id"]): void {
	settingsAction.set(event, id);
}

export function settingsShortcut(event: KeyboardEvent): MatchedShortcut["id"] | undefined {
	return settingsAction.get(event);
}

function keyOf(event: KeyboardEvent): string {
	return event.code && event.code !== "Unidentified" ? event.code : event.key.toLowerCase();
}

export class ShortcutPresses {
	private held = new Map<string, Press>();

	start(
		event: KeyboardEvent,
		context: readonly unknown[],
		owned: boolean,
		action: MatchedShortcut | null,
	): void {
		const shiftForTypedKey = action?.chord.shiftAsTyped === true && event.shiftKey;
		this.held.set(keyOf(event), { owned, context, action, shiftForTypedKey, invalidated: false });
		disposition.set(event, owned);
	}

	repeat(
		event: KeyboardEvent,
		context: readonly unknown[],
		action: MatchedShortcut | null,
	): Press | undefined {
		const press = this.held.get(keyOf(event));
		if (!press) {
			disposition.set(event, false);
			return undefined;
		}
		if (
			context.some((part, index) => part !== press.context[index]) ||
			press.action?.id !== action?.id ||
			(press.action && action && shortcutValue(press.action.chord) !== shortcutValue(action.chord))
		) {
			press.invalidated = true;
		}
		disposition.set(event, press.owned);
		return press;
	}

	phase(event: KeyboardEvent): boolean {
		this.observeModifiers(event);
		const key = keyOf(event);
		const press = this.held.get(key);
		const owned = press?.owned === true;
		disposition.set(event, owned);
		if (event.type === "keyup") {
			this.held.delete(key);
			if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
				for (const entry of this.held.values()) {
					const chord = entry.action?.chord;
					if (
						chord &&
						(((chord.shift || entry.shiftForTypedKey) && !event.shiftKey) ||
							(chord.alt && !event.altKey) ||
							(chord.ctrl && !event.ctrlKey && !event.metaKey))
					)
						entry.invalidated = true;
				}
			}
		}
		return owned;
	}

	observeModifiers(event: KeyboardEvent): void {
		if (event.key === "AltGraph" || event.getModifierState?.("AltGraph") === true) {
			this.contextChanged();
		}
	}

	bindingsChanged(): void {
		for (const press of this.held.values()) {
			if (!press.action) continue;
			const { id, chord } = press.action;
			if (OUTSIDE_TERMINAL_SHORTCUTS[id] === chord) continue;
			const current = activeShortcut(id);
			if (!current || shortcutValue(chord) !== shortcutValue(current)) press.invalidated = true;
		}
	}

	contextChanged(): void {
		for (const press of this.held.values()) press.invalidated = true;
	}

	clear(): void {
		this.held.clear();
	}
}
