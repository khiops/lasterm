/**
 * The host rail and the terminal list, which a button always in the window hides and brings back
 * (#1560): what decides their form and their widths. Pure: `useSidePanels` keeps their state.
 *
 * In a wide window they are docked, beside the tab bar and the panes. In a compact one they float
 * over them, both together or not at all.
 */

/** Under this width, a window is compact. */
export const COMPACT_BELOW_WIDTH = 600;

export interface WindowFacts {
	/** The window's width. */
	readonly width: number;
	/** The primary pointer is a finger. */
	readonly coarsePointer: boolean;
	/** The smaller side of the screen: a phone's stays small when it is turned on its side. */
	readonly screenSide: number;
}

/** A narrow window, or a phone whichever way it is held. */
export function isCompactWindow(facts: WindowFacts): boolean {
	return (
		facts.width < COMPACT_BELOW_WIDTH ||
		(facts.coarsePointer && facts.screenSide < COMPACT_BELOW_WIDTH)
	);
}

/** The list's least width, when the window lacks room for the one it keeps. */
export const LIST_MIN_WIDTH = 140;
/** What a docked list leaves to the tab bar and the panes. */
const MAIN_MIN_WIDTH = 200;

/** The width a list that keeps `width` is drawn at beside a rail, in a wide window. */
export function wideListWidth(width: number, windowWidth: number, railWidth: number): number {
	const room = Math.max(LIST_MIN_WIDTH, windowWidth - railWidth - MAIN_MIN_WIDTH);
	return Math.min(width, room);
}

const COMPACT_LIST_WIDTH = 244;
/** What the panels leave uncovered beside them in a compact window, to press and close them. */
const COMPACT_STRIP_WIDTH = 48;

/** The list's width in a compact window, beside the rail. */
export function compactListWidth(windowWidth: number, railWidth: number): number {
	return Math.min(COMPACT_LIST_WIDTH, windowWidth - railWidth - COMPACT_STRIP_WIDTH);
}
