/**
 * The list of profiles beside the "+" (#1378): what has the keyboard while it is read, once it is
 * there and in "Run command…", and which reply it shows. Mounted with its real stores, under the
 * tab bar's button as TabBar mounts it.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, reactive } from "vue";
import { useChannelsStore } from "../stores/channels.js";
import { type HostVisibleProfile, useProfilesStore } from "../stores/profiles.js";
import ProfileDropdown from "./ProfileDropdown.vue";

const profile = (id: string, more: Partial<HostVisibleProfile> = {}) =>
	({ id, name: id, shell: `/bin/${id}`, ...more }) as HostVisibleProfile;

let app: App | null = null;
let button: HTMLButtonElement;
let state: { visible: boolean; hostId: string | null };
/** The replies the list waits for, in the order it asked. */
let asked: Array<{ hostId: string; reply: (profiles: HostVisibleProfile[]) => void }>;

beforeEach(() => {
	const pinia = createPinia();
	setActivePinia(pinia);
	asked = [];
	vi.spyOn(useProfilesStore(), "fetchHostProfiles").mockImplementation(
		(hostId) => new Promise((reply) => asked.push({ hostId, reply })),
	);
	button = document.createElement("button");
	document.body.appendChild(button);
	const root = document.createElement("div");
	document.body.appendChild(root);
	state = reactive({ visible: false, hostId: "h1" });
	app = createApp({
		render: () =>
			h(ProfileDropdown, {
				visible: state.visible,
				anchorEl: button,
				hostId: state.hostId,
				onClose: () => {
					state.visible = false;
				},
			}),
	});
	app.use(pinia);
	app.mount(root);
	button.addEventListener("click", () => {
		state.visible = !state.visible;
	});
});

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

async function drawn(): Promise<void> {
	for (let i = 0; i < 6; i++) await nextTick();
}

async function toggle(): Promise<void> {
	button.focus();
	button.click();
	await drawn();
}

async function key(name: string, more: KeyboardEventInit = {}): Promise<KeyboardEvent> {
	const event = new KeyboardEvent("keydown", {
		key: name,
		bubbles: true,
		cancelable: true,
		...more,
	});
	document.activeElement?.dispatchEvent(event);
	await drawn();
	return event;
}

/** What is started, and on which host. */
function spawned() {
	useChannelsStore().activeHostId = "h1";
	return vi.spyOn(useChannelsStore(), "spawnChannel").mockResolvedValue(undefined as never);
}

const list = () => document.querySelector<HTMLElement>(".profile-dropdown");
const names = () =>
	[...document.querySelectorAll(".profile-dropdown__name")].map((el) => el.textContent?.trim());
const onEntry = () => document.activeElement?.textContent?.trim();

