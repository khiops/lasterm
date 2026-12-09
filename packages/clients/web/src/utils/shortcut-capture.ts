import { parseShortcut } from "@lasterm/shared";

export function captureShortcut(event: KeyboardEvent): ReturnType<typeof parseShortcut> | null {
	if (
		event.repeat ||
		event.isComposing ||
		event.getModifierState?.("AltGraph") ||
		["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(event.key)
	)
		return null;
	const physical: Readonly<Record<string, string>> = { Equal: "=", Minus: "-", Backslash: "\\" };
	if (event.key === "Dead" && !Object.hasOwn(physical, event.code)) return { error: "invalid" };
	let key: string;
	if (event.key === "," || event.key === "/") key = event.key;
	else if (event.code.startsWith("Numpad")) return null;
	else if (Object.hasOwn(physical, event.code)) key = physical[event.code] ?? "";
	else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(-1);
	else if (/^Arrow(?:Left|Right|Up|Down)$/.test(event.key)) {
		if (event.code !== event.key) return null;
		key = event.code.slice(5);
	} else key = event.key === " " ? "space" : event.key;

	return parseShortcut(
		[
			...(event.ctrlKey || event.metaKey ? ["ctrl"] : []),
			...(event.altKey ? ["alt"] : []),
			...(event.shiftKey && key !== "/" ? ["shift"] : []),
			key,
		].join("+"),
	);
}
