/**
 * A drop target for uploads (#837), as the pane wrapper and the files panel use it: `dragover`
 * and `drop` prevented only for files it takes, a refused drag's cursor set to "none" with the
 * reason shown, anything else left to the page's guard; the drop read inside its event.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type EffectScope, effectScope } from "vue";
import { useAuthStore } from "../stores/auth.js";
import { useChannelsStore } from "../stores/channels.js";
import { useTransfersStore } from "../stores/transfers.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { type UploadDropSpec, useUploadDrop } from "./useUploadDrop.js";

const C = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
const H = "01ARZ3NDEKTSV4RRFFQ69G5FH1";
const ME = "01ARZ3NDEKTSV4RRFFQ69G5FME";

function dragEvent(types: string[], items: unknown[] = []) {
	const dataTransfer = { types, dropEffect: "copy", items };
	return {
		event: {
			dataTransfer,
			preventDefault: vi.fn(),
			currentTarget: null,
			relatedTarget: null,
			clientX: 0,
			clientY: 0,
		} as unknown as DragEvent,
		dataTransfer,
	};
}

const terminal: UploadDropSpec = {
	kind: "terminal",
	channelId: C,
	paneId: "p1",
	dir: null,
	folder: null,
};

beforeEach(() => {
	setActivePinia(createPinia());
	useChannelsStore().registerChannelHost(C, H);
	useAuthStore().setClientId(ME);
	useWriteLockStore().handleWriteLock(C, ME);
	useTransfersStore().setTerminalSettings(C, {
		drop: "upload",
		confirmDrop: true,
		onConflict: "ask",
		ended: false,
	});
	// The terminal's directory is known: the drop goes there.
	vi.spyOn(useTransfersStore(), "terminalDestination").mockResolvedValue({
		dir: "/home/pi",
		origin: "terminal",
	});
});

describe("a terminal pane as a drop target", () => {
	it("takes files for the writer: prevented, a copy, the overlay naming where they go", async () => {
		const drop = useUploadDrop(() => terminal);
		const { event, dataTransfer } = dragEvent(["Files"], [{ kind: "file" }, { kind: "file" }]);
		expect(drop.onDragOver(event)).toBe(true);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(dataTransfer.dropEffect).toBe("copy");
		await vi.waitFor(() =>
			expect(useTransfersStore().dropHover).toMatchObject({
				paneId: "p1",
				place: "pane",
				count: 2,
				decision: { kind: "take" },
				dir: "/home/pi",
			}),
		);
	});

	it("refuses a reader with the cursor saying so, without taking the event, and offers Request write", () => {
		useWriteLockStore().handleWriteLock(C, "01ARZ3NDEKTSV4RRFFQ69G5FOT");
		const drop = useUploadDrop(() => terminal);
		const { event, dataTransfer } = dragEvent(["Files"]);
		expect(drop.onDragOver(event)).toBe(true);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(dataTransfer.dropEffect).toBe("none");
		expect(useTransfersStore().dropHover?.decision).toEqual({ kind: "refuse", reason: "reader" });
		// Let go here: the refusal stays a moment, with its way out.
		const { event: dropped } = dragEvent(["Files"]);
		expect(drop.onDrop(dropped)).toBe(true);
		expect(useTransfersStore().refusal).toMatchObject({ paneId: "p1", reason: "reader" });
	});

	it("refuses an ended terminal and one whose transfer_drop is off", () => {
		const transfers = useTransfersStore();
		transfers.setTerminalSettings(C, {
			drop: "off",
			confirmDrop: true,
			onConflict: "ask",
			ended: false,
		});
		expect(useUploadDrop(() => terminal).decide(dragEvent(["Files"]).event)).toEqual({
			kind: "refuse",
			reason: "off",
		});
		transfers.setTerminalSettings(C, {
			drop: "upload",
			confirmDrop: true,
			onConflict: "ask",
			ended: true,
		});
		expect(useUploadDrop(() => terminal).decide(dragEvent(["Files"]).event)).toEqual({
			kind: "refuse",
			reason: "ended",
		});
	});

	it("sends nothing while the terminal's settings are not read, says so, and follows them once read", async () => {
		const transfers = useTransfersStore();
		const begin = vi.spyOn(transfers, "begin").mockResolvedValue();
		const read = (drop: "upload" | "off" | null, ended = false) =>
			transfers.setTerminalSettings(C, { drop, confirmDrop: true, onConflict: "ask", ended });
		const target = useUploadDrop(() => terminal);
		const list = useUploadDrop(() => ({ ...terminal, kind: "panel", paneId: null, dir: "/srv" }));
		const decide = (drop = target) => drop.decide(dragEvent(["Files"]).event);

		read(null);
		const { event, dataTransfer } = dragEvent(["Files"]);
		target.onDragOver(event);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(dataTransfer.dropEffect).toBe("none");
		const file = {
			kind: "file",
			getAsFile: () => new File(["x"], "a.txt"),
			webkitGetAsEntry: () => null,
		};
		target.onDrop(dragEvent(["Files"], [file]).event);
		// Long enough for a drop taken to reach `begin`, which it does after reading its files.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(transfers.refusal).toMatchObject({ paneId: "p1", channelId: C, reason: "loading" });
		expect(begin).not.toHaveBeenCalled();
		// The panel takes files whatever the terminal's setting is.
		expect(decide(list)).toEqual({ kind: "take" });

		// Read while the files are held there: the cursor and the overlay follow.
		target.onDragOver(dragEvent(["Files"]).event);
		expect(transfers.dropHover?.decision).toEqual({ kind: "refuse", reason: "loading" });
		read("off");
		target.onDragOver(dragEvent(["Files"]).event);
		expect(transfers.dropHover?.decision).toEqual({ kind: "refuse", reason: "off" });

		read(null, true);
		expect(decide()).toEqual({ kind: "refuse", reason: "ended" });
		read("off");
		expect(decide()).toEqual({ kind: "refuse", reason: "off" });
		read("upload");
		expect(decide()).toEqual({ kind: "take" });
	});

	it("refuses a terminal no pane speaks for, as while it moves to another pane", () => {
		useTransfersStore().setTerminalSettings(C, null);
		expect(useUploadDrop(() => terminal).decide(dragEvent(["Files"]).event)).toEqual({
			kind: "refuse",
			reason: "loading",
		});
	});

	it("leaves a pane move and a link to the page", () => {
		const drop = useUploadDrop(() => terminal);
		for (const types of [["text/x-lasterm-pane"], ["text/uri-list"]]) {
			const { event } = dragEvent(types);
			expect(drop.onDragOver(event)).toBe(false);
			expect(event.preventDefault).not.toHaveBeenCalled();
		}
	});

	it("reads the drop inside its event, then counts it for its terminal's folder", async () => {
		const begin = vi.spyOn(useTransfersStore(), "begin").mockResolvedValue();
		const asked: string[] = [];
		const item = {
			kind: "file",
			getAsFile: () => null,
			webkitGetAsEntry: () => {
				asked.push("entry");
				return {
					name: "a.txt",
					isFile: true,
					isDirectory: false,
					file: (ok: (f: File) => void) => ok(new File(["x"], "a.txt")),
				};
			},
			getAsFileSystemHandle: () => {
				asked.push("handle");
				return Promise.resolve(null);
			},
		};
		const drop = useUploadDrop(() => terminal);
		const { event } = dragEvent(["Files"], [item]);
		expect(drop.onDrop(event)).toBe(true);
		expect(asked).toEqual(["handle", "entry"]);
		expect(event.preventDefault).toHaveBeenCalled();
		await vi.waitFor(() => expect(begin).toHaveBeenCalled());
		expect(begin.mock.calls[0]?.[0]).toMatchObject({
			channelId: C,
			hostId: H,
			dir: "/home/pi",
			origin: "terminal",
			paneId: "p1",
		});
	});
});

// What Windows was seen to send (WebView2 159): the same leave at (0, 0), related to nothing,
// whether the files are let go or carried away. Only after a release does the mouse move over the
// page again, within a few milliseconds and no button held, even when the hand stays still.
describe("a refused drag that ends (#1468)", () => {
	let pane: HTMLElement;
	let inside: HTMLElement;
	let outside: HTMLElement;
	/** The pane's component, as long as it is mounted. */
	let mounted: EffectScope;

	/** An event at `at` ms on the page's clock, as the browser stamps it. */
	function send(
		target: EventTarget,
		type: string,
		at: number,
		init: MouseEventInit & { x?: number; y?: number } = {},
	): void {
		const { x = 0, y = 0, ...rest } = init;
		const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, ...rest });
		Object.defineProperty(event, "timeStamp", { value: at });
		Object.defineProperty(event, "dataTransfer", {
			value: { types: ["Files"], dropEffect: "copy", items: [] },
		});
		target.dispatchEvent(event);
	}

	const shown = () => useTransfersStore().refusal?.reason ?? null;

	beforeEach(() => {
		document.body.innerHTML = '<div id="pane"><i id="inside"></i></div><div id="outside"></div>';
		pane = document.getElementById("pane") as HTMLElement;
		inside = document.getElementById("inside") as HTMLElement;
		outside = document.getElementById("outside") as HTMLElement;
		vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 60, 800, 600));
		useTransfersStore().setTerminalSettings(C, {
			drop: "off",
			confirmDrop: true,
			onConflict: "ask",
			ended: false,
		});
		mounted = effectScope();
		const drop = mounted.run(() => useUploadDrop(() => terminal));
		if (drop === undefined) throw new Error("expected a drop target");
		pane.addEventListener("dragenter", drop.onDragEnter);
		pane.addEventListener("dragover", drop.onDragOver);
		pane.addEventListener("dragleave", drop.onDragLeave);
		send(inside, "dragenter", 1_000, { x: 400, y: 300 });
		send(inside, "dragover", 1_050, { x: 400, y: 300 });
	});

	afterEach(() => mounted.stop());

	it("says why once the files are let go", () => {
		send(inside, "dragleave", 1_100);
		expect(useTransfersStore().dropHover).toBeNull();
		send(inside, "mousemove", 1_120, { x: 400, y: 300 });
		expect(useTransfersStore().refusal).toMatchObject({
			paneId: "p1",
			channelId: C,
			reason: "off",
		});
	});

	it("says why for a leave that names the point, as other browsers may send", () => {
		send(inside, "dragleave", 1_100, { x: 400, y: 300 });
		expect(shown()).toBe("off");
	});

	it("says nothing for files carried out of the window, nor when the mouse comes back later", () => {
		send(inside, "dragleave", 1_100);
		expect(shown()).toBeNull();
		send(inside, "mousemove", 3_000, { x: 400, y: 300 });
		expect(shown()).toBeNull();
	});

	it("goes by the first mouse move alone, up to 100 ms after the leave", () => {
		send(inside, "dragleave", 1_100);
		send(outside, "mousemove", 1_120, { x: 900, y: 300 });
		send(inside, "mousemove", 1_130, { x: 400, y: 300 });
		expect(shown()).toBeNull();

		send(inside, "dragenter", 2_000, { x: 400, y: 300 });
		send(inside, "dragleave", 2_100);
		send(inside, "mousemove", 2_201, { x: 400, y: 300 });
		expect(shown()).toBeNull();

		send(inside, "dragenter", 3_000, { x: 400, y: 300 });
		send(inside, "dragleave", 3_100);
		send(inside, "mousemove", 3_200, { x: 400, y: 300 });
		expect(shown()).toBe("off");
	});

	it("says nothing for a leave that names a point outside the terminal", () => {
		send(inside, "dragleave", 1_100, { x: 1_200, y: 300 });
		expect(shown()).toBeNull();
	});

	it("says nothing for files carried out of a terminal that covers the page's corner", () => {
		vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
		send(inside, "dragleave", 1_100);
		expect(shown()).toBeNull();
	});

	it("says nothing for files carried to another part of the page", () => {
		send(inside, "dragleave", 1_100, { x: 400, y: 300, relatedTarget: outside });
		send(outside, "mousemove", 1_120, { x: 900, y: 300 });
		expect(shown()).toBeNull();
	});

	it("says nothing when the mouse is found elsewhere on the page, or still holds its button", () => {
		send(inside, "dragleave", 1_100);
		send(outside, "mousemove", 1_120, { x: 900, y: 300 });
		expect(shown()).toBeNull();
		send(inside, "dragenter", 2_000, { x: 400, y: 300 });
		send(inside, "dragleave", 2_100);
		send(inside, "mousemove", 2_120, { x: 400, y: 300, buttons: 1 });
		expect(shown()).toBeNull();
	});

	// Escape ends the drag with the button still held: no move comes until it is released.
	it("says nothing for a drag cancelled with Escape, the button released a moment later", () => {
		send(inside, "dragleave", 1_100);
		send(inside, "mousemove", 1_250, { x: 400, y: 300 });
		expect(shown()).toBeNull();
	});

	it("says nothing once its pane is gone", () => {
		send(inside, "dragleave", 1_100);
		mounted.stop();
		send(inside, "mousemove", 1_120, { x: 400, y: 300 });
		expect(shown()).toBeNull();
	});

	it("goes by the drag that ended last", () => {
		send(inside, "dragleave", 1_100);
		send(inside, "dragenter", 1_150, { x: 400, y: 300 });
		send(inside, "mousemove", 1_160, { x: 400, y: 300 });
		expect(shown()).toBeNull();
	});
});

