/**
 * The question's keyboard (#1189): it goes onto Cancel when the dialog opens, Esc cancels, Tab
 * stays inside, and the keyboard goes back to where it was when the dialog closes.
 */
import { createPinia } from "pinia";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { setWindowPlace } from "../composables/useModalFocus.js";
import ConfirmDialog from "./ConfirmDialog.vue";

let app: App | null = null;
afterEach(() => {
	app?.unmount();
	app = null;
	document.body.innerHTML = "";
});

async function mountAsking(showRemember = false) {
	const visible = ref(false);
	const events: string[] = [];
	const root = document.createElement("div");
	document.body.appendChild(root);
	const opener = document.createElement("button");
	opener.textContent = "Ask";
	document.body.appendChild(opener);
	opener.focus();
	app = createApp({
		render: () =>
			h(ConfirmDialog, {
				visible: visible.value,
				title: "Update the agent?",
				message: "It ends terminals.",
				confirmLabel: "Update agent",
				showRemember,
				onCancel: () => {
					events.push("cancel");
					visible.value = false;
				},
				onConfirm: () => events.push("confirm"),
			}),
	});
	app.use(createPinia());
	app.mount(root);
	await nextTick();
	return { visible, events, opener };
}

const keydown = (key: string, shiftKey = false) =>
	document.activeElement?.dispatchEvent(
		new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
	);

describe("the confirmation dialog's keyboard (#1189)", () => {
	it("is a modal alertdialog, so the window leaves its keys to it", async () => {
		const { visible } = await mountAsking();
		visible.value = true;
		await nextTick();
		const dialog = document.querySelector(".confirm-dialog");
		expect(dialog?.getAttribute("role")).toBe("alertdialog");
		expect(dialog?.getAttribute("aria-modal")).toBe("true");
	});

	it("puts the keyboard on Cancel, not on the confirming button", async () => {
		const { visible } = await mountAsking();
		visible.value = true;
		await nextTick();
		await nextTick();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
	});

	it("puts the keyboard on Cancel even when the remember checkbox comes first", async () => {
		const { visible } = await mountAsking(true);
		visible.value = true;
		await nextTick();
		await nextTick();
		expect(document.querySelector(".confirm-remember")).not.toBeNull();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
	});

	it("cancels on Escape and gives the keyboard back to what had it", async () => {
		const { visible, events, opener } = await mountAsking();
		visible.value = true;
		await nextTick();
		await nextTick();

		keydown("Escape");
		await nextTick();
		await nextTick();

		expect(events).toEqual(["cancel"]);
		expect(document.activeElement).toBe(opener);
	});

	it("gives the keyboard to the window's place when what had it is gone", async () => {
		const stay = document.createElement("button");
		document.body.appendChild(stay);
		setWindowPlace(() => stay);
		onTestFinished(() => setWindowPlace(() => null));
		const { visible, opener } = await mountAsking();
		visible.value = true;
		await nextTick();
		await nextTick();
		opener.remove();

		keydown("Escape");
		await nextTick();
		await nextTick();

		expect(document.activeElement).toBe(stay);
	});

	it("keeps Tab inside: from the confirming button it goes round to Cancel", async () => {
		const { visible } = await mountAsking();
		visible.value = true;
		await nextTick();
		await nextTick();
		document.querySelector<HTMLElement>(".btn-danger")?.focus();

		keydown("Tab");

		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
	});
});

it.each([
	["main", true],
	["danger", false],
])("ends with Cancel, then its action as the %s button", async (kind, primary) => {
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(ConfirmDialog, {
		visible: true,
		title: "Sure?",
		message: "It ends terminals.",
		confirmLabel: "Do it",
		primary,
	});
	app.use(createPinia());
	app.mount(root);
	await nextTick();
	const buttons = [...document.querySelectorAll(".confirm-dialog button")];
	expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Cancel", "Do it"]);
	expect(buttons[0]?.classList).toContain("app-button--ordinary");
	expect(buttons[1]?.classList).toContain(`app-button--${kind}`);
});

// Wrong implementation: one fixed id, which describes both by the first message.
it("describes each of two questions open at once by its own message", async () => {
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () =>
			["It ends terminals.", "It loses files."].map((message) =>
				h(ConfirmDialog, { visible: true, title: "Sure?", message }),
			),
	});
	app.use(createPinia());
	app.mount(root);
	await nextTick();
	const described = [...document.querySelectorAll(".confirm-dialog")].map(
		(dialog) => document.getElementById(dialog.getAttribute("aria-describedby") ?? "")?.textContent,
	);
	expect(described).toEqual(["It ends terminals.", "It loses files."]);
});
