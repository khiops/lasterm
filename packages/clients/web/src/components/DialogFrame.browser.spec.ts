/**
 * The shared frame of the dialogs in a real browser (#1378): it stays inside a small window with
 * long content in every language, its title and buttons in view, and what does not fit scrolls.
 */

import { DISPLAY_LANGUAGES } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, type Component, createApp, h, nextTick, type VNode } from "vue";
import { appMessages } from "../i18n/app-messages.js";
import { message } from "../i18n/messages.js";
import "../styles/base.css";

vi.mock("../services/ws-client.js", () =>
	import("../App.doubles.fixture.js").then((m) => m.wsClientModule),
);

import { startHub } from "../App.doubles.fixture.js";

import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import DialogFrame from "./DialogFrame.vue";
import PairingCodeGenerator from "./PairingCodeGenerator.vue";
import PairingScreen from "./PairingScreen.vue";

let app: App | null = null;
afterEach(() => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

async function mount(render: () => VNode, locale = "en-US"): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	startHub();
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render });
	app.use(pinia);
	await useDisplayLanguageStore().choose(locale);
	app.mount(root);
	await settle();
}

async function settle(): Promise<void> {
	await nextTick();
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

const one = (selector: string): HTMLElement => {
	const found = document.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};

/** All of `el` is inside the window, and nothing covers its middle or cuts its text. */
function inView(el: Element, what: string): void {
	const box = el.getBoundingClientRect();
	expect(box.width * box.height, `${what} is drawn`).toBeGreaterThan(0);
	expect(box.left, `${what}, left`).toBeGreaterThanOrEqual(0);
	expect(box.top, `${what}, top`).toBeGreaterThanOrEqual(0);
	expect(box.right, `${what}, right`).toBeLessThanOrEqual(window.innerWidth);
	expect(box.bottom, `${what}, bottom`).toBeLessThanOrEqual(window.innerHeight);
	const middle = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
	expect(el.contains(middle), `${what} is not covered`).toBe(true);
	expect(el.scrollWidth, `${what} is not cut`).toBeLessThanOrEqual(el.clientWidth + 1);
}

const LONG_NAME = "a-server-with-a-rather-long-name.in-a-subdomain.of-some-company.example";
const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `${i} ${LONG_NAME}`).join(" ");
const LANGUAGES = DISPLAY_LANGUAGES.map(({ locale }) => locale);

describe.each([
	[800, 600],
	[360, 640],
])("in a window of %i by %i", (width, height) => {
	it.each(LANGUAGES)(
		"a long question keeps its title and buttons in view, in %s",
		async (locale) => {
			await page.viewport(width, height);
			await mount(
				() =>
					h(ConfirmDialog, {
						visible: true,
						title: `Update the agent on ${LONG_NAME}?`,
						message: LONG_TEXT,
						showRemember: true,
					}),
				locale,
			);
			const card = one(".confirm-dialog");
			inView(card, "the dialog");
			inView(one(".confirm-dialog h2"), "the title");
			const buttons = [...card.querySelectorAll("button")];
			expect(buttons).toHaveLength(2);
			for (const button of buttons) inView(button, "a button");
			const last = one(".confirm-remember label:last-child");
			last.scrollIntoView({ block: "nearest" });
			inView(last, "the last choice, scrolled to");
			for (const button of buttons) inView(button, "a button, scrolled");
			inView(one(".confirm-dialog h2"), "the title, scrolled");
		},
	);

	it.each(LANGUAGES)("the pairing code keeps its buttons in view, in %s", async (locale) => {
		await page.viewport(width, height);
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response('{"code":"12345678","expires_at":"2099-01-01T00:00:00Z"}'),
		);
		await mount(
			() =>
				h(
					DialogFrame,
					{ title: message(locale, appMessages.pairDevice), layer: 2000, closeLabel: "Close" },
					() => [h("p", message(locale, appMessages.pairDevicePrompt)), h(PairingCodeGenerator)],
				),
			locale,
		);
		inView(one("h2"), "the title");
		inView(one(".gen-btn"), "Generate");
		await userEvent.click(one(".gen-btn"));
		await vi.waitFor(() => one(".code-value"));
		for (const part of [".dialog-frame__card", ".dialog-frame__close", ".code-value", ".copy-btn"])
			inView(one(part), part);
	});

	it.each(LANGUAGES)("the pairing screen shows all of it, its error too, in %s", async (locale) => {
		await page.viewport(width, height);
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ error: { code: "X", message: LONG_TEXT } }), {
					status: 401,
				}),
		);
		await mount(() => h(PairingScreen), locale);
		await userEvent.type(one(".code-input"), "12345678");
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => one('[role="alert"]'));
		for (const part of [
			".pairing-card",
			".pairing-title",
			".code-input",
			'[role="alert"]',
			".pairing-btn",
		])
			inView(one(part), part);
		// The refusal, longer than its place, is read to its end.
		const refusal = one('[role="alert"]');
		await userEvent.wheel(refusal, { delta: { y: 5000 } });
		await settle();
		const end = document.createRange();
		end.selectNodeContents(refusal);
		const last = [...end.getClientRects()].at(-1) as DOMRect;
		expect(last.bottom).toBeLessThanOrEqual(refusal.getBoundingClientRect().bottom + 1);
	});
});