describe("the files panel's list and its folder rows", () => {
	it("takes files for the folder shown, or the folder row under them, even with transfer_drop off", () => {
		useTransfersStore().setTerminalSettings(C, {
			drop: "off",
			confirmDrop: true,
			onConflict: "ask",
			ended: false,
		});
		const row = useUploadDrop(() => ({
			kind: "folder",
			channelId: C,
			paneId: null,
			dir: "/home/pi/src",
			folder: "src",
		}));
		const { event } = dragEvent(["Files"]);
		expect(row.onDragOver(event)).toBe(true);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(useTransfersStore().dropHover).toMatchObject({
			place: "panel",
			folder: "src",
			dir: "/home/pi/src",
			origin: "folder",
		});
	});

	it("refuses a reader there too", () => {
		useWriteLockStore().handleWriteLock(C, "01ARZ3NDEKTSV4RRFFQ69G5FOT");
		const list = useUploadDrop(() => ({
			kind: "panel",
			channelId: C,
			paneId: null,
			dir: "/home/pi",
			folder: null,
		}));
		const { event, dataTransfer } = dragEvent(["Files"]);
		list.onDragOver(event);
		expect(dataTransfer.dropEffect).toBe("none");
		expect(event.preventDefault).not.toHaveBeenCalled();
	});
});
