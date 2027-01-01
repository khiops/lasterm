/** The window's line drawings, on a 24 px square. */

const FRAME = "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z";
const LOCK_BODY = "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z";
const CIRCLE = "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0";
const TRAY = "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4";

export const PATHS = {
	search: ["M3 11a8 8 0 1 0 16 0a8 8 0 1 0-16 0", "m21 21-4.35-4.35"],
	terminal: ["m4 17 6-6-6-6", "M12 19h8"],
	host: [
		"M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
		"M8 21h8",
		"M12 17v4",
	],
	play: ["m6 4 13 8-13 8Z"],
	pause: ["M8 5v14", "M16 5v14"],
	plus: ["M12 5v14", "M5 12h14"],
	close: ["M18 6 6 18", "m6 6 12 12"],
	up: ["m18 15-6-6-6 6"],
	down: ["m6 9 6 6 6-6"],
	right: ["m9 6 6 6-6 6"],
	check: ["M20 6 9 17l-5-5"],
	"split-right": [FRAME, "M12 3v18"],
	"split-down": [FRAME, "M3 12h18"],
	sidebar: [FRAME, "M9 3v18"],
	fold: ["m11 17-5-5 5-5", "m18 17-5-5 5-5"],
	pin: [
		"M12 17v5",
		"M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z",
	],
	link: [
		"M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
		"M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
	],
	lock: [LOCK_BODY, "M7 11V7a5 5 0 0 1 10 0v4"],
	unlock: [LOCK_BODY, "M7 11V7a5 5 0 0 1 9.9-1"],
	settings: [
		"M4 21v-7",
		"M4 10V3",
		"M12 21v-9",
		"M12 8V3",
		"M20 21v-5",
		"M20 12V3",
		"M2 14h4",
		"M10 8h4",
		"M18 16h4",
	],
	keyboard: [
		"M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
		"M6 9h.01",
		"M10 9h.01",
		"M14 9h.01",
		"M18 9h.01",
		"M7 15h10",
	],
	import: ["M12 3v12", "m7 10 5 5 5-5", TRAY],
	upload: ["M12 15V3", "m7 8 5-5 5 5", TRAY],
	folder: [
		"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
	],
	trash: [
		"M3 6h18",
		"M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6",
		"M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
		"M10 11v6",
		"M14 11v6",
	],
	write: ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"],
	warning: ["M12 3.5 21.5 20h-19Z", "M12 10v4", "M12 17h.01"],
	error: [CIRCLE, "M12 7v6", "M12 16.5h.01"],
	info: [CIRCLE, "M12 11v6", "M12 7.5h.01"],
	copy: [
		"M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z",
		"M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2",
	],
	external: ["M7 17 17 7", "M8 7h9v9"],
	force: ["M13 2 3 14h9l-1 8 10-12h-9Z"],
} as const satisfies Record<string, readonly string[]>;

export type AppIconName = keyof typeof PATHS;
