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
		expect(dialog?.querySelector("h2")?.textContent?.trim()).toBe("Verify Remote Agent");

		await language.choose("ja");
		await nextTick();

		expect(document.querySelector(".abv-card")).toBe(dialog);
		expect(dialog?.querySelector("h2")?.textContent?.trim()).toBe("リモートエージェントを確認");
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

	it("marks a value as copied for its own question only", async () => {
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		try {
			await mountPrompt();
			const value = () => document.querySelector<HTMLButtonElement>(".abv-hash-value");
			value()?.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(writeText.mock.calls).toEqual([["b".repeat(64)]]);
			expect(value()?.title).toBe("Copied!");
			const store = useAgentVerifyStore();
			const shown = store.currentPrompt;
			if (!shown) throw new Error("no question");
			store.reject("prompt-1");
			store.handleAgentVerify({
				...shown,
				promptId: "prompt-2",
				remoteSha256: "c".repeat(64),
			});
			await nextTick();
			expect(value()?.title).toBe("Click to copy");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("keeps the question open past 30 seconds and accepts a manual answer", async () => {
		vi.useFakeTimers();
		const { sent } = await mountPrompt();

		await vi.advanceTimersByTimeAsync(31_000);

		expect(document.querySelector(".abv-card")).not.toBeNull();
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
