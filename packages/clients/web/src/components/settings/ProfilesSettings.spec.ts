/**
 * Deleting a profile from the keyboard (#637). The confirmation is a modal alertdialog: the
 * keyboard goes onto Cancel, the harmless answer; Esc cancels and Tab stays inside; the keyboard
 * then comes back to the Delete button it came from, or, once that profile is gone, to the list.
 */
import type { LaunchProfile } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useProfilesStore } from "../../stores/profiles.js";
import ProfilesSettings from "./ProfilesSettings.vue";

const STAMP = "2026-09-29T00:00:00.000Z";

function profile(id: string, name: string, sortOrder: number): LaunchProfile {
	return {
		id,
		name,
		shell: "bash",
		mode: "shell",
		elevated: false,
		supportedOs: "any",
		iconType: "auto",
		sortOrder,
		createdAt: STAMP,
		updatedAt: STAMP,
	} as LaunchProfile;
}

let app: App | null = null;
let root: HTMLElement;
let pinia: ReturnType<typeof createPinia>;

function mountProfiles() {
	const profilesStore = useProfilesStore();
	vi.spyOn(profilesStore, "fetchProfiles").mockResolvedValue();
	const remove = vi.spyOn(profilesStore, "deleteProfile").mockImplementation(async (id: string) => {
		profilesStore.profiles = profilesStore.profiles.filter((p) => p.id !== id);
	});
	profilesStore.profiles = [profile("p1", "Bash", 0), profile("p2", "Zsh", 1)];
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(ProfilesSettings) });
	app.use(pinia);
	app.mount(root);
	return { remove };
}

beforeEach(() => {
	pinia = createPinia();
	setActivePinia(pinia);
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
	document.documentElement.removeAttribute("lang");
	localStorage.removeItem("lasterm:display-language");
});

async function settle(): Promise<void> {
	for (let i = 0; i < 4; i++) await nextTick();
}

const deleteButtons = (): HTMLButtonElement[] => [
	...root.querySelectorAll<HTMLButtonElement>('button[aria-label="Delete profile"]'),
];

async function press(key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
	(document.activeElement ?? document.body).dispatchEvent(event);
	await settle();
	return event;
}

describe("Deleting a profile", () => {
	it("translates an open confirmation, preserves the profile name, and keeps Escape on cancel", async () => {
		const { remove } = mountProfiles();
		useProfilesStore().profiles = [profile("p1", "<b>{name}</b>", 0)];
		await settle();
		deleteButtons()[0]?.click();
		await settle();
		const dialog = document.querySelector('[role="alertdialog"]');

		await useDisplayLanguageStore(pinia).choose("ja");
		await settle();

		expect(document.querySelector('[role="alertdialog"]')).toBe(dialog);
		expect(dialog?.querySelector("h2")?.textContent?.trim()).toBe("プロファイルを削除");
		expect(dialog?.querySelector("p")?.textContent?.trim()).toBe(
			"<b>{name}</b> を削除しますか？この操作は取り消せません。このプロファイルを使用中の端末には影響しません。",
		);
		expect(dialog?.querySelector("strong")?.textContent).toBe("<b>{name}</b>");
		expect(document.activeElement?.textContent?.trim()).toBe("キャンセル");
		await press("Escape");
		expect(remove).not.toHaveBeenCalled();
	});

	it("asks in a modal alertdialog, with the keyboard on Cancel", async () => {
		mountProfiles();
		await settle();
		deleteButtons()[1]?.focus();
		deleteButtons()[1]?.click();
		await settle();
		const dialog = document.querySelector('[role="alertdialog"]') as HTMLElement;
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
			"Delete Profile",
		);
		expect(
			document.getElementById(dialog.getAttribute("aria-describedby") ?? "")?.textContent?.trim(),
		).toBe("Delete Zsh? This cannot be undone. Terminals using this profile will not be affected.");
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		expect(
			[...dialog.querySelectorAll("button")].map((b) => [b.textContent?.trim(), b.className]),
		).toEqual([
			["Cancel", expect.stringContaining("app-button--ordinary")],
			["Delete", expect.stringContaining("app-button--danger")],
		]);
	});

	it.each([
		["Cancel", () => document.querySelector<HTMLElement>(".delete-confirm-cancel")],
		["a press beside", () => document.querySelector('[role="alertdialog"]')?.parentElement],
	] as const)("deletes nothing on %s, and gives the keyboard back", async (_, target) => {
		const { remove } = mountProfiles();
		await settle();
		const second = deleteButtons()[1] as HTMLButtonElement;
		second.focus();
		second.click();
		await settle();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		target()?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		target()?.click();
		await settle();
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(remove).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(second);
	});

	it("cancels on Esc, which it keeps, and gives the keyboard back to the Delete button", async () => {
		mountProfiles();
		await settle();
		const second = deleteButtons()[1] as HTMLButtonElement;
		second.focus();
		second.click();
		await settle();
		const esc = await press("Escape");
		// Kept from Settings, whose Esc would otherwise go to the menu.
		expect(esc.defaultPrevented).toBe(true);
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(document.activeElement).toBe(second);
	});

	it("keeps Tab inside", async () => {
		mountProfiles();
		await settle();
		deleteButtons()[0]?.click();
		await settle();
		const back = await press("Tab", { shiftKey: true });
		expect(back.defaultPrevented).toBe(true);
		expect(document.querySelector('[role="alertdialog"]')?.contains(document.activeElement)).toBe(
			true,
		);
	});

	it("gives the keyboard to the list once the profile is gone with its button", async () => {
		const { remove } = mountProfiles();
		await settle();
		deleteButtons()[1]?.focus();
		deleteButtons()[1]?.click();
		await settle();
		expect(remove).not.toHaveBeenCalled();
		const action = document.querySelector(".app-button--danger") as HTMLButtonElement;
		action.click();
		action.click();
		await settle();
		expect(remove.mock.calls).toEqual([["p2"]]);
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(root.contains(document.activeElement)).toBe(true);
		expect(document.activeElement).not.toBe(document.body);
	});
});