it("the pairing screen is reached whole by scrolling in a window shorter than it", async () => {
	await page.viewport(360, 240);
	await mount(() => h(PairingScreen));
	const wheel = async (y: number) => {
		await userEvent.wheel(one(".pairing-card"), { delta: { y } });
		await settle();
	};
	await wheel(-1000);
	inView(one(".pairing-logo"), "the top");
	await wheel(1000);
	inView(one(".pairing-btn"), "the button");
});

describe("the frame", () => {
	const frame = (content: VNode[], more: Record<string, unknown> = {}) =>
		h(
			DialogFrame as Component,
			{ title: "Title", layer: 2000, role: "dialog", "aria-modal": "true", class: "it", ...more },
			() => content,
		);

	it("is named by its title, and its attributes are the card's", async () => {
		await mount(() => frame([h("p", "text")]));
		const card = one(".it");
		expect(card.getAttribute("role")).toBe("dialog");
		expect(document.getElementById(card.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
			"Title",
		);
		expect(getComputedStyle(card.parentElement as Element).zIndex).toBe("2000");
	});

	it("says a press on its cross and one beside it, not one inside", async () => {
		await page.viewport(800, 600);
		const told: string[] = [];
		await mount(() =>
			frame([h("p", "text")], {
				closeLabel: "Close",
				onClose: () => told.push("close"),
				onBackdrop: () => told.push("backdrop"),
			}),
		);
		await userEvent.click(one(".it p"));
		expect(told).toEqual([]);
		await userEvent.click(one('.it [aria-label="Close"]'));
		expect(told).toEqual(["close"]);
		await userEvent.click(one(".it").parentElement as Element, { position: { x: 5, y: 5 } });
		expect(told).toEqual(["close", "backdrop"]);
	});

	it("says nothing of a press that begins inside and ends beside it", async () => {
		await page.viewport(800, 600);
		const told: string[] = [];
		await mount(() =>
			frame([h("input", { value: "some text" })], { onBackdrop: () => told.push("backdrop") }),
		);
		const beside = one(".it").parentElement as Element;
		const clicks: EventTarget[] = [];
		beside.addEventListener("click", (event) => clicks.push(event.target as EventTarget));
		await userEvent.dragAndDrop(one(".it input"), beside, { targetPosition: { x: 5, y: 5 } });
		await settle();
		// The browser gives the backdrop a click all the same.
		expect(clicks).toEqual([beside]);
		expect(told).toEqual([]);
		await userEvent.click(beside, { position: { x: 5, y: 5 } });
		expect(told).toEqual(["backdrop"]);
	});

	it("has no cross unless named", async () => {
		await mount(() => frame([h("p", "text")]));
		expect(document.querySelectorAll(".it button")).toHaveLength(0);
	});

	it("lets the keyboard scroll a content with no control, and only that one", async () => {
		await page.viewport(360, 640);
		const content = () => one(".it").querySelector('[role="region"]');
		await mount(() => frame([h("p", LONG_TEXT)]));
		expect(content()?.getAttribute("tabindex")).toBe("0");
		app?.unmount();
		await mount(() => frame([h("p", LONG_TEXT), h(AppButton as Component, () => "Act")]));
		expect(content()).toBeNull();
		app?.unmount();
		await mount(() => frame([h("p", "short")]));
		expect(content()).toBeNull();
	});
});
