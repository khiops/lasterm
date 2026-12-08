/**
 * The card shown when the agent a host needs is not in the cache: where its link takes the user
 * to download it (#936). The page is written out, so a link bound to another of the app's pages
 * fails here.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useAgentVerifyStore } from "../stores/agent-verify.js";
import AgentDeployFailed from "./AgentDeployFailed.vue";

let app: App | null = null;
let root: HTMLElement;

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	document.body.replaceChildren();
});

describe("Agent binary not available", () => {
	it("sends the user to the latest release to download it", async () => {
		const pinia = createPinia();
		setActivePinia(pinia);
		root = document.createElement("div");
		document.body.appendChild(root);
		app = createApp({ render: () => h(AgentDeployFailed) });
		app.use(pinia);
		app.mount(root);
		useAgentVerifyStore().handleDeployError(
			"Agent binary not found in cache: /home/me/.cache/lasterm/agents/lasterm-agent-linux-arm64. Download it.",
			"pi",
		);
		await nextTick();

		// Teleported to the body.
		const links = [...document.querySelectorAll<HTMLAnchorElement>(".adf-card a[href]")].map(
			(a) => [a.textContent?.trim(), a.getAttribute("href")],
		);
		expect(links).toEqual([["releases page", "https://github.com/khiops/lasterm/releases/latest"]]);
	});

	const mountCardWithError = (message: string): void => {
		const pinia = createPinia();
		setActivePinia(pinia);
		root = document.createElement("div");
		document.body.appendChild(root);
		app = createApp({ render: () => h(AgentDeployFailed) });
		app.use(pinia);
		app.mount(root);
		useAgentVerifyStore().handleDeployError(message, "pi");
	};

	const detailValue = (label: string): string => {
		const row = [...document.querySelectorAll<HTMLTableRowElement>(".adf-detail-table tr")].find(
			(candidate) => candidate.querySelector(".adf-detail-label")?.textContent?.trim() === label,
		);
		return row?.querySelector(".adf-code")?.textContent?.trim() ?? "";
	};

	it("preserves dotted cache paths and asset names from the reported fixture", async () => {
		mountCardWithError(
			"Agent binary not found in cache: /home/me/.cache/lasterm/agents/lasterm-agent-linux-arm64. Download it.",
		);
		await nextTick();

		expect(detailValue("Expected file")).toBe("lasterm-agent-linux-arm64");
		expect(detailValue("Cache directory")).toBe("/home/me/.cache/lasterm/agents");
	});

	it("preserves dotted directories, version segments and the Windows extension", async () => {
		mountCardWithError(
			"Agent binary not found in cache: C:\\Users\\Ada\\.cache\\lasterm\\agents\\lasterm-agent-windows-x64.exe. Download it.",
		);
		await nextTick();

		expect(detailValue("Expected file")).toBe("lasterm-agent-windows-x64.exe");
		expect(detailValue("Cache directory")).toBe("C:\\Users\\Ada\\.cache\\lasterm\\agents");
	});

	it("keeps a path without a trailing sentence period intact", async () => {
		mountCardWithError(
			"Agent binary not found in cache: /home/me/.cache/lasterm/agents/lasterm-agent-linux-x64",
		);
		await nextTick();

		expect(detailValue("Expected file")).toBe("lasterm-agent-linux-x64");
		expect(detailValue("Cache directory")).toBe("/home/me/.cache/lasterm/agents");
	});

	it("shows the original diagnostic instead of a guessed directory when the path is unusable", async () => {
		const message = "Agent binary not found in cache: lasterm-agent-linux-arm64";
		mountCardWithError(message);
		await nextTick();

		expect(document.querySelector(".adf-detail-table")).toBeNull();
		expect(document.querySelector(".adf-diagnostic")?.textContent?.trim()).toBe(message);
	});

	it("falls back to the diagnostic when the path-ending period has no following space", async () => {
		const message =
			"Agent binary not found in cache: /home/me/.cache/lasterm/agents/lasterm-agent-linux-arm64.Download it.";
		mountCardWithError(message);
		await nextTick();

		expect(document.querySelector(".adf-detail-table")).toBeNull();
		expect(document.querySelector(".adf-diagnostic")?.textContent?.trim()).toBe(message);
	});

	it("falls back to the diagnostic when a path segment contains a period followed by a space", async () => {
		const message =
			"Agent binary not found in cache: /home/me/my. cache/lasterm/agents/lasterm-agent-linux-arm64. Download it.";
		mountCardWithError(message);
		await nextTick();

		expect(document.querySelector(".adf-detail-table")).toBeNull();
		expect(document.querySelector(".adf-diagnostic")?.textContent?.trim()).toBe(message);
	});
});
