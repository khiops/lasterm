import { onScopeDispose, type Ref, watch } from "vue";

/** What a pane's header gives up for want of room, in order, once its title is at its shortest. */
const STEPS = ["word", "labels", "chip"] as const;

/**
 * Fit a pane's header to its width (#1378): the state's word goes first, then the actions keep
 * their drawings alone, and last the transfer chip keeps its sign. Each step is a word of the
 * header's `data-drops`, which its parts' styles read; the least that fits is chosen, measured
 * on the header itself, since how long the words are depends on the language.
 */
export function usePaneHeaderFit(header: Ref<HTMLElement | null>): void {
	function fit(el: HTMLElement): void {
		for (let dropped = 0; dropped <= STEPS.length; dropped++) {
			el.dataset.drops = STEPS.slice(0, dropped).join(" ");
			if (el.scrollWidth <= el.clientWidth) return;
		}
	}

	let stop: (() => void) | null = null;
	watch(
		header,
		(el) => {
			stop?.();
			stop = null;
			if (el === null) return;
			fit(el);
			const resized = new ResizeObserver(() => fit(el));
			resized.observe(el);
			// Its parts come, go and change their text on their own.
			const changed = new MutationObserver(() => fit(el));
			changed.observe(el, { childList: true, characterData: true, subtree: true });
			stop = () => {
				resized.disconnect();
				changed.disconnect();
			};
		},
		{ immediate: true, flush: "post" },
	);
	onScopeDispose(() => stop?.());
}
