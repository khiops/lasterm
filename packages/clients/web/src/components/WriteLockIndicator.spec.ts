/**
 * The write lock's state as a pane shows it. While the hub keeps the lock for
 * a writer that left (#846), the pane says the writer is reconnecting rather
 * than that nobody holds it, and still offers to take it.
 */
import type { ProtocolMessage } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import type { IWsClient } from "../services/ws-client.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useWriteLockStore } from "../stores/writelock.js";
import WriteLockIndicator from "./WriteLockIndicator.vue";
import WriteRequestDialog from "./WriteRequestDialog.vue";

const CHANNEL = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

let app: App | null = null;
let root: HTMLElement;
let sent: ProtocolMessage[];

function mountIndicator(channelId: string | null = CHANNEL): void {
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () => h("div", [h(WriteLockIndicator, { channelId }), h(WriteRequestDialog)]),
	});
	app.mount(root);
}

const label = (): string | undefined => root.querySelector(".wl-label")?.textContent?.trim();
/** What the dot says, on hover and to a screen reader. */
const dot = (): [string | null, string | null] => {
	const el = root.querySelector(".wl-dot");
	return [el?.getAttribute("title") ?? null, el?.getAttribute("aria-label") ?? null];
};
const buttons = (): string[] =>
	[...root.querySelectorAll("button")].map((button) => button.textContent?.trim() ?? "");

beforeEach(() => {
	const pinia = createPinia();
	setActivePinia(pinia);
	sent = [];
	useAuthStore().setClientId("this-client");
	useWriteLockStore().setWsClient({
		send: (msg: ProtocolMessage) => sent.push(msg),
	} as unknown as IWsClient);
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.useRealTimers();
});

describe("WriteLockIndicator", () => {
	it("says the writer is reconnecting while the hub keeps the lock for it, and still offers to take it", async () => {
		const store = useWriteLockStore();
		store.handleWriteLock(CHANNEL, null, true);
		mountIndicator();
		await nextTick();

		expect(label()).toBe("Writer reconnecting");
		expect(buttons()).toEqual(["Request Write", "Force Take"]);

		root.querySelector<HTMLButtonElement>("button")?.click();
		expect(sent).toEqual([{ type: "WRITE_CLAIM", channelId: CHANNEL }]);
	});

	// #1378: the word is there only while another window's writing is why this one cannot.
	it("says its state in the dot, and in a word only while another client writes or reconnects", async () => {
		const store = useWriteLockStore();
		store.handleWriteLock(CHANNEL, null, true);
		mountIndicator();
		await nextTick();
		const said = [];
		for (const [holder, reserved] of [
			[null, true],
			["writer-reloaded", false],
			[null, false],
			["this-client", false],
		] as const) {
			store.handleWriteLock(CHANNEL, holder, reserved);
			await nextTick();
			said.push([label(), ...dot(), buttons()]);
		}
		const reconnecting =
			"The writer's window is reconnecting: write access is kept for it a few seconds, then handed on";
		const reader = "Client writer-reloaded holds write access";
		const free = "No client holds write access";
		const writer = "You have write access";
		expect(said).toEqual([
			["Writer reconnecting", reconnecting, reconnecting, ["Request Write", "Force Take"]],
			["Reader", reader, reader, ["Request Write", "Force Take"]],
			[undefined, free, free, ["Request Write"]],
			[undefined, writer, writer, ["Release"]],
		]);
	});

	it("asks for a free lock with Request, and offers nothing without a terminal", async () => {
		useWriteLockStore().handleWriteLock(CHANNEL, null);
		mountIndicator();
		await nextTick();
		root.querySelector<HTMLButtonElement>(".wl-action-btn")?.click();
		expect(sent).toEqual([{ type: "WRITE_CLAIM", channelId: CHANNEL }]);

		app?.unmount();
		root.remove();
		mountIndicator(null);
		await nextTick();
		expect(root.querySelector(".wl-dot")).not.toBeNull();
		expect([label(), buttons()]).toEqual([undefined, []]);
	});

	it("translates the other holder and sends claim and force actions for the same channel", async () => {
		const previousHolder = "writer-{channel}";
		useWriteLockStore().handleWriteLock(CHANNEL, previousHolder);
		mountIndicator();
		const language = useDisplayLanguageStore();
		try {
			await language.choose("fr");
			await nextTick();
			expect(label()).toBe("Lecture");
			expect(dot()[0]).toBe("Le client writer-{channel} possède l’accès en écriture");
			expect(buttons()).toEqual(["Demander l’écriture", "Forcer l’accès"]);
			root.querySelector<HTMLButtonElement>(".wl-action-btn:not(.wl-force)")?.click();
			root.querySelector<HTMLButtonElement>(".wl-force")?.click();
			expect(sent).toEqual([
				{ type: "WRITE_CLAIM", channelId: CHANNEL },
				{ type: "WRITE_FORCE", channelId: CHANNEL },
			]);
		} finally {
			await language.choose("system");
		}
	});
});

describe("WriteRequestDialog", () => {
	it("updates the open Japanese dialog without restarting the automatic denial", async () => {
		vi.useFakeTimers();
		useWriteLockStore().handleWriteRequest(CHANNEL, "requester-{channel}");
		mountIndicator();
		await nextTick();
		await vi.advanceTimersByTimeAsync(29_000);
		const language = useDisplayLanguageStore();
		try {
			await language.choose("ja");
			await nextTick();
			expect(document.querySelector(".wrd-card h2")?.textContent?.trim()).toBe(
				"書き込み権限のリクエスト",
			);
			expect(document.querySelector(".wrd-countdown-label")?.textContent?.trim()).toBe(
				"自動拒否まで 1 秒",
			);
			expect(
				[...document.querySelectorAll(".wrd-body code")].map((element) => element.textContent),
			).toEqual(["Q69G5FAV", "requester-{channel}"]);
			expect(sent).toEqual([]);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(sent).toEqual([
				{ type: "WRITE_DENY", channelId: CHANNEL, toClientId: "requester-{channel}" },
			]);
			expect(document.querySelector(".wrd-card")).toBeNull();
		} finally {
			await language.choose("system");
		}
	});

	it("gives another request a card of its own, so that a press begun on the first allows neither", async () => {
		const store = useWriteLockStore();
		store.handleWriteRequest(CHANNEL, "first");
		mountIndicator();
		await nextTick();
		const allow = document.querySelector(".wrd-allow");
		expect(allow).not.toBeNull();
		store.handleWriteRequest(CHANNEL, "second");
		await nextTick();
		expect(allow?.isConnected).toBe(false);
		expect(document.querySelectorAll(".wrd-allow")).toHaveLength(1);
	});

	it("authorizes only the requesting client when Allow is chosen", async () => {
		useWriteLockStore().handleWriteRequest(CHANNEL, "requester");
		mountIndicator();
		const language = useDisplayLanguageStore();
		try {
			await language.choose("fr");
			await nextTick();
			const allow = document.querySelector<HTMLButtonElement>(".wrd-allow");
			expect(allow?.textContent?.trim()).toBe("Autoriser");
			expect(document.querySelector(".wrd-deny")?.textContent?.trim()).toBe("Refuser");
			allow?.click();
			expect(sent).toEqual([{ type: "WRITE_GRANT", channelId: CHANNEL, toClientId: "requester" }]);
		} finally {
			await language.choose("system");
		}
	});
});
