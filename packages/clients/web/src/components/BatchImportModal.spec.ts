import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import BatchImportModal from "./BatchImportModal.vue";

let app: App | null = null;
let root: HTMLElement;

function mountModal() {
	const pinia = createPinia();
	setActivePinia(pinia);
	const show = ref(false);
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		setup: () => () =>
			h(BatchImportModal, {
				show: show.value,
				"onUpdate:show": (value: boolean) => (show.value = value),
			}),
	});
	app.use(pinia);
	app.mount(root);
	show.value = true;
	return nextTick();
}

function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function sshConfigResponse(): Response {
	return new Response(
		JSON.stringify({
			entries: [
				{
					name: "app",
					hostname: "10.0.0.8",
					port: 22,
					user: null,
					identity_file: null,
					proxy_jump: null,
					is_git_host: false,
				},
			],
			has_include: false,
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

async function importBody(keepRemoteDaemon: boolean): Promise<Array<Record<string, unknown>>> {
	const fetchSpy = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(sshConfigResponse())
		.mockResolvedValueOnce(new Response(JSON.stringify([{}]), { status: 201 }));
	await mountModal();
	await settle();
	const daemonOption = document.body.querySelector<HTMLInputElement>(
		".remote-daemon-option input[type='checkbox']",
	);
	if (!daemonOption) throw new Error("no remote daemon option");
	expect(daemonOption.checked).toBe(true);
	if (!keepRemoteDaemon) {
		daemonOption.checked = false;
		daemonOption.dispatchEvent(new Event("change"));
		await nextTick();
	}
	const submit = document.body.querySelector<HTMLButtonElement>(".batch-import-modal .btn-primary");
	if (!submit) throw new Error("no import button");
	submit.click();
	await settle();
	const [, init] = fetchSpy.mock.calls[1] ?? [];
	const body = JSON.parse(String(init?.body));
	if (!body || !Array.isArray(body.entries)) throw new Error("no import entries");
	return body.entries;
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
});

describe("BatchImportModal remote daemon choice", () => {
	it("imports every selected host with the disclosed default", async () => {
		expect(await importBody(true)).toEqual([{ name: "app", label: "app", sshRemoteDaemon: true }]);
		expect(document.body.textContent).toContain("30 minutes with no terminal and no hub connected");
	});

	it("imports every selected host with false after the option is unticked", async () => {
		expect(await importBody(false)).toEqual([
			{ name: "app", label: "app", sshRemoteDaemon: false },
		]);
	});

	it("translates the action and an existing conflict while retaining the imported alias", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(sshConfigResponse())
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: { conflicting_labels: ["app"], message: "Duplicate name" },
					}),
					{ status: 409 },
				),
			);
		await mountModal();
		await settle();
		const submit = document.body.querySelector<HTMLButtonElement>(
			".batch-import-modal .btn-primary",
		)!;
		expect(submit.textContent?.trim()).toBe("Import 1 host");
		submit.click();
		await settle();
		expect(document.body.querySelector(".error-banner")?.textContent?.trim()).toBe(
			"These host names already exist: app",
		);
		const language = useDisplayLanguageStore();
		try {
			await language.choose("fr");
			await nextTick();
			expect(submit.textContent?.trim()).toBe("Importer 1 hôte");
			expect(document.body.querySelector(".error-banner")?.textContent?.trim()).toBe(
				"Ces noms d’hôtes existent déjà : app",
			);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
				entries: [{ name: "app", label: "app", sshRemoteDaemon: true }],
			});
		} finally {
			await language.choose("system");
		}
	});
});

it("ends with Cancel, then Import as its one main button", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sshConfigResponse());
	await mountModal();
	await settle();
	expect(
		[...document.body.querySelectorAll(".dialog-frame__buttons button")].map((button) => [
			button.textContent?.trim(),
			/app-button--(main|ordinary|quiet|danger)/.exec(button.className)?.[1],
		]),
	).toEqual([
		["Cancel", "ordinary"],
		["Import 1 host", "main"],
	]);
	expect(document.body.querySelectorAll(".batch-import-modal .app-button--main")).toHaveLength(1);
});

it("takes the keyboard, and gives it back where it was on Escape", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(sshConfigResponse());
	const opener = document.createElement("button");
	document.body.appendChild(opener);
	onTestFinished(() => opener.remove());
	opener.focus();
	await mountModal();
	await settle();
	const dialog = document.body.querySelector(".batch-import-modal");
	expect(dialog?.contains(document.activeElement)).toBe(true);

	document.activeElement?.dispatchEvent(
		new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
	);
	await settle();
	expect(document.body.querySelector(".batch-import-modal")).toBeNull();
	expect(document.activeElement).toBe(opener);
});
