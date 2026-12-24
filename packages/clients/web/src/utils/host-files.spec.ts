/**
 * The hub's files routes as the panel asks them (#832, #836): what a listing's entries become in
 * the client, through `listHostFiles` and the hub's answer; and a folder's whole tree, asked of the
 * hub by a browser and through the shell's own command by the desktop (#840).
 */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

const mocks = vi.hoisted(() => ({
	hubFetch: vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>(),
	invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
	tauri: false,
}));

vi.mock("./hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));
vi.mock("./hub-url.js", () => ({ hubBaseUrl: () => "https://127.0.0.1:4100" }));

vi.mock("./tauri-runtime.js", () => ({ isTauriRuntime: () => mocks.tauri }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { listHostFiles, readHostTree } from "./host-files.js";

const CHANNEL = "01ARZ3NDEKTSV4RRFFQ69G5FAA";

function answers(body: unknown): void {
	mocks.hubFetch.mockResolvedValue(
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		}),
	);
}

beforeEach(() => {
	setActivePinia(createPinia());
	mocks.hubFetch.mockReset();
	mocks.invoke.mockReset();
	mocks.tauri = false;
});

describe("listHostFiles", () => {
	it("translates an unavailable listing with no hub diagnostic", async () => {
		mocks.hubFetch.mockResolvedValue(new Response("Bad gateway", { status: 502 }));
		const answer = await listHostFiles(CHANNEL, "/home/pi", false);
		expect(answer).toEqual({ ok: false, code: "HTTP_502", message: "The hub answered 502" });
		await useDisplayLanguageStore().choose("fr");
		expect(answer).toEqual({
			ok: false,
			code: "HTTP_502",
			message: "Le hub a répondu avec le statut 502",
		});
	});

	it("reads why the fallback folder did not open, and leaves out a reason it does not know", async () => {
		const home = {
			path: "/home/pi",
			entries: [],
			truncated: 0,
			start: "home",
			fallback_problem: "The fallback folder /nope cannot be opened: it does not exist",
		};
		answers({ ...home, fallback_error: { path: "/nope", code: "NOT_FOUND" } });
		const known = await listHostFiles(CHANNEL, undefined, false);
		expect(known).toMatchObject({
			ok: true,
			value: {
				fallbackProblem: "The fallback folder /nope cannot be opened: it does not exist",
				fallbackError: { path: "/nope", code: "NOT_FOUND" },
			},
		});
		const relative = { path: "~/x", code: "UNSUPPORTED_PATH", detail: "it is not absolute" };
		answers({ ...home, fallback_error: relative });
		expect(await listHostFiles(CHANNEL, undefined, false)).toMatchObject({
			value: { fallbackError: relative },
		});
		answers({ ...home, fallback_error: { path: "/nope", code: "SOMETHING_NEWER" } });
		const newer = await listHostFiles(CHANNEL, undefined, false);
		expect(newer.ok && "fallbackError" in newer.value).toBe(false);
		expect(newer).toMatchObject({
			value: { fallbackProblem: "The fallback folder /nope cannot be opened: it does not exist" },
		});
	});

	it("reads each entry's mode, null when the hub sends none", async () => {
		answers({
			path: "/home/pi",
			entries: [
				{ name: "src", kind: "directory", size: null, mtime: null, mode: 16877 },
				// What a hub without permissions answers: no mode at all.
				{ name: "notes.md", kind: "file", size: 10, mtime: null },
			],
			truncated: 0,
		});

		const answer = await listHostFiles(CHANNEL, "/home/pi", false);
		expect(answer).toEqual({
			ok: true,
			value: {
				path: "/home/pi",
				entries: [
					{
						name: "src",
						kind: "directory",
						size: null,
						mtime: null,
						mode: 16877,
						attributes: null,
						owner: null,
						group: null,
					},
					{
						name: "notes.md",
						kind: "file",
						size: 10,
						mtime: null,
						mode: null,
						attributes: null,
						owner: null,
						group: null,
					},
				],
				truncated: 0,
			},
		});
	});

	it("reads each entry's owner, group and attributes, null when the hub sends none", async () => {
		answers({
			path: "C:\\x",
			entries: [
				{
					name: "boot.ini",
					kind: "file",
					size: 1,
					mtime: null,
					mode: null,
					attributes: 33,
					owner: "o",
					group: "g",
				},
				// What a hub that lists without the agent answers: none of the three.
				{ name: "old.txt", kind: "file", size: 1, mtime: null, mode: null },
				{
					name: "odd.txt",
					kind: "file",
					size: 1,
					mtime: null,
					mode: null,
					attributes: "33",
					owner: 7,
					group: false,
				},
			],
			truncated: 0,
		});
		const answer = await listHostFiles(CHANNEL, "C:\\x", false);
		if (!answer.ok) throw new Error(answer.message);
		expect(
			answer.value.entries.map(({ name, attributes, owner, group }) => ({
				name,
				attributes,
				owner,
				group,
			})),
		).toEqual([
			{ name: "boot.ini", attributes: 33, owner: "o", group: "g" },
			{ name: "old.txt", attributes: null, owner: null, group: null },
			{ name: "odd.txt", attributes: null, owner: null, group: null },
		]);
	});
});

describe("readHostTree", () => {
	const TREE = {
		path: "/srv/www",
		entries: [
			{ rel_path: "img", kind: "directory", size: null, mtime: null },
			{ rel_path: "img/a.png", kind: "file", size: 12, mtime: "2026-12-24T10:00:00.000Z" },
			{
				rel_path: "secret",
				kind: "unreadable",
				size: null,
				mtime: null,
				code: "PERMISSION_DENIED",
			},
		],
	};
	const READ = {
		ok: true,
		value: {
			entries: [
				{ relPath: "img", kind: "directory", size: null },
				{ relPath: "img/a.png", kind: "file", size: 12 },
				{ relPath: "secret", kind: "unreadable", size: null, code: "PERMISSION_DENIED" },
			],
		},
	};
	/** What the shell answers: the hub's status in two bytes, then its answer. */
	const shellAnswer = (status: number, body: unknown): ArrayBuffer => {
		const text = new TextEncoder().encode(JSON.stringify(body));
		const bytes = new Uint8Array(2 + text.length);
		new DataView(bytes.buffer).setUint16(0, status);
		bytes.set(text, 2);
		return bytes.buffer;
	};
	const read = (signal = new AbortController().signal) => readHostTree("H", "/srv/www", signal);

	it("asks the hub from a browser, and leaves with the signal", async () => {
		useAuthStore().token = "BEARER";
		answers(TREE);
		const { signal } = new AbortController();
		expect(await read(signal)).toEqual(READ);
		const [url, init] = mocks.hubFetch.mock.calls[0] ?? [];
		expect(url).toBe("https://127.0.0.1:4100/api/hosts/H/files/tree?path=%2Fsrv%2Fwww");
		expect(init).toEqual({ headers: { Authorization: "Bearer BEARER" }, signal });
	});

	it("asks the shell from the desktop, whose other requests end too soon", async () => {
		mocks.tauri = true;
		mocks.invoke.mockResolvedValueOnce(shellAnswer(200, TREE));
		expect(await read()).toEqual(READ);
		expect(mocks.invoke.mock.calls).toEqual([
			["read_host_tree", { hostId: "H", path: "/srv/www", readId: expect.any(String) }],
		]);
		expect(mocks.hubFetch).not.toHaveBeenCalled();
	});

	it("gives the hub's refusal and the shell's failure as answers", async () => {
		mocks.tauri = true;
		mocks.invoke.mockResolvedValueOnce(
			shellAnswer(413, { error: { code: "TOO_MANY_ITEMS", message: "x" } }),
		);
		expect(await read()).toMatchObject({ ok: false, code: "TOO_MANY_ITEMS" });
		mocks.invoke.mockRejectedValueOnce("the hub is not there");
		expect(await read()).toMatchObject({ ok: false, code: "HUB_UNREACHABLE" });
	});

	it("stops the shell's reading when it is left, once, and not after its end", async () => {
		mocks.tauri = true;
		let end: (error: unknown) => void = () => undefined;
		mocks.invoke.mockImplementation((command) =>
			command === "read_host_tree"
				? new Promise((_, reject) => {
						end = reject;
					})
				: Promise.resolve(null),
		);
		const left = new AbortController();
		const reading = read(left.signal);
		await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
		left.abort();
		expect(mocks.invoke.mock.calls[1]).toEqual([
			"cancel_host_tree",
			{ readId: mocks.invoke.mock.calls[0]?.[1]?.readId },
		]);
		end("cancelled");
		expect(await reading).toMatchObject({ ok: false });
		mocks.invoke.mockReset().mockResolvedValue(shellAnswer(200, TREE));
		const done = new AbortController();
		await read(done.signal);
		done.abort();
		expect(mocks.invoke).toHaveBeenCalledTimes(1);
	});

	it("asks the shell for nothing when it is left before the shell is reached", async () => {
		mocks.tauri = true;
		mocks.invoke.mockReset().mockResolvedValue(shellAnswer(200, TREE));
		const left = new AbortController();
		const reading = read(left.signal);
		left.abort();
		expect(await reading).toMatchObject({ ok: false });
		expect(mocks.invoke).not.toHaveBeenCalled();
	});
});
