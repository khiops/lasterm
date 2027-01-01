import { type ComputedRef, computed, onScopeDispose, type Ref, ref, watch } from "vue";
import { isCompactWindow } from "../utils/side-panels.js";

/**
 * Kept by this browser, not by the hub: a phone must not fold the desktop's panels (#1560). Each
 * fact has its own key, so that two windows do not undo each other's.
 */
const STORAGE = {
	hidden: "lasterm:panels:hidden",
	listFolded: "lasterm:panels:list-folded",
} as const;

/** What was kept, or null for nothing, or nothing this build knows. */
function read(key: string): boolean | null {
	try {
		const value = localStorage.getItem(key);
		return value === "true" ? true : value === "false" ? false : null;
	} catch {
		return null;
	}
}

function write(key: string, value: boolean): void {
	try {
		localStorage.setItem(key, String(value));
	} catch {
		// A browser that keeps nothing: the panels still fold, until the page is loaded again.
	}
}

export interface SidePanels {
	/** A narrow window or a phone: the panels float there, and what is kept is left alone. */
	compact: ComputedRef<boolean>;
	/** What floats: the list beside a docked rail, or both in a compact window. */
	floating: Readonly<Ref<"none" | "list" | "both">>;
	railShown: ComputedRef<boolean>;
	railDocked: ComputedRef<boolean>;
	listShown: ComputedRef<boolean>;
	listDocked: ComputedRef<boolean>;
	/** Hide both, or bring back what was shown. */
	toggle: () => void;
	/** Fold the list alone, or dock it again. */
	setListFolded: (folded: boolean) => void;
	/** Show a folded list over the panes, until something closes it. */
	floatList: () => void;
	closeFloating: () => void;
}

/**
 * Whether the host rail and the terminal list show, and how (#1560). `windowWidth` follows the
 * window; `foldedByDefault` is the list's state in a browser that has kept none.
 */
export function useSidePanels(options: {
	windowWidth: Readonly<Ref<number>>;
	foldedByDefault: Readonly<Ref<boolean>>;
}): SidePanels {
	const pointer = window.matchMedia?.("(pointer: coarse)") ?? null;
	const coarsePointer = ref(pointer?.matches === true);
	const onPointerChange = (): void => {
		coarsePointer.value = pointer?.matches === true;
	};
	pointer?.addEventListener?.("change", onPointerChange);
	onScopeDispose(() => pointer?.removeEventListener?.("change", onPointerChange));

	const compact = computed(() =>
		isCompactWindow({
			width: options.windowWidth.value,
			coarsePointer: coarsePointer.value,
			screenSide: Math.min(window.screen.width, window.screen.height),
		}),
	);

	const hidden = ref(read(STORAGE.hidden) === true);
	const ownFold = ref(read(STORAGE.listFolded));
	const floating = ref<"none" | "list" | "both">("none");
	watch(compact, closeFloating, { flush: "sync" });

	const railDocked = computed(() => !compact.value && !hidden.value);
	const listDocked = computed(
		() => railDocked.value && !(ownFold.value ?? options.foldedByDefault.value),
	);
	const railShown = computed(() => railDocked.value || floating.value === "both");
	const listShown = computed(() => listDocked.value || floating.value !== "none");

	function closeFloating(): void {
		floating.value = "none";
	}

	function toggle(): void {
		if (compact.value) {
			floating.value = floating.value === "none" ? "both" : "none";
			return;
		}
		closeFloating();
		hidden.value = !hidden.value;
		write(STORAGE.hidden, hidden.value);
	}

	function setListFolded(folded: boolean): void {
		if (compact.value) return;
		closeFloating();
		ownFold.value = folded;
		write(STORAGE.listFolded, folded);
	}

	function floatList(): void {
		if (railDocked.value && !listDocked.value) floating.value = "list";
	}

	return {
		compact,
		floating,
		railShown,
		railDocked,
		listShown,
		listDocked,
		toggle,
		setListFolded,
		floatList,
		closeFloating,
	};
}