describe("the profiles list", () => {
	it("holds the keyboard while it reads, then puts it on the first profile", async () => {
		await toggle();
		expect(document.activeElement).toBe(list());
		// A menu says nothing without an entry: the waiting text is one, that cannot be used.
		expect(list()?.querySelector('[role="menuitem"][aria-disabled="true"]')?.textContent).toMatch(
			/Loading/,
		);
		asked[0]?.reply([profile("bash"), profile("zsh")]);
		await drawn();
		expect(names()).toEqual(["bash", "zsh"]);
		expect(onEntry()).toMatch(/^bash/);
	});

	it("starts the profile chosen, once, and gives the keyboard back to its button", async () => {
		const spawn = spawned();
		await toggle();
		asked[0]?.reply([profile("bash"), profile("zsh")]);
		await drawn();
		await key("ArrowDown");
		await key("Enter");
		expect(spawn).toHaveBeenCalledExactlyOnceWith("h1", { launchProfileId: "zsh" });
		expect(list()).toBeNull();
		expect(document.activeElement).toBe(button);
	});

	it("closes on its button, pressed again", async () => {
		await toggle();
		expect(list()).not.toBeNull();
		button.click();
		await drawn();
		expect(list()).toBeNull();
	});

	it("marks the host's default profile alone", async () => {
		await toggle();
		asked[0]?.reply([profile("bash", { overrideType: "default" }), profile("zsh")]);
		await drawn();
		const marks = [...document.querySelectorAll('.profile-dropdown [role="img"]')];
		expect(marks.map((mark) => mark.closest("button")?.textContent?.trim())).toEqual([
			expect.stringMatching(/^bash/),
		]);
	});

	it("still offers a command when the profiles cannot be read, or there is no host", async () => {
		vi.mocked(useProfilesStore().fetchHostProfiles).mockRejectedValueOnce(new Error("down"));
		await toggle();
		expect(onEntry()).toBe("Run command…");
		await key("Escape");
		state.hostId = null;
		await drawn();
		await toggle();
		expect(onEntry()).toBe("Run command…");
		expect(asked).toEqual([]);
	});

	it("turns Run command into its field, with the keyboard, and Escape gives it back", async () => {
		const run = spawned();
		await toggle();
		asked[0]?.reply([profile("bash")]);
		await drawn();
		await key("End");
		expect(onEntry()).toBe("Run command…");
		await key("Enter");
		const field = document.querySelector<HTMLInputElement>(".profile-dropdown input");
		expect(document.activeElement).toBe(field);
		expect(names()).toEqual(["bash"]);
		// A menu may hold no field: the profiles are one beside it.
		expect(field?.closest('[role="menu"]')).toBeNull();
		expect(field?.closest('[role="group"]')).toBe(list());
		expect(document.querySelectorAll('[role="menu"] > [role="menuitem"]')).toHaveLength(1);
		await key("Escape");
		expect(list()).toBeNull();
		expect(document.activeElement).toBe(button);
		expect(run).not.toHaveBeenCalled();
	});

	it("runs what was typed once, and closes", async () => {
		const run = spawned();
		await toggle();
		asked[0]?.reply([]);
		await drawn();
		await key("Enter");
		const field = document.querySelector<HTMLInputElement>(".profile-dropdown input");
		if (field === null) throw new Error("no field");
		field.value = "htop -d 5";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		// These are the field's: the caret, a space, the end of a composed word.
		for (const name of ["ArrowLeft", "ArrowUp", "Home", " "]) {
			expect((await key(name)).defaultPrevented).toBe(false);
		}
		expect((await key("Enter", { isComposing: true })).defaultPrevented).toBe(false);
		await key("Enter", { repeat: true });
		// So is its own menu, with the browser's copy and paste.
		const ownMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
		field.dispatchEvent(ownMenu);
		expect(ownMenu.defaultPrevented).toBe(false);
		expect(document.activeElement).toBe(field);
		expect(run).not.toHaveBeenCalled();
		await key("Enter");
		expect(run).toHaveBeenCalledExactlyOnceWith("h1", {
			shell: "htop",
			args: ["-d", "5"],
			directProcess: true,
		});
		expect(list()).toBeNull();
		expect(document.activeElement).toBe(button);
	});

	it("closes when another host becomes the active one", async () => {
		await toggle();
		asked[0]?.reply([profile("bash")]);
		await drawn();
		state.hostId = "h2";
		await drawn();
		expect(list()).toBeNull();
	});

	it.each(["Escape", "Tab"])("closes on %s while it reads", async (name) => {
		await toggle();
		expect((await key(name)).defaultPrevented).toBe(true);
		expect(list()).toBeNull();
		expect(document.activeElement).toBe(button);
	});

	it.each(["h1", "h2"])(
		"leaves a second opening, on %s, waiting when the first one's reply comes",
		async (second) => {
			await toggle();
			await key("Escape");
			state.hostId = second;
			await drawn();
			await toggle();
			expect(asked.map(({ hostId }) => hostId)).toEqual(["h1", second]);
			asked[0]?.reply([profile("bash")]);
			await drawn();
			expect(names()).toEqual([]);
			expect(document.activeElement).toBe(list());
			asked[1]?.reply([profile("fish")]);
			await drawn();
			expect(names()).toEqual(["fish"]);
			expect(onEntry()).toMatch(/^fish/);
		},
	);
});
