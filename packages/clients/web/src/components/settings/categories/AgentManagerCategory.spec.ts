/**
 * Settings › Agents: what the remote daemon setting says of the process it
 * leaves on another machine (#805), and where a version mismatch sends the user
 * (#936).
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAgentManagerStore } from "../../../stores/agent-manager.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useToastStore } from "../../../stores/toast.js";
import { hubFetch } from "../../../utils/hub-fetch.js";
import AgentManagerCategory from "./AgentManagerCategory.vue";

// No hub: every request the category makes as it opens gets nothing.
vi.mock("../../../utils/hub-fetch.js", () => ({
	hubFetch: vi.fn(async () => new Response("{}", { status: 404 })),
}));

let app: App | null = null;
let root: HTMLElement;

function mount(desktopVersion?: string) {
	const pinia = createPinia();
	setActivePinia(pinia);
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(AgentManagerCategory, { desktopVersion }) });
	app.use(pinia);
	app.mount(root);
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
});

describe("Settings › Agents › Keep an agent running on remote hosts", () => {
	it("says when the agent ends by itself, and that an update replaces it once it runs none of this Lasterm's terminals", async () => {
		mount();
		await nextTick();

		const note = root.querySelector(".daemon-row .daemon-note")?.textContent?.replace(/\s+/g, " ");
		expect(note?.trim()).toBe(
			"Their terminals then survive a dropped connection and a Lasterm restart. It is a process left on the other machine, which ends by itself half an hour after it holds no terminals and no Lasterm is connected to it. After an update, Lasterm replaces it as soon as it runs none of this Lasterm's terminals. On Windows hosts too, where the SSH server lets a process outlive the session; where it does not, terminals end with the connection and the host says why.",
		);
	});
});

describe("Settings › Agents › Agent logs", () => {
	it("no longer has the log files kept, which Settings › Logs holds (#1339)", async () => {
		mount();
		await nextTick();
		expect(root.querySelector("#agent-log-files-kept")).toBe(null);
		expect(root.textContent).toContain("Keep an agent running");
		expect(root.textContent).not.toMatch(/log files/i);
	});
});

describe("Settings › Agents › versions that do not match", () => {
	it("links to the issue that tracks the update path", async () => {
		mount("0.16.0");
		// Every request the category makes as it opens answered.
		for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		useAgentManagerStore().hubVersion = "0.15.1";
		await nextTick();

		const warning = root.querySelector(".version-triplet + .agent-warning");
		expect(warning?.textContent).toContain("versions do not match");
		const links = [...(warning?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [])];
		expect(links.map((a) => [a.textContent?.trim(), a.getAttribute("href")])).toEqual([
			["#94", "https://github.com/khiops/lasterm/issues/94"],
		]);
	});
});

describe("Settings › Agents › Display language", () => {
	it("asks before removing unused agents: Cancel, Escape and a press beside remove nothing, the action removes once", async () => {
		localStorage.setItem("lasterm_token", "test-token");
		mount();
		const language = useDisplayLanguageStore();
		const asked = vi.mocked(hubFetch);
		const posts = () =>
			asked.mock.calls
				.filter(([, init]) => init?.method !== undefined && init.method !== "GET")
				.map(([url, init]) => [init?.method, new URL(String(url), "http://hub").pathname]);
		asked.mockClear();
		const card = () => document.querySelector<HTMLElement>(".confirm-dialog");
		const settle = async () => {
			for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		};
		const opener = () =>
			[...root.querySelectorAll<HTMLButtonElement>(".agent-toolbar button")].find(
				(control) => control.textContent?.trim() === "Supprimer les binaires obsolètes",
			) as HTMLButtonElement;
		const ask = async () => {
			opener().focus();
			opener().click();
			await settle();
			expect(card()?.textContent).toContain("Supprimer les binaires d’agent obsolètes du cache ?");
		};
		const buttons = () => [...(card()?.querySelectorAll("button") ?? [])];
		try {
			await language.choose("fr");
			await settle();
			await ask();
			expect(buttons().map((b) => [b.textContent?.trim(), b.className])).toEqual([
				["Annuler", expect.stringContaining("app-button--ordinary")],
				["Supprimer les binaires obsolètes", expect.stringContaining("app-button--danger")],
			]);
			expect(document.activeElement?.textContent?.trim()).toBe("Annuler");
			const refusals: Array<() => void> = [
				() => buttons()[0]?.click(),
				() =>
					document.activeElement?.dispatchEvent(
						new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
					),
				() => {
					const beside = card()?.parentElement;
					beside?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
					beside?.click();
				},
			];
			for (const refuse of refusals) {
				if (card() === null) await ask();
				refuse();
				await settle();
				expect(card()).toBeNull();
				expect(posts()).toEqual([]);
				expect(document.activeElement).toBe(opener());
			}
			await ask();
			expect(posts()).toEqual([]);
			const action = buttons()[1];
			action?.click();
			action?.click();
			await settle();
			expect(card()).toBeNull();
			expect(posts()).toEqual([["POST", "/api/agents/prune"]]);
		} finally {
			localStorage.removeItem("lasterm_token");
			await language.choose("system");
		}
	});

	it("translates the target status and verification failure while keeping metadata and raw details", async () => {
		mount();
		const store = useAgentManagerStore();
		store.targets = [
			{
				os: "linux",
				arch: "arm64",
				triple: "aarch64-unknown-linux-musl",
				status: "untrusted",
				version: "0.24.0",
				expectedVersion: "0.27.3",
			},
		];
		store.jobsById = {
			current: {
				jobId: "current",
				os: "linux",
				arch: "arm64",
				downloaded: 1536,
				total: 2048,
				phase: "verify",
			},
		};
		store.targetJobIds = { "linux:arm64": "current" };
		const language = useDisplayLanguageStore();
		try {
			await language.choose("de");
			await nextTick();
			expect(root.querySelector(".status-badge--untrusted")?.textContent?.trim()).toBe(
				"nicht vertrauenswürdig",
			);
			expect(root.querySelector(".mono-cell")?.textContent?.trim()).toBe(
				"aarch64-unknown-linux-musl",
			);
			expect(root.querySelector(".expected-version")?.textContent?.trim()).toBe("erwartet: 0.27.3");
			expect(root.querySelector(".progress-meta")?.textContent).toContain("Überprüfung");
			expect(root.querySelector(".progress-meta")?.textContent).toContain("1,5 KB / 2 KB");
			await language.choose("fr");
			await nextTick();
			expect(root.querySelector(".progress-meta")?.textContent).toContain("1,5 Ko / 2 Ko");
			await language.choose("de");
			await nextTick();

			store.handleAgentFetchError({
				type: "AGENT_FETCH_ERROR",
				jobId: "current",
				code: "CHECKSUM_MISMATCH",
				message: "<file> expected deadbeef, found {summary}",
			});
			await nextTick();
			expect(useToastStore().messages.at(-1)?.text).toContain(
				"Die Prüfsumme des Agenten konnte nicht verifiziert werden. Details (CHECKSUM_MISMATCH): <file> expected deadbeef, found {summary}",
			);
		} finally {
			await language.choose("system");
		}
	});
});
