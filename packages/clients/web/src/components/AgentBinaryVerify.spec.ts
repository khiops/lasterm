import type { AgentBinaryVerifyMessage, AgentBinaryVerifyResponseMessage } from "@lasterm/shared";
import { createPinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, nextTick } from "vue";
import type { IWsClient } from "../services/ws-client.js";
import { useAgentVerifyStore } from "../stores/agent-verify.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AgentBinaryVerify from "./AgentBinaryVerify.vue";

let app: App | null = null;

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.innerHTML = "";
	document.documentElement.removeAttribute("lang");
	window.localStorage.removeItem("lasterm:display-language");
	vi.useRealTimers();
});

async function mountPrompt(overrides: Partial<AgentBinaryVerifyMessage> = {}) {
	const pinia = createPinia();
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(AgentBinaryVerify);
	app.use(pinia);
	app.mount(root);
	const sent: AgentBinaryVerifyResponseMessage[] = [];
	const store = useAgentVerifyStore(pinia);
	store.setWsClient({
		send: (message: AgentBinaryVerifyResponseMessage) => sent.push(message),
	} as unknown as IWsClient);
	store.handleAgentVerify({
		type: "AGENT_BINARY_VERIFY",
		promptId: "prompt-1",
		hostId: "host-1",
		hostname: "build.example",
		remotePath: "/usr/local/bin/lasterm-agent",
		remoteSha256: "b".repeat(64),
		os: "linux",
		arch: "x64",
		mismatch: false,
		...overrides,
	});
	await nextTick();
	return { sent, language: useDisplayLanguageStore(pinia) };
}

describe("agent binary verification", () => {
	it("updates a visible consent prompt while preserving the path as text and the action identity", async () => {
		const hostname = "build.example";
		const remotePath = "<b>{host}</b>";
		const { sent, language } = await mountPrompt({ hostname, remotePath });
		const dialog = document.querySelector(".abv-card");
		expect(dialog?.querySelector(".abv-title")?.textContent?.trim()).toBe("Verify Remote Agent");

		await language.choose("ja");
		await nextTick();

		expect(document.querySelector(".abv-card")).toBe(dialog);
		expect(dialog?.querySelector(".abv-title")?.textContent?.trim()).toBe(
			"リモートエージェントを確認",
		);
		expect(dialog?.querySelector(".abv-body")?.textContent?.trim()).toBe(
			"build.example の <b>{host}</b> にエージェントのバイナリが見つかりましたが、その正当性を確認できません。",
		);
		expect(dialog?.querySelector(".abv-path > b")).toBeNull();
		const trustOnce = dialog?.querySelector<HTMLButtonElement>(".abv-trust-once");
		expect(trustOnce?.textContent).toBe("今回のみ信頼");
		trustOnce?.click();
		expect(sent).toEqual([
			{ type: "AGENT_BINARY_VERIFY_RESPONSE", promptId: "prompt-1", action: "trust_once" },
		]);
	});

	it("explains a change since the preceding approval and shows both digests", async () => {
		const previousSha256 = "a".repeat(64);
		const remoteSha256 = "b".repeat(64);
		await mountPrompt({
			remoteSha256,
			pinnedSha256: remoteSha256,
			previousSha256,
		});

		expect(document.querySelector(".abv-body")?.textContent).toContain(
			"changed since the preceding approval",
		);
		expect(document.querySelector(".abv-hash-old")?.textContent).toBe(previousSha256);
		expect(document.querySelector(".abv-hash-new")?.textContent).toBe(remoteSha256);
	});

	it("keeps the question open past 30 seconds and accepts a manual answer", async () => {
		vi.useFakeTimers();
		const { sent } = await mountPrompt();

		await vi.advanceTimersByTimeAsync(31_000);

		expect(document.querySelector(".abv-backdrop")).not.toBeNull();
		expect(sent).toEqual([]);
		document.querySelector<HTMLButtonElement>(".abv-trust-once")?.click();
		await nextTick();
		expect(sent).toEqual([
			{
				type: "AGENT_BINARY_VERIFY_RESPONSE",
				promptId: "prompt-1",
				action: "trust_once",
			},
		]);
	});
});
