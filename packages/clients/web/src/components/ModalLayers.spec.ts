import { createPinia } from "pinia";
import { afterEach, describe, expect, it } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useShortcutsOverlay } from "../composables/useShortcutsOverlay.js";
import { useHostVerifyStore } from "../stores/host-verify.js";
import CloseModal from "./CloseModal.vue";
import HostKeyWarning from "./HostKeyWarning.vue";
import ShortcutsOverlay from "./ShortcutsOverlay.vue";

let app: App | null = null;

afterEach(() => {
	useShortcutsOverlay().close();
	app?.unmount();
	app = null;
	document.body.replaceChildren();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 4; i++) await nextTick();
}

function mount(
	visible: { value: boolean },
	withHostKey = false,
	fallbackFocus?: () => HTMLElement | null,
) {
	const pinia = createPinia();
	const fallback = fallbackFocus ?? (() => null);
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () => [
			...(withHostKey ? [h(HostKeyWarning, { fallbackFocus: fallback })] : []),
			h(ShortcutsOverlay),
			h(CloseModal, {
				visible: visible.value,
				fallbackFocus: fallback,
				onCancel: () => {
					visible.value = false;
				},
			}),
		],
	});
	app.use(pinia);
	app.mount(root);
	return pinia;
}

function pressEscape(): void {
	document.activeElement?.dispatchEvent(
		new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
	);
}

describe("modal layers follow the dialog that opened last", () => {
	it("puts Close Lasterm above shortcuts, then returns focus to the search", async () => {
		const visible = ref(false);
		mount(visible);
		const overlay = useShortcutsOverlay();
		overlay.open();
		await settle();
		const helpLayer = Number(
			getComputedStyle(document.querySelector(".shortcuts-overlay") as Element).zIndex,
		);
		expect(document.activeElement?.closest(".shortcuts-dialog")).not.toBeNull();

		visible.value = true;
		await settle();

		const closeLayer = Number(
			getComputedStyle(document.querySelector(".close-overlay") as Element).zIndex,
		);
		expect(closeLayer).toBeGreaterThan(helpLayer);
		expect(document.activeElement?.closest(".close-dialog")).not.toBeNull();
		pressEscape();
		await settle();
		expect(visible.value).toBe(false);
		expect(overlay.isOpen.value).toBe(true);
		expect(document.activeElement?.closest(".shortcuts-dialog")).not.toBeNull();
	});

	it("puts shortcut help above an SSH trust question, then restores its keyboard owner", async () => {
		const visible = ref(false);
		const pinia = mount(visible, true);
		useHostVerifyStore(pinia).handleHostVerify(
			"host-1",
			"build.example",
			"SHA256:new",
			"SHA256",
			"",
			"prompt-1",
			true,
		);
		await settle();
		expect(document.activeElement?.closest(".hkw-card")).not.toBeNull();
		const trustLayer = Number(
			getComputedStyle(document.querySelector(".hkw-backdrop") as Element).zIndex,
		);

		useShortcutsOverlay().open();
		await settle();
		const helpLayer = Number(
			getComputedStyle(document.querySelector(".shortcuts-overlay") as Element).zIndex,
		);
		expect(helpLayer).toBeGreaterThan(trustLayer);
		expect(document.activeElement?.closest(".shortcuts-dialog")).not.toBeNull();
		pressEscape();
		await settle();
		expect(document.activeElement?.closest(".hkw-card")).not.toBeNull();
		pressEscape();
		await settle();
		expect(useHostVerifyStore(pinia).currentPrompt).toBeNull();
	});

	it("leaves the keyboard in shortcut help when the question below it closes", async () => {
		const visible = ref(false);
		const pinia = mount(visible, true);
		const terminal = document.createElement("button");
		document.body.appendChild(terminal);
		terminal.focus();
		const hostVerify = useHostVerifyStore(pinia);
		hostVerify.handleHostVerify(
			"host-1",
			"build.example",
			"SHA256:new",
			"SHA256",
			"",
			"prompt-1",
			true,
		);
		await settle();
		useShortcutsOverlay().open();
		await settle();
		const helpKeyboard = document.activeElement;
		expect(helpKeyboard?.closest(".shortcuts-dialog")).not.toBeNull();

		hostVerify.reject("prompt-1");
		await settle();

		expect(hostVerify.currentPrompt).toBeNull();
		expect(useShortcutsOverlay().isOpen.value).toBe(true);
		expect(document.activeElement).toBe(helpKeyboard);
	});

	it("uses the pane fallback when help below Close Lasterm closes first", async () => {
		const visible = ref(false);
		const terminal = document.createElement("button");
		document.body.appendChild(terminal);
		terminal.focus();
		mount(visible, false, () => terminal);
		const overlay = useShortcutsOverlay();
		overlay.open();
		await settle();
		visible.value = true;
		await settle();
		expect(document.activeElement?.closest(".close-dialog")).not.toBeNull();

		overlay.close();
		await settle();
		expect(document.activeElement?.closest(".close-dialog")).not.toBeNull();
		pressEscape();
		await settle();

		expect(visible.value).toBe(false);
		expect(document.activeElement).toBe(terminal);
	});
});
