import { type Ref, ref } from "vue";

export interface ResizeOptions {
	initialWidth: number;
	minWidth: number;
	/** A function is read at each drag, for a maximum that follows the window. */
	maxWidth: number | (() => number);
	/** The width it is drawn at, where a drag starts, when the window lacks room for its own. */
	drawnWidth?: () => number;
	/** Released under this width, it folds instead: `onCollapse` is told, and its width stays. */
	collapseThreshold?: number;
	onCollapse?: () => void;
	/** Told of a width the drag changed: an edge pressed and released in place changes none. */
	onResizeEnd?: (width: number) => void;
	/**
	 * Which way a drag widens it: 1 (the default) when its edge is on its right, -1 when on its
	 * left, as the files panel's on the right of the window (#836). Read at each drag.
	 */
	grows?: () => 1 | -1;
}

export function useResizable(options: ResizeOptions): {
	width: Ref<number>;
	onMouseDown: (e: MouseEvent) => void;
	/** Undo the drag under way, if any: its edge goes before it is released. */
	cancel: () => void;
	reset: () => void;
} {
	const width = ref(options.initialWidth);

	const maxOf = (): number =>
		typeof options.maxWidth === "function" ? options.maxWidth() : options.maxWidth;
	const clamp = (value: number): number => Math.min(maxOf(), Math.max(options.minWidth, value));

	let startX = 0;
	let startWidth = 0;
	/** The width to go back to, while an edge is dragged. */
	let widthBefore: number | null = null;
	let collapses = false;

	function onMouseMove(e: MouseEvent): void {
		const delta = (e.clientX - startX) * (options.grows?.() ?? 1);
		const newWidth = startWidth + delta;
		collapses = options.collapseThreshold !== undefined && newWidth < options.collapseThreshold;
		// Back where the drag started, or never moved: its own width, which may be wider than drawn.
		width.value = delta === 0 && widthBefore !== null ? widthBefore : clamp(newWidth);
	}

	function stop(): void {
		document.removeEventListener("mousemove", onMouseMove);
		document.removeEventListener("mouseup", onMouseUp);
		document.body.style.userSelect = "";
		document.body.style.cursor = "";
	}

	function cancel(): void {
		if (widthBefore === null) return;
		stop();
		width.value = widthBefore;
		widthBefore = null;
	}

	function onMouseUp(): void {
		if (collapses) {
			cancel();
			options.onCollapse?.();
			return;
		}
		stop();
		const moved = width.value !== widthBefore;
		widthBefore = null;
		if (moved) options.onResizeEnd?.(width.value);
	}

	function onMouseDown(e: MouseEvent): void {
		e.preventDefault();
		startX = e.clientX;
		startWidth = options.drawnWidth?.() ?? clamp(width.value);
		widthBefore = width.value;
		collapses = false;
		document.addEventListener("mousemove", onMouseMove);
		document.addEventListener("mouseup", onMouseUp);
		document.body.style.userSelect = "none";
		document.body.style.cursor = "col-resize";
	}

	function reset(): void {
		width.value = options.initialWidth;
	}

	return { width, onMouseDown, cancel, reset };
}
