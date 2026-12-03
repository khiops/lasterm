import { nextTick, onBeforeUnmount, onUnmounted, type Ref, watch } from "vue";
import { firstTabbable, isTabbable, topModalDialog, trapTab } from "../utils/focusable.js";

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

function restoreControl(control: HTMLElement | null): boolean {
	if (!control?.isConnected || control.matches(":disabled")) return false;
	control.focus();
	return document.activeElement === control;
}

function restoreModalFocus(dialog: HTMLElement, back: HTMLElement | null): void {
	const active = document.activeElement;
	if (dialog.contains(active) && !active?.matches(":disabled")) return;
	if (dialog.contains(back) && restoreControl(back)) return;
	const previous = openDialogs.get(dialog)?.lastControl ?? null;
	if (!dialog.contains(previous) || !restoreControl(previous)) initialFocus(dialog)?.focus();
}

/**
 * A modal dialog's keyboard (#637): when it opens the keyboard goes into it, onto `initial` or its
 * first control; when it closes the keyboard goes back where it was. Esc closes it, and Tab goes
 * round inside it. `onKeydown` goes on the dialog's element.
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
	/** Where it goes on close when what it came from is gone: a deleted item's button. */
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
		// The opener can disappear when the dialog finishes its work.
		void nextTick(() => {
			const top = syncModalFocus();
			if (top !== null) {
				restoreModalFocus(top, back);
				return;
			}
			// A caller can already have returned focus to its own opener.
			const active = document.activeElement;
			if (active !== null && active !== document.body) return;
			if (restoreOutside && !restoreControl(back)) options.fallback?.()?.focus();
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
		ownedFocusAtUnmount = openRoot?.contains(document.activeElement) ?? false;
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
