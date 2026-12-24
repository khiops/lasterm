import { computed, nextTick, onBeforeUnmount, type Ref, ref, watch } from "vue";

/** What a menu keeps free between itself and the window's edge, in pixels. */
export const MENU_MARGIN = 4;

/** After a menu moved or shrank, scroll it to the entry that has the keyboard. */
function keepFocusInView(menu: HTMLElement): void {
	const active = document.activeElement;
	if (active !== menu && menu.contains(active)) active?.scrollIntoView({ block: "nearest" });
}

/**
 * Where a context menu opened at (`x`, `y`) is drawn so that it stays inside the window (#1190).
 *
 * It is first drawn at the click, then measured and moved: left and up by as much as it overflows
 * the right and bottom edges, never past the top or left ones. A window shorter than the menu
 * gets the menu's height limited to what is visible, and the menu scrolls. Only then: a scrolling
 * menu would cut off a submenu drawn outside it, so `scrolls` tells the menu to list it in its flow.
 * It is placed again when the window or the menu changes size while it is open. A window narrower
 * than the menu is not handled: the menu keeps its width. The entry with the keyboard stays in
 * view.
 */
export function useMenuPlacement(options: {
	/** Whether the menu is open. */
	open: () => boolean;
	/** The menu's element. */
	menu: Ref<HTMLElement | null>;
	/** The click's coordinates, in the window's pixels. */
	x: () => number;
	y: () => number;
	/** Whether `x` is the menu's right edge instead of its left one. */
	alignEnd?: () => boolean;
}): { style: Readonly<Ref<Record<string, string>>>; scrolls: Readonly<Ref<boolean>> } {
	const placed = ref<{ left: number; top: number; maxHeight: number; scrolls: boolean } | null>(
		null,
	);

	/** Measure the menu where it is and move it inside the window. */
	function measure(): void {
		const el = options.menu.value;
		if (el === null || !options.open()) return;
		const { width, height: drawn } = el.getBoundingClientRect();
		// A menu already limited in height shows less than it holds: its content is its natural height.
		const height = Math.max(drawn, el.scrollHeight + el.offsetHeight - el.clientHeight);
		const room = { w: window.innerWidth, h: window.innerHeight };
		const maxHeight = Math.max(room.h - 2 * MENU_MARGIN, 0);
		const shown = Math.min(height, maxHeight);
		const x = options.alignEnd?.() === true ? options.x() - width : options.x();
		const next = {
			left: Math.max(MENU_MARGIN, Math.min(x, room.w - width - MENU_MARGIN)),
			top: Math.max(MENU_MARGIN, Math.min(options.y(), room.h - shown - MENU_MARGIN)),
			maxHeight,
			scrolls: height > maxHeight,
		};
		const was = placed.value;
		if (was === null || JSON.stringify(was) !== JSON.stringify(next)) placed.value = next;
		void nextTick(() => keepFocusInView(el));
	}

	async function place(): Promise<void> {
		placed.value = null;
		if (!options.open()) return;
		await nextTick();
		measure();
	}

	watch([options.open, options.x, options.y], place, { immediate: true });

	// What changes the menu's place once it is open: the window's size, and its own (entries that
	// come or go with the host's state).
	window.addEventListener("resize", measure);
	let observer: ResizeObserver | null = null;
	watch(
		options.menu,
		(el) => {
			observer?.disconnect();
			observer = null;
			if (el !== null && typeof ResizeObserver !== "undefined") {
				observer = new ResizeObserver(measure);
				observer.observe(el);
			}
		},
		{ flush: "post" },
	);
	onBeforeUnmount(() => {
		window.removeEventListener("resize", measure);
		observer?.disconnect();
	});

	const style = computed(() => {
		const p = placed.value;
		return p === null
			? { left: `${options.x()}px`, top: `${options.y()}px` }
			: p.scrolls
				? {
						left: `${p.left}px`,
						top: `${p.top}px`,
						maxHeight: `${p.maxHeight}px`,
						overflowY: "auto",
					}
				: { left: `${p.left}px`, top: `${p.top}px` };
	});

	return { style, scrolls: computed(() => placed.value?.scrolls === true) };
}

/**
 * Where a menu's submenu is drawn (#1378): at the right of the menu, level with its entry; at the
 * left when there is no room; and in the menu's own flow, `inline`, when neither side has any. It
 * is moved up to end inside the window, and scrolls when it is taller than it.
 */
export function useSubmenuPlacement(options: {
	open: () => boolean;
	/** The entry that opens it. */
	entry: Ref<HTMLElement | null>;
	submenu: Ref<HTMLElement | null>;
}): {
	style: Readonly<Ref<Record<string, string>>>;
	inline: Readonly<Ref<boolean>>;
	/** Place it now, once drawn. */
	place: () => Promise<void>;
} {
	const style = ref<Record<string, string>>({});
	const inline = ref(false);

	async function place(): Promise<void> {
		if (!options.open()) return;
		// Measured out of the flow, at its own width and height.
		inline.value = false;
		style.value = { position: "fixed", left: "0px", top: "0px" };
		await nextTick();
		const el = options.submenu.value;
		const entry = options.entry.value;
		if (el === null || entry === null || !options.open()) return;
		const { width } = el.getBoundingClientRect();
		const room = { w: window.innerWidth, h: window.innerHeight };
		// Against the entry, over the menu's padding: the pointer goes from one to the other.
		const from = entry.getBoundingClientRect();
		const right = from.right;
		const left = from.left - width;
		if (right + width > room.w - MENU_MARGIN && left < MENU_MARGIN) {
			inline.value = true;
			style.value = {};
		} else {
			const maxHeight = Math.max(room.h - 2 * MENU_MARGIN, 0);
			const height = Math.min(el.offsetHeight, maxHeight);
			const top = Math.min(from.top - MENU_MARGIN, room.h - height - MENU_MARGIN);
			style.value = {
				position: "fixed",
				left: `${right + width <= room.w - MENU_MARGIN ? right : left}px`,
				top: `${Math.max(MENU_MARGIN, top)}px`,
				maxHeight: `${maxHeight}px`,
				overflowY: "auto",
			};
		}
		await nextTick();
		keepFocusInView(el);
	}

	const replace = () => void place();
	window.addEventListener("resize", replace);
	onBeforeUnmount(() => window.removeEventListener("resize", replace));

	return { style, inline, place };
}
