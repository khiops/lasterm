import { describe, expect, it } from "vitest";
import { compactListWidth, isCompactWindow, wideListWidth } from "./side-panels.js";

describe("isCompactWindow", () => {
	it.each([
		["a window 599 px wide", 599, false, 1080, true],
		["a window 600 px wide", 600, false, 1080, false],
		["a phone on its side", 800, true, 360, true],
		["a tablet", 800, true, 800, false],
		["a small screen with a mouse", 800, false, 360, false],
	])("%s", (_, width, coarsePointer, screenSide, compact) => {
		expect(isCompactWindow({ width, coarsePointer, screenSide })).toBe(compact);
	});
});

describe("the list's width", () => {
	it.each([
		["its own, where there is room", 400, 1400, 48, 400],
		["narrower, so that the panes keep 200 px", 400, 600, 48, 352],
		["never under 140 px", 400, 600, 300, 140],
		["its own, when that is narrower still", 100, 600, 300, 100],
	])("beside a docked rail: %s", (_, width, windowWidth, railWidth, drawn) => {
		expect(wideListWidth(width, windowWidth, railWidth)).toBe(drawn);
	});

	it.each([
		["244 px at most", 390, 244],
		["less, so that 48 px stay beside the panels", 320, 216],
	])("in a compact window: %s", (_, windowWidth, drawn) => {
		expect(compactListWidth(windowWidth, 56)).toBe(drawn);
	});
});
