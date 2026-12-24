import { nextTick, onBeforeUnmount, onUnmounted, type Ref, watch } from "vue";
import {
	firstTabbable,
	isFocusable,
	isTabbable,
	topModalDialog,
	trapTab,
} from "../utils/focusable.js";

/** The last modal that opted into opening above the modal already shown. */
let topLayer = 10200;

type ModalFocus = {
	initial: (() => HTMLElement | null) | undefined;
	inertRoot: (() => HTMLElement | null) | undefined;
	lastControl: HTMLElement | null;
};

const openDialogs = new Map<HTMLElement, ModalFocus>();

function syncModalFocus(): HTMLElement | null {
	const top = topModalDialog();
	const active = document.activeElement;
	for (const [dialog, focus] of openDialogs) {
		if (active instanceof HTMLElement && dialog.contains(active)) focus.lastControl = active;
		const inertRoot = focus.inertRoot?.();
		if (inertRoot) inertRoot.inert = top !== null && !dialog.contains(top);
	}
	return top;
}

function initialFocus(dialog: HTMLElement): HTMLElement | null {
	const initial = openDialogs.get(dialog)?.initial?.();
	return initial && isTabbable(initial) ? initial : firstTabbable(dialog);
}

/**
 * For a modal dialog that handles its own keyboard: `place` is where it goes when a dialog over it
 * closes and what opened that one is gone.
 */
export function setDialogPlace(
	root: Ref<HTMLElement | null>,
	place: () => HTMLElement | null,
): void {
	watch(root, (now, before) => {
		if (before) openDialogs.delete(before);
		if (now) openDialogs.set(now, { initial: place, inertRoot: undefined, lastControl: null });
	});
	onUnmounted(() => {
		if (root.value) openDialogs.delete(root.value);
	});
}

/** Whether `el` can have the keyboard: the page itself never counts, nor what an open modal covers. */
function canHaveKeyboard(el: Element | null, top: HTMLElement | null): el is HTMLElement {
	if (!(el instanceof HTMLElement) || el === document.body) return false;
	return isFocusable(el) && (top === null || top.contains(el));
}

let windowPlace: () => HTMLElement | null = () => null;

/** Name the window's own place for the keyboard, once nothing nearer can take it. App.vue's to call. */
export function setWindowPlace(place: () => HTMLElement | null): void {
	windowPlace = place;
}

/**
 * Give the keyboard back once what held it closes (#1398), to the first of these that takes it:
 * `back`, what had it before; `nearer`, a place of the caller's own; the dialog still open, on its
 * last control used or else its first; the window's own place.
 *
 * At once: a caller that must wait for the page waits itself.
 */
export function giveKeyboardBack(back: Element | null, nearer?: () => HTMLElement | null): void {
	const top = syncModalFocus();
	const places = [
		() => back,
		() => nearer?.() ?? null,
		() => (top === null ? null : (openDialogs.get(top)?.lastControl ?? null)),
		() => (top === null ? windowPlace() : initialFocus(top)),
	];
	for (const place of places) {
		const el = place();
		if (!canHaveKeyboard(el, top)) continue;
		el.focus();
		if (document.activeElement === el) return;
	}
}

/** The same, unless something that can have the keyboard has it: nothing is taken from it. */
export function giveLostKeyboardBack(
	back: Element | null,
	nearer?: () => HTMLElement | null,
): void {
	if (!canHaveKeyboard(document.activeElement, syncModalFocus())) giveKeyboardBack(back, nearer);
}

/**
 * For a part drawn with `v-if` that goes away with the button pressed in it (#1441): the keyboard,
 * if it was in it, goes to `to`, looked for in what was around it once the page is drawn again.
 */
export function useKeyboardAfter(
	shown: () => boolean,
	part: Ref<HTMLElement | null>,
	to: (around: HTMLElement) => HTMLElement | null,
): void {
	// Before the page is drawn again: the button still has the keyboard.
	watch(shown, (now) => {
		const around = part.value?.parentElement;
		if (now || !around || !part.value?.contains(document.activeElement)) return;
		void nextTick(() => giveLostKeyboardBack(null, () => to(around)));
	});
}

/**
 * A modal dialog's keyboard (#637): when it opens the keyboard goes into it, onto `initial` or its
 * first control; when it closes the keyboard goes back where it was, or where `giveKeyboardBack`
 * says. Esc closes it, and Tab goes round inside it. `onKeydown` goes on the dialog's element.
 *
 * The window leaves a modal dialog's keys to it (App.vue runs none of its own behind one), so the
 * dialog is where they are handled.
 */
export function useModalFocus(options: {
	/** Whether the dialog is open, or the identity of a queued prompt while it is shown. */
	open: () => boolean | object;
	/** The dialog's element. */
	root: Ref<HTMLElement | null>;
	/** What Esc does: close the dialog. */
	close?: () => void;
	/** Where the keyboard lands on open, when not the first control. */
	initial?: () => HTMLElement | null;
	/** Where it goes on close when what it came from is gone, if nearer than `giveKeyboardBack`'s. */
	fallback?: () => HTMLElement | null;
	/** Open above the modal already shown, so visibility and keyboard ownership agree. */
	raiseOnOpen?: boolean;
	/** An independent overlay that must be inert whenever another modal covers it. */
	inertRoot?: () => HTMLElement | null;
}): { onKeydown: (event: KeyboardEvent) => void } {
	let returnTo: HTMLElement | null = null;
	let openRoot: HTMLElement | null = null;
	let ownedFocusAtUnmount = false;
	const focus: ModalFocus = {
		initial: options.initial,
		inertRoot: options.inertRoot,
		lastControl: null,
	};

	function restoreFocus(back: HTMLElement | null, restoreOutside: boolean): void {
		// The opener can disappear when the dialog finishes its work, and a caller can already have
		// returned the keyboard to its own.
		void nextTick(() => {
			const top = syncModalFocus();
			if (restoreOutside || top !== null) giveLostKeyboardBack(back, options.fallback);
		});
	}

	watch(
		options.open,
		(isOpen, wasOpen) => {
			if (isOpen) {
				if (!wasOpen) {
					const active = document.activeElement;
					returnTo = active instanceof HTMLElement && active !== document.body ? active : null;
				}
				void nextTick(() => {
					if (options.open() !== isOpen) return;
					const root = options.root.value;
					if (root === null) return;
					if (openRoot !== null && openRoot !== root) openDialogs.delete(openRoot);
					if (openRoot !== root && options.raiseOnOpen === true && root.parentElement) {
						root.parentElement.style.zIndex = String(++topLayer);
					}
					openRoot = root;
					openDialogs.set(root, focus);
					if (syncModalFocus() === root) initialFocus(root)?.focus();
				});
				return;
			}
			if (!wasOpen) return;
			if (openRoot !== null) openDialogs.delete(openRoot);
			openRoot = null;
			const back = returnTo;
			returnTo = null;
			focus.lastControl = null;
			restoreFocus(back, true);
		},
		{ immediate: true },
	);
	onBeforeUnmount(() => {
		const active = document.activeElement;
		ownedFocusAtUnmount =
			active === null || active === document.body || openRoot?.contains(active) === true;
	});
	onUnmounted(() => {
		if (openRoot === null) return;
		openDialogs.delete(openRoot);
		restoreFocus(returnTo, ownedFocusAtUnmount);
	});

	function onKeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
		if (event.key === "Escape" && !event.shiftKey && options.close) {
			event.preventDefault();
			options.close();
			return;
		}
		trapTab(event, options.root.value);
	}

	return { onKeydown };
}
