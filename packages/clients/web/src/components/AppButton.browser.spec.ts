/**
 * The window's button (#1378), as a browser draws it and as a form takes it. What it looks like in
 * each theme is ThemeContrast.browser.spec.ts's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, type Component, createApp, h, nextTick, ref } from "vue";
import "../styles/base.css";
import AppButton from "./AppButton.vue";

let app: App | null = null;
let form: HTMLFormElement;
const submitted = vi.fn((event: Event) => event.preventDefault());

beforeEach(() => {
	submitted.mockClear();
	form = document.createElement("form");
	form.addEventListener("submit", submitted);
	document.body.appendChild(form);
});

afterEach(() => {
	app?.unmount();
	app = null;
	form.remove();
});

function mount(props: Record<string, unknown>, content = "Save"): HTMLButtonElement {
	app?.unmount();
	app = createApp({ render: () => h(AppButton as Component, props, () => content) });
	app.mount(form);
	const button = form.querySelector("button");
	if (button === null) throw new Error("not a native button");
	return button;
}

const KINDS = ["main", "ordinary", "quiet", "danger"] as const;
const HEIGHTS = [
	["small", 24],
	["medium", 30],
	["large", 36],
] as const;

describe("AppButton", () => {
	it.each(KINDS.flatMap((kind) => HEIGHTS.map(([size, height]) => [kind, size, height] as const)))(
		"%s, %s, is a native button %i px high, as its words need",
		(kind, size, height) => {
			const button = mount({ kind, size });
			const box = button.getBoundingClientRect();
			expect(box.height).toBe(height);
			expect(box.width).toBeGreaterThan(height);
			expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
		},
	);

	it("draws each kind on its own ground", () => {
		const GROUNDS = {
			main: "rgb(1, 1, 1)",
			ordinary: "rgb(2, 2, 2)",
			quiet: "rgba(0, 0, 0, 0)",
			danger: "rgb(3, 3, 3)",
		};
		form.style.cssText =
			"--s-main: rgb(1, 1, 1); --s-hover: rgb(2, 2, 2); --s-danger-rest: rgb(3, 3, 3)";
		for (const kind of KINDS)
			expect(getComputedStyle(mount({ kind })).backgroundColor, kind).toBe(GROUNDS[kind]);
	});

	it("clicks once, without submitting the form it is in", () => {
		const onClick = vi.fn();
		mount({ onClick }).click();
		expect(onClick).toHaveBeenCalledOnce();
		expect(submitted).not.toHaveBeenCalled();
	});

	it("does nothing when disabled", () => {
		const onClick = vi.fn();
		const button = mount({ onClick, disabled: true });
		button.click();
		button.focus();
		expect(onClick).not.toHaveBeenCalled();
		expect(document.activeElement).not.toBe(button);
	});

	it.each(HEIGHTS)("%s, with an icon alone, is a square of %i px, named", (size, height) => {
		const button = mount({ size, icon: true, label: "Close" }, "");
		const box = button.getBoundingClientRect();
		expect([box.width, box.height]).toEqual([height, height]);
		expect(button.getAttribute("aria-label")).toBe("Close");
		expect(button.title).toBe("Close");
	});

	it("changes its ground at once with its words, so that they are read when it turns off or on", async () => {
		form.style.cssText =
			"--s-main: rgb(1, 1, 1); --s-main-text: rgb(2, 2, 2); --s-disabled: rgb(3, 3, 3)";
		const disabled = ref(false);
		app = createApp({
			render: () =>
				h(AppButton as Component, { kind: "main", disabled: disabled.value }, () => "Save"),
		});
		app.mount(form);
		const drawn = () => {
			const { backgroundColor, color } = getComputedStyle(form.querySelector("button")!);
			return [backgroundColor, color];
		};
		expect(drawn()).toEqual(["rgb(1, 1, 1)", "rgb(2, 2, 2)"]);
		disabled.value = true;
		await nextTick();
		expect(drawn()).toEqual(["rgba(0, 0, 0, 0)", "rgb(3, 3, 3)"]);
		disabled.value = false;
		await nextTick();
		expect(drawn()).toEqual(["rgb(1, 1, 1)", "rgb(2, 2, 2)"]);
	});
});
