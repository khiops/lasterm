/**
 * What the page asks of the desktop shell's downloads (#840), and what it hears, in the shell's
 * own words: its commands, their arguments and its event, written out.
 */
import { describe, expect, it, vi } from "vitest";
import { type DownloadsUpdate, downloadsEngine } from "./desktop-downloads.js";
import type { PlanItem } from "./download-plan.js";

const PLAN: readonly PlanItem[] = [
	{ source: "/srv/www", path: "www", kind: "folder", size: null },
	{ source: "/srv/www/a:b", path: "www/a_b", kind: "folder", size: null },
	{ source: "/srv/www/a:b/x.txt", path: "www/a_b/x.txt", kind: "file", size: 12 },
	{ source: "/srv/notes.md", path: "notes.md", kind: "file", size: 0 },
];
const SHELL_PLAN = [
	{ name: "www", parent: null, kind: "directory", source: "/srv/www", size: null },
	{ name: "a_b", parent: 0, kind: "directory", source: "/srv/www/a:b", size: null },
	{ name: "x.txt", parent: 1, kind: "file", source: "/srv/www/a:b/x.txt", size: 12 },
	{ name: "notes.md", parent: null, kind: "file", source: "/srv/notes.md", size: 0 },
];

function shellAnswering(answers: Record<string, unknown>) {
	const invoke = vi.fn(async (command: string, _args?: unknown) => answers[command] ?? null);
	let handler: (payload: unknown) => void = () => undefined;
	const listen = vi.fn(async (_event: string, on: (payload: unknown) => void) => {
		handler = on;
		return () => undefined;
	});
	return {
		engine: downloadsEngine(async () => ({ invoke, listen })),
		invoke,
		listen,
		emit: (payload: unknown) => handler(payload),
	};
}

describe("the desktop shell's downloads", () => {
	it("counts a plan, each item naming its folder by its place", async () => {
		const { engine, invoke } = shellAnswering({
			count_download: { count_id: "N1", existing: [3], other_kind: [0] },
		});
		expect(await engine.count("D1", PLAN)).toEqual({
			id: "N1",
			taken: [
				{ index: 3, by: "file" },
				{ index: 0, by: "other-kind" },
			],
		});
		expect(invoke.mock.calls).toEqual([["count_download", { folderId: "D1", items: SHELL_PLAN }]]);
	});

	it.each([
		["replace", "replace"],
		["keep-both", "keep_both"],
		["skip", "skip"],
		["ask", null],
		[null, null],
	] as const)("starts with the answer %s about the names taken as %s", async (existing, said) => {
		const { engine, invoke } = shellAnswering({});
		await engine.start({
			folderId: "D1",
			countId: "N1",
			hostId: "H",
			hostLabel: "raspberrypi",
			channelId: "C",
			label: "4 items",
			items: PLAN,
			existing,
		});
		expect(invoke.mock.calls).toEqual([
			[
				"start_host_download",
				{
					request: {
						folder_id: "D1",
						label: "4 items",
						host_id: "H",
						host_name: "raspberrypi",
						terminal: "C",
						items: SHELL_PLAN,
						count_id: "N1",
						existing: said,
					},
				},
			],
		]);
	});

	it("offers a folder, and takes another or a file's name from the system's dialogs", async () => {
		const { engine } = shellAnswering({
			download_destination: { folder_id: "D1", display: "C:\\Users\\pi\\Downloads" },
			pick_download_file: { folder_id: "D2", display: "D:\\Backup", name: "renamed.log" },
		});
		expect(await engine.offerFolder()).toEqual({ id: "D1", path: "C:\\Users\\pi\\Downloads" });
		expect(await engine.chooseFile("trace.log")).toEqual({
			folder: { id: "D2", path: "D:\\Backup" },
			name: "renamed.log",
		});
		expect(await engine.chooseFolder()).toBeNull();
	});

	it("hears a change in the shell's words", async () => {
		const { engine, listen, emit } = shellAnswering({});
		const heard: DownloadsUpdate[] = [];
		await engine.follow((update) => heard.push(update));
		expect(listen.mock.calls[0]?.[0]).toBe("downloads-changed");
		emit({
			rev: 3,
			removed: ["old"],
			notices: false,
			downloads: [
				{
					id: "a",
					host_id: "H",
					waits_for: "file_transfer",
					under_way: 1,
					to_fetch: true,
					items: [
						{ item: 0, state: "under_way", question: null },
						{ item: 1, state: "asking", question: { number: 4, can_replace: true } },
					],
				},
			],
		});
		expect(heard).toEqual([
			{
				rev: 3,
				removed: ["old"],
				notices: false,
				downloads: [
					{
						id: "a",
						hostId: "H",
						waitsFor: "file_transfer",
						underWay: 1,
						toFetch: true,
						items: [
							{ item: 0, state: "under_way", question: null },
							{ item: 1, state: "asking", question: { number: 4, canReplace: true } },
						],
					},
				],
			},
		]);
	});

	it("gives its orders and settings", async () => {
		const { engine, invoke } = shellAnswering({});
		await engine.order("a", { order: "cancel", items: [2] });
		await engine.setSettings(3, 0);
		await engine.reveal("a");
		expect(invoke.mock.calls).toEqual([
			["order_download", { id: "a", order: { order: "cancel", items: [2] } }],
			["set_download_settings", { maxConcurrent: 3, keepDays: 0 }],
			["reveal_download", { id: "a" }],
		]);
	});
});