// The list and the form replace each other: the button that had the keyboard goes with its own.
describe("A profile's form", () => {
	const named = (name: string): HTMLButtonElement => {
		const found = [...root.querySelectorAll("button")].find(
			(el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name,
		);
		if (found === undefined) throw new Error(`no button "${name}"`);
		return found;
	};
	const editButtons = () => [
		...root.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit profile"]'),
	];
	const use = async (el: HTMLElement | undefined) => {
		el?.focus();
		expect(document.activeElement).toBe(el);
		el?.click();
		await settle();
	};

	it("opens on the name, to add or to edit", async () => {
		mountProfiles();
		await settle();
		await use(named("+ Add Profile"));
		expect(document.activeElement?.id).toBe("pf-name");
		await use(named("Cancel"));
		await use(editButtons()[1]);
		expect(document.activeElement?.id).toBe("pf-name");
	});

	it("gives the keyboard back to Add profile when a new one is cancelled", async () => {
		mountProfiles();
		await settle();
		await use(named("+ Add Profile"));
		await use(named("Cancel"));
		expect(document.activeElement).toBe(named("+ Add Profile"));
	});

	it("gives it back to Edit of the profile whose changes are cancelled", async () => {
		mountProfiles();
		await settle();
		await use(editButtons()[1]);
		await use(named("Cancel"));
		expect(document.activeElement).toBe(editButtons()[1]);
	});

	it("has the keyboard on Save again once the hub has refused it", async () => {
		mountProfiles();
		await settle();
		let refuse = (_: Error) => {};
		vi.spyOn(useProfilesStore(), "updateProfile").mockImplementation(
			() =>
				new Promise((_, reject) => {
					refuse = reject;
				}),
		);
		await use(editButtons()[1]);
		const save = named("Save");
		await use(save);
		expect(save.disabled).toBe(true);
		// A browser takes the keyboard off a disabled button; happy-dom leaves it there.
		const elsewhere = document.createElement("button");
		document.body.append(elsewhere);
		elsewhere.focus();
		elsewhere.remove();
		expect(document.activeElement).toBe(document.body);
		refuse(new Error("no"));
		await settle();
		expect(root.querySelector('[role="alert"]')).not.toBeNull();
		expect(document.activeElement).toBe(save);
	});

	it("gives it back to Edit of the profile saved, or to Add profile for a new one", async () => {
		mountProfiles();
		await settle();
		const store = useProfilesStore();
		vi.spyOn(store, "updateProfile").mockImplementation(async (id) => {
			// The hub's order can change with it.
			store.profiles = [profile("p2", "Zsh", 0), profile("p1", "Bash", 1)];
			return profile(id, "Zsh", 0);
		});
		await use(editButtons()[1]);
		await use(named("Save"));
		expect(document.activeElement).toBe(editButtons()[0]);

		vi.spyOn(store, "createProfile").mockResolvedValue(profile("p3", "Fish", 2));
		await use(named("+ Add Profile"));
		for (const [id, value] of [
			["pf-name", "Fish"],
			["pf-shell", "fish"],
		]) {
			const field = document.getElementById(id as string) as HTMLInputElement;
			field.value = value as string;
			field.dispatchEvent(new Event("input", { bubbles: true }));
		}
		await use(named("Save"));
		expect(document.activeElement).toBe(named("+ Add Profile"));
	});
});
