/**
 * Where the keyboard goes once what held it closes (#1398), in a real browser, which alone says
 * what takes the focus: `giveKeyboardBack`'s order, and what each place must be to count.
 */
import { createPinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import ConfirmDialog from "../components/ConfirmDialog.vue";
import {
	giveKeyboardBack,
	giveLostKeyboardBack,
	setDialogPlace,
	setWindowPlace,
} from "./useModalFocus.js";

let app: App | null = null;

function control(id: string, parent: Element = document.body): HTMLButtonElement {
	const el = document.createElement("button");
	el.id = id;
	el.textContent = id;
	parent.append(el);
	return el;
}

/** An open modal without a keyboard of its own, as the settings are to the shared function. */
function modal(): HTMLElement {
	const el = document.createElement("div");
	el.setAttribute("aria-modal", "true");
	document.body.append(el);
	return el;
}

const focused = () => document.activeElement?.id;

/** What takes the keyboard from a control: each for a reason of its own. */
const CANNOT: Array<[string, (el: HTMLButtonElement) => void]> = [
	["gone", (el) => el.remove()],
	["hidden", (el) => el.style.setProperty("display", "none")],
	["in a hidden part", (el) => wrap(el).style.setProperty("display", "none")],
	["invisible", (el) => el.style.setProperty("visibility", "hidden")],
	["disabled", (el) => el.setAttribute("disabled", "")],
	["in an inert part", (el) => wrap(el).setAttribute("inert", "")],
];

function wrap(el: HTMLElement): HTMLElement {
	const part = document.createElement("div");
	el.replaceWith(part);
	part.append(el);
	return part;
}

beforeEach(() => {
	setWindowPlace(() => document.getElementById("window"));
});

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.innerHTML = "";
	setWindowPlace(() => null);
});

describe("giving the keyboard back", () => {
	it("goes to what had it, then to the caller's place, then to the window's", () => {
		const back = control("back");
		const near = control("near");
		control("window");
		giveKeyboardBack(back, () => near);
		expect(focused()).toBe("back");
		giveKeyboardBack(null, () => near);
		expect(focused()).toBe("near");
		giveKeyboardBack(null);
		expect(focused()).toBe("window");
	});

	it.each(CANNOT)("passes over what had it when it is %s", (_, spoil) => {
		const back = control("back");
		control("window");
		spoil(back);
		giveKeyboardBack(back);
		expect(focused()).toBe("window");
	});

	it.each(CANNOT)("passes over the caller's place when it is %s", (_, spoil) => {
		const near = control("near");
		control("window");
		spoil(near);
		giveKeyboardBack(null, () => near);
		expect(focused()).toBe("window");
	});

	it("never counts the page itself as what had it", () => {
		control("window");
		giveKeyboardBack(document.body);
		expect(focused()).toBe("window");
	});

	it("stays in the dialog still open, whatever is behind it", () => {
		const back = control("back");
		const near = control("near");
		control("window");
		const dialog = modal();
		control("inside", dialog);
		giveKeyboardBack(back, () => near);
		expect(focused()).toBe("inside");
	});

	it("reaches no control behind an open dialog that has none", () => {
		const back = control("back");
		control("window");
		modal();
		giveKeyboardBack(back);
		expect(document.activeElement).toBe(document.body);
	});

	it.each(CANNOT.slice(1))("takes a dialog's next control when its first is %s", (_, spoil) => {
		const dialog = modal();
		const first = control("first", dialog);
		control("second", dialog);
		spoil(first);
		giveKeyboardBack(null);
		expect(focused()).toBe("second");
	});

	it("takes the place a dialog names before its first control, one Tab does not reach too", async () => {
		app = createApp({
			setup() {
				const root = ref<HTMLElement | null>(null);
				setDialogPlace(root, () => document.getElementById("page"));
				return () =>
					h("div", { ref: root, "aria-modal": "true" }, [
						h("button", { id: "close" }, "close"),
						h("div", { id: "page", tabindex: -1 }, "page"),
					]);
			},
		});
		app.mount(document.body.appendChild(document.createElement("div")));
		await nextTick();
		giveKeyboardBack(null);
		expect(focused()).toBe("page");
		document.getElementById("page")?.remove();
		giveKeyboardBack(null);
		expect(focused()).toBe("close");
	});

	it("leaves the keyboard where it is, unless what has it can no longer hold it", () => {
		control("window");
		const other = control("other");
		other.focus();
		giveLostKeyboardBack(null);
		expect(focused()).toBe("other");
		other.disabled = true;
		giveLostKeyboardBack(null);
		expect(focused()).toBe("window");
	});
});

describe("a dialog that closes", () => {
	it.each(CANNOT)(
		"gives the keyboard to the window's place, its opener being %s",
		async (_, spoil) => {
			const opener = control("back");
			control("window");
			opener.focus();
			const visible = ref(true);
			const root = document.createElement("div");
			document.body.append(root);
			app = createApp({
				render: () =>
					h(ConfirmDialog, {
						visible: visible.value,
						title: "Sure?",
						message: "Sure?",
						confirmLabel: "Yes",
					}),
			});
			app.use(createPinia());
			app.mount(root);
			await nextTick();
			await nextTick();
			expect(document.querySelector(".confirm-dialog")?.contains(document.activeElement)).toBe(
				true,
			);
			spoil(opener);
			visible.value = false;
			await nextTick();
			await nextTick();
			expect(focused()).toBe("window");
		},
	);
});
