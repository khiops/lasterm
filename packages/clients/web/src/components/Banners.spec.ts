import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import HubUpdateBanner from "./HubUpdateBanner.vue";
import UnreadLinesBar from "./UnreadLinesBar.vue";

const mocks = vi.hoisted(() => ({ applyUpdate: vi.fn() }));
vi.mock("../composables/useHubUpdate.js", async () => {
	const { ref } = await import("vue");
	return { useHubUpdate: () => ({ bannerVisible: ref(true), applyUpdate: mocks.applyUpdate }) };
});

let app: App | null = null;
let root: HTMLElement;

function mount(render: () => ReturnType<typeof h>) {
	const pinia = createPinia();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render });
	app.use(pinia);
	app.mount(root);
	return useDisplayLanguageStore(pinia);
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	mocks.applyUpdate.mockClear();
});

it("translates an offered hub reload without activating it", async () => {
	const language = mount(() => h(HubUpdateBanner));
	const button = document.querySelector<HTMLButtonElement>(".hub-update-reload");
	expect(button?.textContent?.trim()).toBe("Reload");
	try {
		await language.choose("fr");
		await nextTick();
		expect(document.querySelector(".hub-update-text")?.textContent?.trim()).toBe(
			"Lasterm a été mis à jour sur le hub.",
		);
		expect(button?.textContent?.trim()).toBe("Recharger");
		expect(mocks.applyUpdate).not.toHaveBeenCalled();
		button?.click();
		expect(mocks.applyUpdate).toHaveBeenCalledOnce();
	} finally {
		await language.choose("system");
	}
});

it("renders singular and capped unread counts and preserves both actions", async () => {
	const lineCount = ref(1);
	const onMark = vi.fn();
	const onJump = vi.fn();
	const language = mount(() =>
		h(UnreadLinesBar, {
			lineCount: lineCount.value,
			show: true,
			onMarkRead: onMark,
			onJumpToBottom: onJump,
		}),
	);
	expect(root.querySelector(".unread-lines-text")?.textContent?.trim()).toBe("1 new line");
	try {
		await language.choose("fr");
		await nextTick();
		expect(root.querySelector(".unread-lines-text")?.textContent?.trim()).toBe("1 nouvelle ligne");
		lineCount.value = 1200;
		await nextTick();
		expect(root.querySelector(".unread-lines-text")?.textContent?.trim()).toBe(
			"999+ nouvelles lignes",
		);
		const jump = root.querySelector<HTMLButtonElement>(".unread-lines-btn--jump");
		expect(jump?.getAttribute("aria-label")).toBe("Aller en bas");
		jump?.click();
		root
			.querySelector<HTMLButtonElement>(".unread-lines-btn:not(.unread-lines-btn--jump)")
			?.click();
		expect(onJump).toHaveBeenCalledOnce();
		expect(onMark).toHaveBeenCalledOnce();
	} finally {
		await language.choose("system");
	}
});
