/**
 * "Apply & Restart" says why a restart failed, as the store kept it for the
 * pane, and says nothing when nothing failed: the person cancelled the password
 * or passphrase its host asked for (#815).
 */
import type { Channel } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useChannelsStore } from "../stores/channels.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useSessionStore } from "../stores/session.js";
import ConfigureCommandDialog from "./ConfigureCommandDialog.vue";

let app: App | null = null;
let root: HTMLElement;

const DEAD: Channel = {
	id: "ch-dead",
	sessionId: "s-1",
	shell: "/bin/bash",
	cols: 80,
	rows: 24,
	status: "dead",
} as Channel;

/** A hub that answers every SPAWN with this ERROR. */
function hubAnswering(error: { code: string; message: string }): void {
	const listeners = new Map<string, ((msg: unknown) => void)[]>();
	const sessionStore = useSessionStore();
	// @ts-expect-error — overwrite reactive wsClient for test
	sessionStore.wsClient = {
		on: vi.fn((type: string, cb: (msg: unknown) => void) => {
			listeners.set(type, [...(listeners.get(type) ?? []), cb]);
			return () => {
				listeners.set(
					type,
					(listeners.get(type) ?? []).filter((c) => c !== cb),
				);
			};
		}),
		send: vi.fn(() => {
			for (const cb of listeners.get("ERROR") ?? []) cb({ type: "ERROR", ...error });
		}),
	};
}

async function mountDialog(channel: Channel = DEAD) {
	const pinia = createPinia();
	setActivePinia(pinia);
	const channelsStore = useChannelsStore();
	channelsStore.channels = [channel];
	channelsStore.activeHostId = "host-pi";
	vi.spyOn(channelsStore, "updateChannelConfig").mockResolvedValue(true);
	const onApplied = vi.fn();
	const closed = vi.fn(() => {
		visible.value = false;
	});
	const visible = ref(false);
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () =>
			h(ConfigureCommandDialog, {
				visible: visible.value,
				channelId: channel.id,
				onApplied,
				onClose: closed,
			}),
	});
	app.use(pinia);
	app.mount(root);
	// Opened, as its parent opens it: it reads the terminal's command then.
	visible.value = true;
	await nextTick();
	return { onApplied, closed };
}

