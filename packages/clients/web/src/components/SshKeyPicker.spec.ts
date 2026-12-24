/**
 * The SSH key picker's upload into the folder it shows (#768): the hub reads
 * only the multipart fields that precede the file, so `dir` must come first.
 *
 * Mounted with its real stores. Only the requests to the hub are stood in for,
 * at fetch, which is what hubFetch calls outside the desktop.
 */
import type { SshKeyEntry } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import SshKeyPicker from "./SshKeyPicker.vue";

let app: App | null = null;
let root: HTMLElement;

function listing(entries: SshKeyEntry[]): Response {
	return new Response(JSON.stringify({ path: "", entries }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function openPicker(modelValue?: string) {
	const pinia = createPinia();
	setActivePinia(pinia);
	const show = ref(false);
	const select = vi.fn();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () =>
			h(SshKeyPicker, {
				modelValue,
				show: show.value,
				"onUpdate:modelValue": select,
			}),
	});
	app.use(pinia);
	app.mount(root);
	show.value = true;
	await nextTick();
	await settle();
	return { language: useDisplayLanguageStore(pinia), select };
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
});

describe("SshKeyPicker upload (#768)", () => {
	it("sends the folder it shows as dir, before the file", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(listing([{ name: "work", type: "directory", items: 0 }]))
			.mockResolvedValueOnce(listing([]))
			.mockResolvedValueOnce(new Response(JSON.stringify({ name: "id_ed25519" }), { status: 200 }))
			.mockResolvedValue(listing([]));
		await openPicker();

		document.body.querySelector<HTMLElement>(".key-card--dir")?.click();
		await nextTick();
		await settle();

		const input = document.body.querySelector<HTMLInputElement>(
			".ssh-picker-dialog input[type='file']",
		);
		if (!input) throw new Error("no file input");
		const key = new File(["key"], "id_ed25519");
		Object.defineProperty(input, "files", { value: [key], configurable: true });
		input.dispatchEvent(new Event("change"));
		await settle();

		const upload = fetchSpy.mock.calls.find(([, init]) => init?.method === "POST");
		const body = upload?.[1]?.body;
		expect(body).toBeInstanceOf(FormData);
		const form = body as FormData;
		expect([...form.keys()]).toEqual(["dir", "file"]);
		expect(form.get("dir")).toBe("work");
	});

	it("changes the picker language without reloading the directory or changing the selected key", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(listing([{ name: "work", type: "directory", items: 1 }]))
			.mockResolvedValueOnce(listing([{ name: "id_ed25519", type: "key" }]));
		const { language, select } = await openPicker("~/.ssh/work/id_ed25519");
		document.body.querySelector<HTMLElement>(".key-card--dir")?.click();
		await settle();
		try {
			await language.choose("de");
			await nextTick();
			const picker = document.body.querySelector(".ssh-picker-dialog");
			expect(picker?.querySelector("h2")?.textContent).toBe("SSH-Schlüsselauswahl");
			expect(picker?.querySelector(".ssh-picker-breadcrumb")?.textContent).toContain("~/.ssh");
			const key = picker?.querySelector<HTMLElement>(".key-card--selected");
			expect(key?.textContent).toContain("id_ed25519");
			expect(key?.classList).toContain("surface-row--selected");
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			key?.click();
			expect(select).toHaveBeenCalledExactlyOnceWith("~/.ssh/work/id_ed25519");
		} finally {
			await language.choose("system");
		}
	});
});

it("SshKeyPicker ends with Close, then the upload, both ordinary", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(listing([]));
	await openPicker();
	expect(
		[...document.body.querySelectorAll(".dialog-frame__buttons .app-button")].map((button) => [
			button.textContent?.trim(),
			/app-button--(main|ordinary|quiet|danger)/.exec(button.className)?.[1],
		]),
	).toEqual([
		["Close", "ordinary"],
		["+ Upload key", "ordinary"],
	]);
});
