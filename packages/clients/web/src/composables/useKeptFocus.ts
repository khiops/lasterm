/**
 * The focus of a control that goes away (#840): answering a question or dismissing a row removes
 * the button that was pressed, and the browser then leaves the focus nowhere. It goes to the
 * nearest block that is still there, not to another button: a held Enter would press it.
 */
import { onBeforeUnmount, type Ref, watch } from "vue";

export function useKeptFocus(root: Readonly<Ref<HTMLElement | null>>): void {
	/** The focused control and the blocks around it, the nearest first. */
	let trail: HTMLElement[] = [];

	function onFocusIn(event: FocusEvent): void {
		trail = [];
		for (
			let at = event.target as HTMLElement | null;
			at !== null && at !== root.value;
			at = at.parentElement
		)
			trail.push(at);
		if (root.value !== null) trail.push(root.value);
	}

	/** The person took the focus elsewhere; one that was removed tells so once it is out. */
	function onFocusOut(event: FocusEvent): void {
		const from = event.target as HTMLElement;
		queueMicrotask(() => {
			if (from.isConnected && trail[0] === from && document.activeElement !== from) trail = [];
		});
	}

	const observer = new MutationObserver(() => {
		if (trail[0] === undefined || trail[0].isConnected) return;
		const near = trail.find((block) => block.isConnected);
		trail = [];
		const active = document.activeElement;
		if (near === undefined || (active !== null && active !== document.body)) return;
		if (near.tabIndex < 0) near.tabIndex = -1;
		near.focus({ preventScroll: true });
	});

	watch(
		root,
		(now, before) => {
			before?.removeEventListener("focusin", onFocusIn);
			before?.removeEventListener("focusout", onFocusOut);
			observer.disconnect();
			trail = [];
			if (now === null) return;
			now.addEventListener("focusin", onFocusIn);
			now.addEventListener("focusout", onFocusOut);
			observer.observe(now, { childList: true, subtree: true });
		},
		{ immediate: true, flush: "post" },
	);
	onBeforeUnmount(() => observer.disconnect());
}
