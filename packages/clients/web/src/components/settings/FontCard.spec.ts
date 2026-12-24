/**
 * An imported font's card from the keyboard (#637). It was a clickable div, which the keyboard
 * never reached, with a delete button that showed only under the mouse. Choosing the font is a
 * button now, and the delete button shows whenever the keyboard is on the card.
 */
import type { FontFamily } from "@lasterm/shared";
import { createPinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import FontCard from "./FontCard.vue";

const FAMILY = { family: "Iosevka Term", files: [] } as unknown as FontFamily;

let app: App | null = null;
let root: HTMLElement;

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
});

function mountCard(selected: boolean) {
	const handlers = { onSelect: vi.fn(), onDelete: vi.fn() };
	const pinia = createPinia();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(FontCard, { family: FAMILY, selected, ...handlers }) });
	app.use(pinia);
	app.mount(root);
	return { ...handlers, language: useDisplayLanguageStore(pinia) };
}

const select = (): HTMLButtonElement =>
	root.querySelector(".font-card-select") as HTMLButtonElement;

// Its delete button with the keyboard on the card or the mouse, its ring: FontCard.browser.spec.ts.
describe("FontCard", () => {
	it("chooses the font with a button the keyboard reaches, which says whether it is chosen", () => {
		const { onSelect } = mountCard(true);
		expect(select().tagName).toBe("BUTTON");
		expect(select().getAttribute("aria-label")).toBe("Iosevka Term");
		expect(select().getAttribute("aria-pressed")).toBe("true");
		select().focus();
		expect(document.activeElement).toBe(select());
		select().click();
		expect(onSelect).toHaveBeenCalledOnce();
	});

	it("deletes from the keyboard too, after asking, without choosing the font", async () => {
		const { onSelect, onDelete } = mountCard(false);
		const remove = root.querySelector(".font-card-delete") as HTMLButtonElement;
		expect(remove.getAttribute("aria-label")).toBe("Delete Iosevka Term");
		remove.click();
		await nextTick();
		(root.querySelector(".font-card-confirm-btn--danger") as HTMLButtonElement).click();
		expect(onDelete).toHaveBeenCalledOnce();
		expect(onSelect).not.toHaveBeenCalled();
		// The delete control is not inside the choosing button.
		expect(select().querySelector("button")).toBeNull();
	});

	it("translates an open delete confirmation while preserving the font identity", async () => {
		const { language, onSelect, onDelete } = mountCard(true);
		const remove = root.querySelector(".font-card-delete") as HTMLButtonElement;
		remove.click();
		await nextTick();
		try {
			await language.choose("fr");
			await nextTick();
			expect(select().getAttribute("aria-label")).toBe("Iosevka Term");
			expect(root.querySelector(".font-card-confirm-label")?.textContent?.trim()).toBe(
				"Supprimer ?",
			);
			(
				root.querySelector(
					".font-card-confirm-btn:not(.font-card-confirm-btn--danger)",
				) as HTMLButtonElement
			).click();
			expect(onDelete).not.toHaveBeenCalled();
			expect(onSelect).not.toHaveBeenCalled();
		} finally {
			await language.choose("system");
		}
	});
});
