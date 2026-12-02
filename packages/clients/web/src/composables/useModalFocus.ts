import { nextTick, type Ref, watch } from "vue";
import { firstTabbable, trapTab } from "../utils/focusable.js";

/** The last modal that opted into opening above the modal already shown. */
let topLayer = 10200;

/**
 * A modal dialog's keyboard (#637): when it opens the keyboard goes into it, onto `initial` or its
 * first control; when it closes the keyboard goes back where it was. Esc closes it, and Tab goes
 * round inside it. `onKeydown` goes on the dialog's element.
 *
 * The window leaves a modal dialog's keys to it (App.vue runs none of its own behind one), so the
 * dialog is where they are handled.
 */
export function useModalFocus(options: {
	/** Whether the dialog is open. */
	open: () => boolean;
	/** The dialog's element. */
	root: Ref<HTMLElement | null>;
	/** What Esc does: close the dialog. */
	close: () => void;
	/** Where the keyboard lands on open, when not the first control. */
	initial?: () => HTMLElement | null;
	/** Where it goes on close when what it came from is gone: a deleted item's button. */
	fallback?: () => HTMLElement | null;
	/** Open above the modal already shown, so visibility and keyboard ownership agree. */
	raiseOnOpen?: boolean;
}): { onKeydown: (event: KeyboardEvent) => void } {
	let returnTo: HTMLElement | null = null;

	watch(
		options.open,
		(isOpen, wasOpen) => {
			if (isOpen) {
				const active = document.activeElement;
				returnTo = active instanceof HTMLElement && active !== document.body ? active : null;
				void nextTick(() => {
					const root = options.root.value;
					if (options.raiseOnOpen === true && root?.parentElement) {
						root.parentElement.style.zIndex = String(++topLayer);
					}
					(options.initial?.() ?? firstTabbable(root))?.focus();
				});
				return;
			}
			if (wasOpen !== true) return;
			const back = returnTo;
			returnTo = null;
			// What it came from can go with the dialog's work: look once the page has caught up.
			void nextTick(() => {
				// A lower dialog can close while a newer one still owns the keyboard.
				const active = document.activeElement;
				if (active instanceof Element && active.closest('[aria-modal="true"]') !== null) return;
				if (back?.isConnected === true) back.focus();
				else options.fallback?.()?.focus();
			});
		},
		{ immediate: true },
	);

	function onKeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
		if (event.key === "Escape" && !event.shiftKey) {
			event.preventDefault();
			options.close();
			return;
		}
		trapTab(event, options.root.value);
	}

	return { onKeydown };
}
