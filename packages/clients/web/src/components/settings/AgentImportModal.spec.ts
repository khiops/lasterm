/**
 * The agent import dialog from the keyboard (#637). Teleported out of Settings, none of the
 * panel's keys reached it: Esc did nothing, and Tab walked out behind it. It is a modal dialog now:
 * the keyboard goes into it, Esc closes it and gives the keyboard back, and Tab stays inside.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useAgentManagerStore } from "../../stores/agent-manager.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import AgentImportModal from "./AgentImportModal.vue";

let app: App | null = null;
let root: HTMLElement;
let opener: HTMLButtonElement;
const show = ref(false);

beforeEach(() => {
	setActivePinia(createPinia());
	show.value = false;
	opener = document.createElement("button");
	document.body.appendChild(opener);
	opener.focus();
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
});

async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) await nextTick();
}

function mountDialog() {
	const close = vi.fn(() => {
		show.value = false;
	});
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(AgentImportModal, { show: show.value, onClose: close }) });
	const pinia = createPinia();
	app.use(pinia);
	app.mount(root);
	return { close, agents: useAgentManagerStore(pinia), language: useDisplayLanguageStore(pinia) };
}

describe("AgentImportModal", () => {
	it("takes the keyboard on open, closes on Esc, and gives the keyboard back", async () => {
		const { close } = mountDialog();
		show.value = true;
		await settle();
		const dialog = document.querySelector(".agent-import-dialog") as HTMLElement;
		expect(dialog.contains(document.activeElement)).toBe(true);
		const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		document.activeElement?.dispatchEvent(esc);
		await settle();
		expect(close).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(opener);
	});

	it("closes on its cross, named, and gives the keyboard back", async () => {
		const { close } = mountDialog();
		show.value = true;
		await settle();
		const cross = document.querySelector<HTMLElement>(
			'[role="dialog"] button[aria-label="Close agent import"]',
		);
		if (cross === null) throw new Error("no cross");
		cross.focus();
		cross.click();
		await settle();
		expect(close).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(opener);
	});

	it("keeps Tab inside", async () => {
		mountDialog();
		show.value = true;
		await settle();
		const dialog = document.querySelector(".agent-import-dialog") as HTMLElement;
		const back = new KeyboardEvent("keydown", {
			key: "Tab",
			shiftKey: true,
			bubbles: true,
			cancelable: true,
		});
		document.activeElement?.dispatchEvent(back);
		await settle();
		expect(back.defaultPrevented).toBe(true);
		expect(dialog.contains(document.activeElement)).toBe(true);
	});

	// They were clickable divs: only the mouse could choose a file.
	it("chooses each file from its drop zone with Enter or Space, as with a click", async () => {
		mountDialog();
		show.value = true;
		await settle();
		const zones = [...document.querySelectorAll<HTMLElement>(".drop-zone")];
		expect(zones).toHaveLength(2);
		for (const zone of zones) {
			expect(zone.getAttribute("role")).toBe("button");
			expect(zone.tabIndex).toBe(0);
			const input = zone.querySelector('input[type="file"]') as HTMLInputElement;
			const opened = vi.spyOn(input, "click").mockImplementation(() => {});
			for (const key of ["Enter", " "]) {
				const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
				zone.dispatchEvent(event);
				expect(event.defaultPrevented, key).toBe(true);
			}
			expect(opened).toHaveBeenCalledTimes(2);
		}
	});

	it("asks again for the confirmation when a file to import changes", async () => {
		const { agents } = mountDialog();
		agents.targets = [
			{
				os: "linux",
				arch: "arm64",
				triple: "aarch64-unknown-linux-musl",
				status: "missing",
				expectedVersion: "0.27.3",
			},
		];
		show.value = true;
		await settle();
		const dialog = document.querySelector(".agent-import-dialog") as HTMLElement;
		const [binary, manifest] = [
			...dialog.querySelectorAll<HTMLInputElement>('input[type="file"]'),
		] as [HTMLInputElement, HTMLInputElement];
		const box = dialog.querySelector(".attestation input") as HTMLInputElement;
		const submit = [...dialog.querySelectorAll<HTMLButtonElement>("button")].at(-1);
		const choose = async (input: HTMLInputElement, files: File[]): Promise<void> => {
			Object.defineProperty(input, "files", { configurable: true, value: files });
			input.dispatchEvent(new Event("change"));
			await settle();
		};
		const tick = async (): Promise<void> => {
			box.click();
			await settle();
		};
		const drop = async (zone: number, file: File): Promise<void> => {
			const event = new Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
			dialog.querySelectorAll(".drop-zone")[zone]?.dispatchEvent(event);
			await settle();
		};
		const agent = (content: string) => new File([content], "lasterm-agent-linux-arm64");
		const sums = (content: string) => new File([content], "SHA256SUMS-0.27.3.txt");
		await choose(binary, [agent("one")]);
		await choose(manifest, [sums("one")]);
		// The same name again is another file all the same.
		for (const [what, change, complete] of [
			["binary replaced", () => choose(binary, [agent("two")])],
			["manifest replaced", () => choose(manifest, [sums("two")])],
			["binary dropped", () => drop(0, agent("three"))],
			["manifest dropped", () => drop(1, sums("three"))],
			["binary removed", () => choose(binary, []), () => choose(binary, [agent("four")])],
			["manifest removed", () => choose(manifest, []), () => choose(manifest, [sums("four")])],
		] as [string, () => Promise<void>, (() => Promise<void>)?][]) {
			await tick();
			expect([box.checked, submit?.disabled], `before: ${what}`).toEqual([true, false]);
			await change();
			expect([box.checked, submit?.disabled], what).toEqual([false, true]);
			if (complete === undefined) continue;
			await tick();
			expect([box.checked, submit?.disabled], `ticked, ${what}`).toEqual([true, true]);
			await complete();
			expect([box.checked, submit?.disabled], `added after: ${what}`).toEqual([false, true]);
		}
		await tick();
		expect([box.checked, submit?.disabled]).toEqual([true, false]);
	});

	it("localizes consent and rejection without changing the selected agent, files, or diagnostic", async () => {
		const { agents, language } = mountDialog();
		agents.targets = [
			{
				os: "linux",
				arch: "arm64",
				triple: "aarch64-unknown-linux-musl",
				status: "missing",
				expectedVersion: "0.27.3",
			},
		];
		const importAgent = vi.spyOn(agents, "importAgent").mockResolvedValue({
			code: "CHECKSUM_MISMATCH",
			message: "<file> expected deadbeef, found {status}",
			verified: false,
		});
		show.value = true;
		await settle();
		try {
			await language.choose("fr");
			await settle();
			const dialog = document.querySelector(".agent-import-dialog") as HTMLElement;
			expect(
				document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent?.trim(),
			).toBe("Importer un agent");
			expect(dialog.querySelector(".attestation")?.textContent).toContain(
				"Elle ne prouve pas l’authenticité du binaire.",
			);
			expect(dialog.querySelectorAll(".drop-filename")[1]?.textContent?.trim()).toBe(
				"Choisir ou déposer SHA256SUMS-0.27.3.txt",
			);
			const binary = new File(["binary"], "lasterm-agent-linux-arm64");
			const manifest = new File(["hash"], "SHA256SUMS-0.27.3.txt");
			const pickers = [...dialog.querySelectorAll<HTMLInputElement>('input[type="file"]')];
			for (const [index, file] of [binary, manifest].entries()) {
				const input = pickers[index]!;
				Object.defineProperty(input, "files", { configurable: true, value: [file] });
				input.dispatchEvent(new Event("change"));
			}
			await settle();
			const [submit, before] = [...dialog.querySelectorAll<HTMLButtonElement>("button")].reverse();
			expect([before, submit].map((b) => [b?.textContent?.trim(), b?.className])).toEqual([
				["Fermer", expect.stringContaining("app-button--ordinary")],
				["Importer", expect.stringContaining("app-button--main")],
			]);
			if (submit === undefined) throw new Error("no Import");
			expect(submit.disabled).toBe(true);
			dialog.querySelector<HTMLInputElement>(".attestation input")?.click();
			await settle();
			submit.click();
			await settle();
			expect(importAgent).toHaveBeenCalledExactlyOnceWith({
				binary,
				manifest,
				os: "linux",
				arch: "arm64",
				version: "0.27.3",
				attested: true,
			});
			const result = dialog.querySelector(".import-result");
			expect(result?.querySelector("strong")?.textContent?.trim()).toBe(
				"Échec de la vérification de la somme de contrôle (CHECKSUM_MISMATCH)",
			);
			expect(result?.querySelector("span")?.textContent?.trim()).toBe(
				"<file> expected deadbeef, found {status}",
			);
		} finally {
			await language.choose("system");
		}
	});
});