/** Fills a field as the person does. */
async function fill(id: string, value: string): Promise<void> {
	const field = document.body.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`);
	if (field === null) throw new Error(`no field ${id}`);
	field.value = value;
	field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input"));
	await nextTick();
}

/** The dialog is teleported to the body. */
const shownError = (): string | null =>
	document.body.querySelector(".field-error")?.textContent ?? null;

/** Click it, and wait for the restart it starts, the real one, to end. */
async function applyAndRestart(): Promise<void> {
	const restart = vi.spyOn(useChannelsStore(), "restartChannel");
	document.body.querySelector<HTMLButtonElement>(".configure-command .btn-restart")?.click();
	await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
	expect(await restart.mock.results[0]?.value).toBe(false);
	restart.mockRestore();
	await nextTick();
}

beforeEach(() => {
	localStorage.setItem("lasterm_token", "test-token");
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("ConfigureCommandDialog's Apply & Restart (#815)", () => {
	it("says why the restart failed, in the hub's words", async () => {
		const { onApplied } = await mountDialog();
		hubAnswering({ code: "SSH_CONNECT_FAILED", message: "connect ECONNREFUSED 192.0.2.7:22" });

		await applyAndRestart();

		expect(shownError()).toBe("connect ECONNREFUSED 192.0.2.7:22");
		expect(onApplied).not.toHaveBeenCalled();
	});

	it("says nothing when the person cancelled the password asked for", async () => {
		const { onApplied } = await mountDialog();
		hubAnswering({ code: "AUTH_CANCELLED", message: "Authentication cancelled by user" });

		await applyAndRestart();

		expect(shownError()).toBeNull();
		expect(onApplied).not.toHaveBeenCalled();
	});

	it("drops the last failure when the next attempt is cancelled", async () => {
		await mountDialog();
		hubAnswering({ code: "SSH_CONNECT_FAILED", message: "Agent HELLO timeout" });
		await applyAndRestart();
		expect(shownError()).toBe("Agent HELLO timeout");

		hubAnswering({ code: "AUTH_CANCELLED", message: "Authentication cancelled by user" });
		await applyAndRestart();

		expect(shownError()).toBeNull();
	});
});

describe("a terminal on the default shell (#1497)", () => {
	const { shell: _, ...ON_DEFAULT } = DEAD;

	it.each([".btn-primary", ".btn-restart"])(
		"saves its folder, arguments, icon and direct mode from %s, and leaves it on that shell",
		async (button) => {
			const { onApplied } = await mountDialog(ON_DEFAULT as Channel);
			const channelsStore = useChannelsStore();
			vi.spyOn(channelsStore, "restartChannel").mockResolvedValue(true);

			await fill("command-args", "-l");
			await fill("command-cwd", "/srv");
			await fill("command-icon", "database");
			document.body.querySelector<HTMLInputElement>(".configure-command .app-check input")?.click();
			await nextTick();
			document.body.querySelector<HTMLButtonElement>(`.configure-command ${button}`)?.click();

			await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
			expect(channelsStore.restartChannel).toHaveBeenCalledTimes(button === ".btn-restart" ? 1 : 0);
			expect(channelsStore.updateChannelConfig).toHaveBeenCalledExactlyOnceWith("ch-dead", {
				icon: "database",
				shell: null,
				args: ["-l"],
				cwd: "/srv",
				direct_process: true,
			});
		},
	);

	it("goes back to that shell when the program is emptied, spaces alone included", async () => {
		const { onApplied } = await mountDialog();
		await fill("command-program", "  ");
		document.body.querySelector<HTMLButtonElement>(".configure-command .btn-primary")?.click();

		await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
		expect(useChannelsStore().updateChannelConfig).toHaveBeenCalledWith(
			"ch-dead",
			expect.objectContaining({ shell: null }),
		);
	});

	it.each([
		["command-args", "-l", { args: ["-l"] }],
		["command-cwd", "/srv", { cwd: "/srv" }],
		["command-icon", "database", { icon: "database" }],
	])("saves %s alone", async (id, value, changed) => {
		const { onApplied } = await mountDialog(ON_DEFAULT as Channel);
		await fill(id, value);
		document.body.querySelector<HTMLButtonElement>(".configure-command .btn-primary")?.click();

		await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
		expect(useChannelsStore().updateChannelConfig).toHaveBeenCalledExactlyOnceWith(
			"ch-dead",
			expect.objectContaining({ shell: null, ...changed }),
		);
	});

	it.each([
		["en-US", "Leave empty to use the default shell."],
		["fr", "Laissez vide pour utiliser le shell par défaut."],
		["es", "Déjalo vacío para usar la shell predeterminada."],
		["de", "Leer lassen, um die Standard-Shell zu verwenden."],
		["pt-BR", "Deixe vazio para usar o shell padrão."],
		["zh-Hans", "留空则使用默认 Shell。"],
		["ja", "空欄にすると、既定のシェルを使います。"],
	] as const)(
		"says what an empty program means, for the field itself, in %s",
		async (locale, said) => {
			await mountDialog(ON_DEFAULT as Channel);
			useDisplayLanguageStore().choose(locale);
			await nextTick();
			const field = document.body.querySelector("#command-program");
			const hint = document.getElementById(field?.getAttribute("aria-describedby") ?? "");
			expect(hint?.textContent?.trim()).toBe(said);
		},
	);
});

it("offers Cancel, Apply & Restart, then Apply as its one main button", async () => {
	await mountDialog();
	expect(
		[...document.body.querySelectorAll(".dialog-frame__buttons button")].map((button) => [
			button.textContent?.trim(),
			/app-button--(main|ordinary|quiet|danger)/.exec(button.className)?.[1],
		]),
	).toEqual([
		["Cancel", "ordinary"],
		["Apply & Restart", "ordinary"],
		["Apply", "main"],
	]);
});

it("takes the keyboard, and gives it back where it was on Escape", async () => {
	const opener = document.createElement("button");
	document.body.appendChild(opener);
	onTestFinished(() => opener.remove());
	opener.focus();
	const { closed } = await mountDialog();
	await nextTick();
	const program = document.body.querySelector("#command-program");
	expect(document.activeElement).toBe(program);

	program?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	await nextTick();
	await nextTick();
	expect(closed).toHaveBeenCalledOnce();
	expect(document.body.querySelector(".configure-command")).toBeNull();
	expect(document.activeElement).toBe(opener);
});
