/**
 * What a terminal sends by itself, at a program's request, in one go: focus in or out, a mouse
 * event, the cursor's position, its attributes, modes, size, colours or name. Nobody typed it.
 * F3 with Shift, Ctrl or Alt (`ESC [ 1 ; 2-8 R`) reads as a cursor position and counts as a
 * key, since nothing tells the two apart: better a needless doubt than a lost key unsaid.
 */
const REPORT =
	/^(?:\[[IO]|\[<[\d;]+[Mm]|\[M.{3}|\[(?!1;[2-8]R$)[?>=]?[\d;]*(?:[cntR]|\$y)|[P\]].+)$/s;
/** Longer than any report, colours included. */
const LONGEST_REPORT = 256;

export function isTerminalReport(data: Uint8Array): boolean {
	if (data[0] !== 0x1b || data.byteLength > LONGEST_REPORT) return false;
	return REPORT.test(String.fromCharCode(...data.subarray(1)));
}
