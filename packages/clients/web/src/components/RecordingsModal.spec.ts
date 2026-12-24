// AC-UI-LIST (#80): the list, Discard behind a confirmation, the privacy line.
// New file: the modal is new.
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";

vi.mock("../utils/hub-fetch.js", () => ({
	hubFetch: vi.fn(async () => Response.json({ recordings: [], used_bytes: 0, cap_bytes: 0 })),
}));

import { useDisplayLanguageStore } from "../stores/display-language.js";
import { type RecordingRow, useRecordingsStore } from "../stores/recordings.js";
import RecordingsModal from "./RecordingsModal.vue";

let app: App | null = null;

const ROW: RecordingRow = {
	id: "01K80REC000000000000000000",
	channel_id: "ch-1",
	host_label: "pi",
	title: "build",
	started_at: "2026-11-22T10:00:00.000Z",
	ended_at: "2026-11-22T10:05:00.000Z",
	end_reason: "exited",
	cols: 80,
	rows: 24,
	duration_ms: 300_000,
	bytes: 2048,
};

function buttonByText(text: string): HTMLButtonElement | undefined {
	return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent?.trim() === text,
	);
}

describe("RecordingsModal", () => {
	let store: ReturnType<typeof useRecordingsStore>;

	beforeEach(async () => {
		const pinia = createPinia();
		setActivePinia(pinia);
		store = useRecordingsStore();
		vi.spyOn(store, "refresh").mockResolvedValue();
		store.rows = [ROW];
		store.usedBytes = 3072;
		store.capBytes = 1024 * 1024;
		const root = document.createElement("div");
		document.body.appendChild(root);
		app = createApp({ render: () => h(RecordingsModal) });
		app.use(pinia);
		app.mount(root);
		await nextTick();
	});

	afterEach(() => {
		app?.unmount();
		app = null;
		document.body.replaceChildren();
	});

	it("lists what waits, and says what a recording holds", () => {
		const text = document.body.textContent ?? "";
		expect(text).toContain("build");
		expect(text).toContain("pi");
		expect(text).toContain(
			"A recording holds everything the terminal printed, secrets included. It stays on this computer.",
		);
	});

	it("gives sizes in the units of the display language", async () => {
		const textOf = (selector: string) =>
			document.querySelector(selector)?.textContent?.replace(/[\u00a0\u202f]/g, " ") ?? "";
		expect(textOf(".rec-row__meta")).toContain("2 KB");
		expect(textOf(".rec-usage")).toContain("3 KB of 1 MB");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(textOf(".rec-row__meta")).toContain("2 Ko");
		expect(textOf(".rec-usage")).toContain("3 Ko sur 1 Mo");
	});

	// Mutation caught: Discard without a confirmation.
	// AC-UI-SAVE / order. Mutation caught: Save… treating an open recording as ended.
	it.each([
		["an open recording as open", null, true],
		["an ended one as ended", "2026-11-22T10:05:00.000Z", false],
	])("saves %s, in the click itself", async (_label, endedAt, isOpen) => {
		store.rows = [{ ...ROW, ended_at: endedAt }];
		await nextTick();
		const save = vi.spyOn(store, "save").mockResolvedValue();
		buttonByText("Save…")?.click();
		expect(save).toHaveBeenCalledWith(
			{ id: ROW.id, title: "build", startedAt: "2026-11-22T10:00:00.000Z" },
			isOpen,
		);
	});

	it("discards only after asking", async () => {
		const discard = vi.spyOn(store, "discard").mockResolvedValue(true);
		buttonByText("Discard")?.click();
		await nextTick();
		await nextTick();
		expect(discard).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain(
			"Delete it from this computer? This cannot be undone.",
		);
		// The question opens on Keep: Enter keeps the recording.
		expect(document.activeElement).toBe(buttonByText("Keep"));
		buttonByText("Keep")?.click();
		await nextTick();
		await nextTick();
		expect(discard).not.toHaveBeenCalled();
		// The keyboard is back on what asked, not lost with Keep.
		expect(document.activeElement).toBe(buttonByText("Discard"));

		buttonByText("Discard")?.click();
		await nextTick();
		await nextTick();
		document.querySelector<HTMLButtonElement>(".rec-row__confirm .btn-danger")?.click();
		await nextTick();
		expect(discard).toHaveBeenCalledWith(ROW.id);
	});

	it("leaves the keyboard in the dialog once its row is gone", async () => {
		vi.spyOn(store, "discard").mockImplementation(async () => {
			store.rows = [];
			return true;
		});
		buttonByText("Discard")?.click();
		await nextTick();
		await nextTick();
		document.querySelector<HTMLButtonElement>(".rec-row__confirm .btn-danger")?.click();
		await vi.waitFor(() => expect(document.activeElement).toBe(buttonByText("Close")));
	});

	// AC-PLAYER-CONTROLS / get-only: replaying asks the export with GETs only, and stops nothing.
	it("replays with GETs only, even an open recording", async () => {
		const { hubFetch } = await import("../utils/hub-fetch.js");
		const fetched = vi.mocked(hubFetch);
		fetched.mockClear();
		store.rows = [{ ...ROW, ended_at: null, end_reason: null }];
		await nextTick();
		buttonByText("Replay")?.click();
		await new Promise((r) => setTimeout(r, 0));
		await nextTick();
		const methods = fetched.mock.calls.map(
			([, init]) => (init as RequestInit | undefined)?.method ?? "GET",
		);
		expect(methods.length).toBeGreaterThan(0);
		expect(methods.every((m) => m === "GET")).toBe(true);
	});

	// AC-PLAYER-PARSE / too-large. Mutation caught: the file read before its size is checked.
	it("refuses a file over 1 GiB without reading it", async () => {
		const input = document.querySelector<HTMLInputElement>(".rec-file");
		const file = new File(["x"], "big.cast");
		Object.defineProperty(file, "size", { value: 1024 * 1024 * 1024 + 1 });
		// The player reads a file through its stream: the size is checked before any read.
		const read = vi.spyOn(file, "stream");
		Object.defineProperty(input, "files", { value: [file], configurable: true });
		input?.dispatchEvent(new Event("change"));
		await nextTick();
		await nextTick();
		expect(read).not.toHaveBeenCalled();
		expect(document.querySelector(".player")).toBeNull();
		expect(document.body.textContent).toContain("This file is larger than 1 GiB");
	});

	it("says full when the space is used up", async () => {
		store.usedBytes = store.capBytes;
		await nextTick();
		expect(document.querySelector(".rec-usage--full")?.textContent).toContain("Full");
	});
});
