import { nextTick, onBeforeUnmount, type Ref, watch } from "vue";
import { firstTabbable, topModalDialog, trapTab } from "../utils/focusable.js";

/** The last modal that opted into opening above the modal already shown. */
let topLayer = 10200;

function restoreControl(control: HTMLElement | null): boolean {
	if (!control?.isConnected || control.matches(":disabled")) return false;
	control.focus();
	return document.activeElement === control;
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

	function restoreFocus(): void {
		const back = returnTo;
		returnTo = null;
		// The opener can disappear when the dialog finishes its work.
		void nextTick(() => {
			const top = topModalDialog();
			const active = document.activeElement;
			if (top !== null) {
				if (top.contains(active) && !active?.matches(":disabled")) return;
				if (!top.contains(back) || !restoreControl(back)) firstTabbable(top)?.focus();
				return;
			}
			if (!restoreControl(back)) options.fallback?.()?.focus();
		});
	}

	watch(
		options.open,
		(isOpen, wasOpen) => {
			if (isOpen) {
				const active = document.activeElement;
				returnTo = active instanceof HTMLElement && active !== document.body ? active : null;
				void nextTick(() => {
					if (!options.open()) return;
					const root = options.root.value;
					if (options.raiseOnOpen === true && root?.parentElement) {
						root.parentElement.style.zIndex = String(++topLayer);
					}
					(options.initial?.() ?? firstTabbable(root))?.focus();
				});
				return;
			}
			if (wasOpen === true) restoreFocus();
		},
		{ immediate: true },
	);

	onBeforeUnmount(() => {
		if (options.root.value?.contains(document.activeElement)) restoreFocus();
	});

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
