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

function mountIndicator(): void {
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () => h("div", [h(WriteLockIndicator, { channelId: CHANNEL }), h(WriteRequestDialog)]),
	});
	app.mount(root);
}

const label = (): string | undefined => root.querySelector(".wl-label")?.textContent?.trim();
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

	it("stops saying so once someone holds the lock, or it is simply free", async () => {
		const store = useWriteLockStore();
		store.handleWriteLock(CHANNEL, null, true);
		mountIndicator();
		await nextTick();
		expect(label()).toBe("Writer reconnecting");

		store.handleWriteLock(CHANNEL, "writer-reloaded");
		await nextTick();
		expect(label()).toBe("Reader");

		store.handleWriteLock(CHANNEL, null);
		await nextTick();
		expect(label()).toBe("No lock");

		store.handleWriteLock(CHANNEL, "this-client");
		await nextTick();
		expect(label()).toBe("Writer");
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
			expect(root.querySelector(".wl-indicator")?.getAttribute("title")).toBe(
				"Le client writer-{channel} possède l’accès en écriture",
			);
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
			expect(document.querySelector(".wrd-title")?.textContent?.trim()).toBe(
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
