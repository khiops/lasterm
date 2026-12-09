/**
 * The desktop's update dialog and its notices (STORE-UPDATE-NOTICE, #1214): when it shows, what
 * each button asks the desktop, its keyboard, and the notices shown once as toasts.
 */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useDesktopUpdatesStore } from "../stores/desktopUpdates.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useSettingsStore } from "../stores/settings.js";
import { useToastStore } from "../stores/toast.js";
import { connectUpdateState, type UpdateState } from "../utils/desktop-updates.js";
import UpdateDialog from "./UpdateDialog.vue";

const mocks = vi.hoisted(() => ({
	invoke: vi.fn(),
	hubFetch: vi.fn(),
	listen: vi.fn(),
	/** The native window, as `@tauri-apps/api/window` gives it. */
	win: {
		isVisible: vi.fn(),
		isMinimized: vi.fn(),
		onResized: vi.fn(),
		onFocusChanged: vi.fn(),
	},
	windowEvents: [] as (() => void)[],
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => mocks.win }));
vi.mock("../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

const KEY_25 = "O2CSI.Lasterm_0.25.0.0_x64__sx7tynvv0nmw4";
const KEY_26 = "O2CSI.Lasterm_0.26.0.0_x64__sx7tynvv0nmw4";

/** An eligible state; `offer: null` leaves the offer out. */
function eligible(
	overrides: Omit<Partial<UpdateState>, "offer"> & { offer?: UpdateState["offer"] | null } = {},
): UpdateState {
	const { offer, ...rest } = overrides;
	const state: UpdateState = {
		seq: 1,
		eligible: true,
		mode: "ask",
		runningVersion: "0.24.0.0",
		checking: "idle",
		offer: { key: KEY_25, occurrence: 1, mandatory: false, signal: "true" },
		wantsDialog: true,
		notices: [],
		...rest,
	};
	if (offer === null) delete state.offer;
	else if (offer !== undefined) state.offer = offer;
	return state;
}

let app: App | null = null;
let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
	pinia = createPinia();
	setActivePinia(pinia);
	mocks.invoke.mockReset();
	mocks.invoke.mockResolvedValue(undefined);
	mocks.hubFetch.mockReset().mockImplementation(async () => Response.json({ version: null }));
	mocks.listen.mockReset();
	mocks.windowEvents.length = 0;
	mocks.win.isVisible.mockReset().mockResolvedValue(true);
	mocks.win.isMinimized.mockReset().mockResolvedValue(false);
	for (const subscribe of [mocks.win.onResized, mocks.win.onFocusChanged]) {
		subscribe.mockReset().mockImplementation(async (handler: () => void) => {
			mocks.windowEvents.push(handler);
			return () => undefined;
		});
	}
	Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.innerHTML = "";
	Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

/** The page runs in the desktop app, whose window the dialog follows. */
function inDesktop(): void {
	Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
}

/** The window moved: minimized, restored, hidden or shown again. */
function windowEvent(): void {
	for (const handler of mocks.windowEvents) handler();
}

/** Lets the dynamic imports, the commands and Vue's updates run their course. */
async function settle(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		await nextTick();
	}
}

async function mountDialog(state: UpdateState | null) {
	const store = useDesktopUpdatesStore();
	store.state = state;
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(UpdateDialog) });
	app.use(pinia);
	app.mount(root);
	await settle();
	return store;
}

const dialog = () => document.querySelector<HTMLElement>("[data-update-dialog]");
const button = (label: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("[data-update-dialog] button")].find(
		(element) => element.textContent?.trim() === label,
	);
const invoked = (command: string) =>
	mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
const confirmation = () => document.querySelector<HTMLElement>("[data-store-update-confirmation]");
const confirmButton = () => confirmation()?.querySelector<HTMLButtonElement>(".btn-danger");

async function submitUpdate(): Promise<void> {
	button("Update now")?.click();
	await settle();
	confirmButton()?.click();
	await settle();
}

describe("when the update dialog shows (AC-8)", () => {
	it("waits for another modal dialog and for a hidden window, then shows", async () => {
		const other = document.createElement("div");
		other.setAttribute("aria-modal", "true");
		document.body.appendChild(other);
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		await mountDialog(eligible());
		expect(dialog()).toBeNull();
		expect(mocks.hubFetch).not.toHaveBeenCalled();

		other.remove();
		await settle();
		expect(dialog()).toBeNull();
		expect(mocks.hubFetch).not.toHaveBeenCalled();

		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		document.dispatchEvent(new Event("visibilitychange"));
		await settle();
		expect(dialog()).not.toBeNull();
		expect(mocks.hubFetch).toHaveBeenCalledTimes(1);
	});

	it("hides, unsnoozed, for a dialog that comes after it, and comes back", async () => {
		await mountDialog(eligible());
		expect(dialog()).not.toBeNull();
		const prompt = document.createElement("div");
		prompt.setAttribute("aria-modal", "true");
		prompt.setAttribute("aria-label", "SSH password");
		document.body.appendChild(prompt);
		await settle();
		expect(dialog()).toBeNull();
		expect(invoked("snooze_update")).toEqual([]);
		prompt.remove();
		await settle();
		expect(dialog()).not.toBeNull();
		// Back, it has the keyboard again.
		expect(document.activeElement?.textContent?.trim()).toBe("Later");
	});

	it("goes when the Settings panel that opened it goes", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		settings.appendChild(opener);
		document.body.appendChild(settings);
		const store = await mountDialog(eligible({ mode: "off", wantsDialog: false }));
		store.openFromSettings();
		await settle();
		expect(dialog()).not.toBeNull();
		settings.remove();
		await settle();
		expect(dialog()).toBeNull();
		expect(store.openedFromSettings).toBe(false);
	});

	it("does not show by itself when the desktop does not want it", async () => {
		await mountDialog(eligible({ wantsDialog: false }));
		expect(dialog()).toBeNull();
	});

	it("opened from Settings, shows above the Settings panel in every mode", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		settings.appendChild(opener);
		document.body.appendChild(settings);
		const store = await mountDialog(eligible({ mode: "off", wantsDialog: false }));
		expect(dialog()).toBeNull();
		store.openFromSettings();
		await settle();
		expect(dialog()).not.toBeNull();
	});

	it("carries the sessions warning, which describes it", async () => {
		await mountDialog(eligible());
		const body = document.getElementById("update-dialog-body");
		expect(dialog()?.getAttribute("aria-describedby")).toBe("update-dialog-body");
		expect(document.querySelector(".update-sessions")?.textContent).toBe(
			"Installing the update may close Lasterm, or the Microsoft Store may ask you to close it. Save your work first: terminals on this computer can end, whoever is viewing them, and file transfers in progress stop. Terminals kept by a Lasterm agent on another host usually keep running (a host that ends a user's processes at logout may end them): select the host after the update to reattach them. Other SSH terminals end.",
		);
		expect(body?.textContent).toContain("Update now asks before opening the Microsoft Store");
		expect(dialog()?.querySelector("#update-dialog-title")?.textContent).toBe(
			"A newer version of Lasterm is available",
		);
	});

	it("shows the running version and keeps the Store offer unnumbered", async () => {
		const offer = { key: KEY_25, occurrence: 1, mandatory: false, signal: "true" } as const;
		await mountDialog(eligible({ offer }));
		expect(dialog()?.querySelector("#update-dialog-title")?.textContent).toBe(
			"A newer version of Lasterm is available",
		);
		expect(document.querySelector("#update-dialog-body > p")?.textContent).toBe(
			"You are running 0.24.0.",
		);
	});

	it("looks up the latest publication only when the Store notice is visible", async () => {
		mocks.hubFetch.mockResolvedValue(Response.json({ version: "0.10.0" }));
		const store = await mountDialog(eligible({ offer: null }));
		expect(mocks.hubFetch).not.toHaveBeenCalled();
		store.state = eligible({ runningVersion: "0.9.9.0" });
		await settle();
		expect(mocks.hubFetch).toHaveBeenCalledTimes(1);
		expect(dialog()?.textContent).toContain("You are running 0.9.9.");
		expect(dialog()?.textContent).toContain("Latest stable release on GitHub: 0.10.0.");
	});

	it("waits for a pre-existing dialog to close before performing the lookup", async () => {
		const store = await mountDialog(eligible({ offer: null }));
		const prompt = document.createElement("div");
		prompt.setAttribute("aria-modal", "true");
		document.body.appendChild(prompt);
		store.state = eligible();
		await settle();
		expect(dialog()).toBeNull();
		expect(mocks.hubFetch).not.toHaveBeenCalled();
		prompt.remove();
		await settle();
		expect(dialog()).not.toBeNull();
		expect(mocks.hubFetch).toHaveBeenCalledTimes(1);
	});

	it.each(["0.24.0", "0.23.9", "0.25.0-preview", null])(
		"leaves the Store action available without displaying publication %s",
		async (version) => {
			mocks.hubFetch.mockResolvedValue(Response.json({ version }));
			await mountDialog(eligible());
			expect(dialog()?.textContent).not.toContain("Latest stable release on GitHub");
			expect(button("Update now")?.disabled).toBe(false);
		},
	);

	it("keeps the offer actionable when a later GitHub lookup fails", async () => {
		const clock = vi.spyOn(Date, "now");
		try {
			clock.mockReturnValue(120_000);
			mocks.hubFetch.mockResolvedValueOnce(Response.json({ version: "0.25.0" }));
			const store = await mountDialog(eligible());
			expect(dialog()?.textContent).toContain("Latest stable release on GitHub: 0.25.0.");

			store.state = eligible({ seq: 2, offer: null });
			await settle();
			expect(dialog()).toBeNull();
			clock.mockReturnValue(181_000);
			mocks.hubFetch.mockRejectedValueOnce(new Error("network unavailable"));
			store.state = eligible({
				seq: 3,
				offer: { key: KEY_26, occurrence: 3, mandatory: false, signal: "true" },
			});
			await settle();
			expect(mocks.hubFetch).toHaveBeenCalledTimes(2);
			expect(dialog()?.textContent).not.toContain("Latest stable release on GitHub");
			expect(button("Update now")?.disabled).toBe(false);
		} finally {
			clock.mockRestore();
		}
	});
});

describe("the update dialog's buttons (AC-9)", () => {
	it.each(["Cancel", "Escape"])("asks before opening the Store and honours %s", async (action) => {
		await mountDialog(eligible());
		button("Update now")?.click();
		await settle();
		expect(invoked("open_store_updates")).toHaveLength(0);
		expect(invoked("confirm_store_update")).toHaveLength(0);
		const confirm = confirmation();
		expect(confirm).not.toBeNull();
		expect(confirm?.textContent).toContain("Local terminals can end");
		expect(
			document.getElementById(confirm?.getAttribute("aria-describedby") ?? "")?.textContent,
		).toContain("file transfers can stop");
		expect(confirm?.textContent).not.toContain("Minimize to tray");
		expect(confirm?.querySelector('input[type="checkbox"]')).toBeNull();
		expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
		if (action === "Cancel") (document.activeElement as HTMLButtonElement).click();
		else confirm?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(document.activeElement).toBe(button("Update now"));
		expect(invoked("confirm_store_update")).toHaveLength(0);
		expect(invoked("open_store_updates")).toHaveLength(0);
	});

	it("submits only the confirmed occurrence even while the release lookup waits", async () => {
		mocks.hubFetch.mockImplementation(() => new Promise(() => {}));
		mocks.invoke.mockResolvedValue(true);
		const store = await mountDialog(eligible());
		await submitUpdate();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }]);
		expect(invoked("snooze_update")).toEqual([]);
		expect(dialog()).toBeNull();
		store.state = eligible({ wantsDialog: false });
		await settle();
		expect(dialog()).toBeNull();
	});

	it("Update now refused: the message, no snooze, and it can be tried again", async () => {
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "confirm_store_update") throw "The Microsoft Store could not be opened.";
			return undefined;
		});
		await mountDialog(eligible());
		await submitUpdate();
		expect(invoked("snooze_update")).toEqual([]);
		expect(dialog()?.querySelector(".update-error")?.textContent).toBe(
			"The Microsoft Store could not be opened.",
		);
		expect(button("Update now")?.disabled).toBe(false);
		// Through a dialog that comes and goes, the refusal stays.
		const prompt = document.createElement("div");
		prompt.setAttribute("aria-modal", "true");
		document.body.appendChild(prompt);
		await settle();
		prompt.remove();
		await settle();
		expect(dialog()?.querySelector(".update-error")?.textContent).toBe(
			"The Microsoft Store could not be opened.",
		);
		mocks.invoke.mockResolvedValue(true);
		await submitUpdate();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }, { occurrence: 1 }]);
	});

	it("leaves Later and Esc to wait while Update now is on its way, and opens a page once", async () => {
		let opened: (() => void) | undefined;
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "confirm_store_update" || command === "open_store_page") {
				await new Promise<void>((resolve) => {
					opened = resolve;
				});
			}
			return true;
		});
		await mountDialog(eligible());
		await submitUpdate();
		confirmButton()?.click();
		confirmation()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(confirmation()).not.toBeNull();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }]);
		expect(invoked("snooze_update")).toEqual([]);
		opened?.();
		await settle();
		expect(confirmation()).toBeNull();
		expect(invoked("snooze_update")).toEqual([]);

		// See what's new pressed twice while the first is on its way: one page.
		await reload(eligible({ seq: 2 }));
		button("See what's new")?.click();
		button("See what's new")?.click();
		await settle();
		expect(invoked("open_store_page")).toHaveLength(1);
	});

	it("See what's new opens Lasterm's Store page and stays", async () => {
		await mountDialog(eligible());
		button("See what's new")?.click();
		await settle();
		expect(invoked("open_store_page")).toHaveLength(1);
		expect(dialog()).not.toBeNull();
		expect(invoked("confirm_store_update")).toEqual([]);
	});

	it("keeps a failed Store opening visible when a separate update check succeeds", async () => {
		mocks.invoke.mockRejectedValueOnce("The Microsoft Store could not be opened.");
		const store = await mountDialog(eligible({ checkError: "The Store did not answer." }));
		button("See what's new")?.click();
		await settle();
		expect(dialog()?.querySelector(".update-error")?.textContent).toBe(
			"The Microsoft Store could not be opened.",
		);
		store.state = eligible({ seq: 2 });
		await settle();
		expect(dialog()?.querySelector(".update-error")?.textContent).toBe(
			"The Microsoft Store could not be opened.",
		);
	});

	it("clears the retry instruction after a successful Store check for the same offer", async () => {
		const instruction = "Check for updates again before opening the Store.";
		mocks.invoke.mockRejectedValueOnce({ checkRequiredAtSeq: 1 }).mockResolvedValue(true);
		const store = await mountDialog(eligible({ checkError: "The Store did not answer." }));
		await submitUpdate();
		expect(dialog()?.querySelector(".update-error")?.textContent).toBe(instruction);
		store.state = eligible({ seq: 2 });
		await settle();
		expect(dialog()?.querySelector(".update-error")).toBeNull();
		await submitUpdate();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }, { occurrence: 1 }]);
		expect(dialog()).toBeNull();
	});

	it("Always update writes auto with the shown offer, then closes with its toast", async () => {
		const store = await mountDialog(eligible());
		store.openFromSettings();
		button("Always update")?.click();
		await settle();
		expect(invoked("choose_always_update")).toEqual([{ key: KEY_25 }]);
		expect(invoked("set_update_mode")).toEqual([]);
		expect(invoked("confirm_store_update")).toEqual([]);
		expect(store.openedFromSettings).toBe(false);
		expect(useToastStore().messages.at(-1)?.text).toBe(
			"Lasterm will no longer ask about ordinary updates. The Microsoft Store installs them while Lasterm is closed when its automatic updates are on. You can change this in Settings › Desktop.",
		);
	});

	it("Always update that fails keeps the dialog, with the error", async () => {
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "choose_always_update") throw "failed to replace update preference";
			return undefined;
		});
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		document.body.appendChild(opener);
		const store = await mountDialog(eligible());
		store.openFromSettings();
		button("Always update")?.click();
		await settle();
		expect(store.openedFromSettings).toBe(true);
		expect(dialog()?.querySelector(".update-error")?.textContent).toBe(
			"failed to replace update preference",
		);
	});

	it("Later and Esc snooze the shown offer; opened from Settings they do not", async () => {
		mocks.invoke.mockResolvedValue(true);
		const store = await mountDialog(eligible());
		button("Later")?.click();
		await settle();
		expect(invoked("snooze_update")).toEqual([{ key: KEY_25 }]);
		expect(invoked("confirm_store_update")).toEqual([]);

		dialog()?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		);
		await settle();
		expect(invoked("snooze_update")).toHaveLength(2);

		store.state = eligible({ wantsDialog: false });
		store.openFromSettings();
		await settle();
		button("Later")?.click();
		await settle();
		expect(invoked("snooze_update")).toHaveLength(2);
		expect(store.openedFromSettings).toBe(false);
	});

	it("has no Always update in auto", async () => {
		await mountDialog(
			eligible({
				mode: "auto",
				offer: { key: KEY_25, occurrence: 1, mandatory: false, signal: "false" },
			}),
		);
		expect(button("Always update")).toBeUndefined();
		expect(button("Update now")).toBeDefined();
	});
});

describe("the update dialog's keyboard and names (AC-10)", () => {
	it("starts on Later, keeps Tab inside, and is a labelled modal dialog", async () => {
		await mountDialog(eligible());
		await settle();
		expect(document.activeElement?.textContent?.trim()).toBe("Later");
		expect(dialog()?.getAttribute("role")).toBe("dialog");
		expect(dialog()?.getAttribute("aria-modal")).toBe("true");
		expect(dialog()?.getAttribute("aria-labelledby")).toBe("update-dialog-title");
		const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
		document.activeElement?.dispatchEvent(tab);
		expect(tab.defaultPrevented).toBe(true);
		expect(document.activeElement?.textContent?.trim()).toBe("Update now");
	});
});

describe("a required update (AC-11)", () => {
	it("says so, and can still be put off", async () => {
		await mountDialog(
			eligible({ offer: { key: KEY_25, occurrence: 1, mandatory: true, signal: "true" } }),
		);
		expect(dialog()?.textContent).toContain(
			"This update is marked as required. It may fix a security problem.",
		);
		expect(button("Later")).toBeDefined();
	});
});

describe("the auto fallback (AC-13)", () => {
	it("says why for a false signal and for an unreadable one", async () => {
		const store = await mountDialog(
			eligible({
				mode: "auto",
				offer: { key: KEY_25, occurrence: 1, mandatory: false, signal: "false" },
			}),
		);
		expect(dialog()?.querySelector(".update-fallback")?.textContent).toBe(
			"The Microsoft Store may not install this update by itself: its automatic app updates are off, or the network is metered.",
		);
		store.state = eligible({
			mode: "auto",
			offer: { key: KEY_25, occurrence: 1, mandatory: false, signal: "error" },
		});
		await settle();
		expect(dialog()?.querySelector(".update-fallback")?.textContent).toBe(
			"Lasterm could not tell whether the Microsoft Store will install this update by itself.",
		);
	});
});

describe("a Later that cannot be saved (AC-4)", () => {
	it("closes and says it holds until Lasterm restarts", async () => {
		mocks.invoke.mockImplementation(async (command: string) =>
			command === "snooze_update" ? false : undefined,
		);
		await mountDialog(eligible());
		button("Later")?.click();
		await settle();
		expect(useToastStore().messages.at(-1)?.text).toBe(
			"Lasterm could not save this choice; it holds until Lasterm restarts.",
		);
	});
});

describe("notices and the state's order (AC-15)", () => {
	it("translates an already shown offer and its actionable notice in place", async () => {
		const notice = { id: 21, kind: "updated" as const, text: "Lasterm was updated to 0.24.0." };
		await mountDialog(eligible({ notices: [notice] }));
		const toasts = useToastStore();
		const shown = toasts.messages[0];
		expect(shown?.text).toBe("Lasterm was updated to 0.24.0.");
		expect(shown?.action?.label).toBe("What's new");
		expect(button("Update now")).toBeTruthy();

		const language = useDisplayLanguageStore();
		try {
			await language.choose("de");
			await settle();
			expect(button("Jetzt aktualisieren")).toBeTruthy();
			expect(toasts.messages).toHaveLength(1);
			expect(toasts.messages[0]?.id).toBe(shown?.id);
			expect(toasts.messages[0]?.text).toBe("Lasterm wurde auf Version 0.24.0 aktualisiert.");
			expect(toasts.messages[0]?.action?.label).toBe("Neuigkeiten");
			expect(invoked("acknowledge_notice")).toEqual([]);

			// The same action keeps the notice ID that native code supplied.
			toasts.act(shown?.id ?? -1);
			await settle();
			expect(invoked("open_store_page")).toEqual([undefined]);
			expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 21 }]);
		} finally {
			await language.choose("system");
		}
	});

	it("subscribes before the snapshot, keeps a change in between, and ignores an older snapshot", async () => {
		let handler = null as ((event: { payload: UpdateState }) => void) | null;
		const order: string[] = [];
		mocks.listen.mockImplementation(async (_event: string, callback: typeof handler) => {
			order.push("listen");
			handler = callback;
			return () => undefined;
		});
		mocks.invoke.mockImplementation(async () => {
			order.push("snapshot");
			// A change lands between the subscription and the snapshot.
			handler?.({ payload: eligible({ seq: 5 }) });
			return eligible({ seq: 4, wantsDialog: false });
		});
		const applied: number[] = [];
		await connectUpdateState((state) => applied.push(state.seq));
		expect(order).toEqual(["listen", "snapshot"]);
		expect(applied).toEqual([5]);
		handler?.({ payload: eligible({ seq: 6 }) });
		expect(applied).toEqual([5, 6]);
	});

	it("shows each notice once, sticky, acknowledges on close, and drops a removed one unacknowledged", async () => {
		const updated = { id: 1, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
		const store = await mountDialog(eligible({ offer: null, notices: [updated] }));
		const toasts = useToastStore();
		expect(toasts.messages.map((message) => message.text)).toEqual([updated.text]);

		// A new state carrying the same notice: no second toast.
		store.state = eligible({ seq: 2, offer: null, notices: [updated] });
		await settle();
		expect(toasts.messages).toHaveLength(1);

		// The user closes it: acknowledged by id.
		toasts.close(toasts.messages[0]?.id ?? -1);
		await settle();
		expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 1 }]);

		// A notice the state drops goes, unacknowledged.
		const mandatory = {
			id: 2,
			kind: "mandatory" as const,
			text: "A required Lasterm update is available.",
		};
		store.state = eligible({ seq: 3, notices: [mandatory] });
		await settle();
		expect(toasts.messages.map((message) => message.text)).toEqual([mandatory.text]);
		store.state = eligible({ seq: 4, notices: [] });
		await settle();
		expect(toasts.messages).toEqual([]);
		expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 1 }]);
	});

	it("waits for the window to be shown before showing a notice", async () => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		const updated = { id: 7, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
		await mountDialog(eligible({ offer: null, notices: [updated] }));
		expect(useToastStore().messages).toEqual([]);
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		document.dispatchEvent(new Event("visibilitychange"));
		await settle();
		expect(useToastStore().messages.map((message) => message.text)).toEqual([updated.text]);
	});

	it("What's new opens the Store page and acknowledges; refused, it stays unacknowledged", async () => {
		const updated = { id: 3, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "open_store_page") throw "The Microsoft Store could not be opened.";
			return undefined;
		});
		await mountDialog(eligible({ offer: null, notices: [updated] }));
		const toasts = useToastStore();
		const notice = toasts.messages[0]?.id ?? -1;
		toasts.act(notice);
		await settle();
		expect(invoked("open_store_page")).toHaveLength(1);
		expect(invoked("acknowledge_notice")).toEqual([]);
		// On the same toast, still there to be tried again; no other toast.
		expect(toasts.messages.map((message) => [message.id, message.text])).toEqual([
			[notice, `${updated.text} The Microsoft Store could not be opened.`],
		]);

		mocks.invoke.mockResolvedValue(undefined);
		toasts.act(notice);
		await settle();
		expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 3 }]);
		expect(toasts.messages.map((message) => message.id)).not.toContain(notice);
	});

	it("Open Settings acknowledges and asks for Settings › Desktop", async () => {
		const waiting = {
			id: 4,
			kind: "waiting" as const,
			text: "A Lasterm update has been waiting 7 days.",
		};
		const store = await mountDialog(eligible({ notices: [waiting], wantsDialog: false }));
		const toasts = useToastStore();
		toasts.act(toasts.messages[0]?.id ?? -1);
		await settle();
		expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 4 }]);
		expect(store.state?.eligible).toBe(true);
		const settings = useSettingsStore();
		expect([settings.panelOpen, settings.activeScope, settings.activeCategory]).toEqual([
			true,
			"global",
			"desktop",
		]);
	});

	it("Open Settings opens the Global scope, whichever scope Settings last showed", async () => {
		const settings = useSettingsStore();
		settings.activeScope = "host";
		settings.activeCategory = "transfer";
		const waiting = {
			id: 6,
			kind: "waiting" as const,
			text: "A Lasterm update has been waiting 7 days.",
		};
		await mountDialog(eligible({ notices: [waiting], wantsDialog: false }));
		const toasts = useToastStore();
		toasts.act(toasts.messages[0]?.id ?? -1);
		await settle();
		expect([settings.activeScope, settings.activeCategory]).toEqual(["global", "desktop"]);
	});

	it("keeps a notice up until it is closed, however long that takes", async () => {
		vi.useFakeTimers();
		try {
			const updated = { id: 8, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
			useDesktopUpdatesStore().state = eligible({ offer: null, notices: [updated] });
			const root = document.createElement("div");
			document.body.appendChild(root);
			app = createApp({ render: () => h(UpdateDialog) });
			app.use(pinia);
			app.mount(root);
			await nextTick();
			vi.advanceTimersByTime(10 * 60 * 1000);
			await nextTick();
			expect(useToastStore().messages.map((message) => message.text)).toEqual([updated.text]);
			expect(invoked("acknowledge_notice")).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("opens the Store page once for a toast's action pressed twice", async () => {
		let answer: (() => void) | undefined;
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "open_store_page") {
				await new Promise<void>((resolve) => {
					answer = resolve;
				});
			}
			return undefined;
		});
		const updated = { id: 10, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
		await mountDialog(eligible({ offer: null, notices: [updated] }));
		const toasts = useToastStore();
		const notice = toasts.messages[0]?.id ?? -1;
		toasts.act(notice);
		toasts.act(notice);
		await settle();
		expect(invoked("open_store_page")).toHaveLength(1);
		answer?.();
		await settle();
		expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 10 }]);
	});
});

describe("the update dialog and the native window (AC-8)", () => {
	it("waits while the window is minimized or hidden, notices too, and shows when it is back", async () => {
		inDesktop();
		mocks.win.isMinimized.mockResolvedValue(true);
		const updated = { id: 9, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
		await mountDialog(eligible({ notices: [updated] }));
		expect(dialog()).toBeNull();
		expect(useToastStore().messages).toEqual([]);
		expect(mocks.hubFetch).not.toHaveBeenCalled();

		mocks.win.isMinimized.mockResolvedValue(false);
		windowEvent();
		await settle();
		expect(dialog()).not.toBeNull();
		expect(useToastStore().messages.map((message) => message.text)).toEqual([updated.text]);
		button("Update now")?.click();
		await settle();
		expect(confirmation()).not.toBeNull();

		mocks.win.isVisible.mockResolvedValue(false);
		windowEvent();
		await settle();
		expect(dialog()).toBeNull();
		expect(invoked("snooze_update")).toEqual([]);
		mocks.win.isVisible.mockResolvedValue(true);
		windowEvent();
		await settle();
		expect(dialog()).not.toBeNull();
		expect(confirmation()).toBeNull();
		expect(invoked("confirm_store_update")).toEqual([]);
	});
});

describe("an opening from Settings belongs to its offer (AC-8)", () => {
	it("does not come back for a later offer once its own has gone", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		settings.appendChild(opener);
		document.body.appendChild(settings);
		const store = await mountDialog(eligible({ mode: "off", wantsDialog: false }));
		store.openFromSettings();
		await settle();
		expect(dialog()).not.toBeNull();

		button("Update now")?.click();
		await settle();
		expect(confirmation()).not.toBeNull();
		store.state = eligible({ seq: 2, mode: "off", wantsDialog: false, offer: null });
		await settle();
		expect(dialog()).toBeNull();
		store.state = eligible({
			seq: 3,
			mode: "off",
			wantsDialog: false,
			offer: { key: KEY_26, occurrence: 2, mandatory: false, signal: "true" },
		});
		await settle();
		expect(dialog()).toBeNull();
		expect(store.openedFromSettings).toBe(false);
		expect(invoked("confirm_store_update")).toEqual([]);
	});
});

describe("Update now (AC-9)", () => {
	it("opened from Settings: opens the Store, snoozes the offer shown, and closes", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		settings.appendChild(opener);
		document.body.appendChild(settings);
		const store = await mountDialog(eligible({ mode: "off", wantsDialog: false }));
		store.openFromSettings();
		await settle();
		await submitUpdate();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }]);
		expect(dialog()).toBeNull();
		expect(store.openedFromSettings).toBe(false);
	});

	it.each([KEY_25, KEY_26])(
		"does not attach a late opener failure to the new offer %s",
		async (key) => {
			let refused: ((reason: string) => void) | undefined;
			mocks.invoke.mockImplementation(async (command: string) => {
				if (command === "confirm_store_update") {
					await new Promise<void>((_resolve, reject) => {
						refused = reject;
					});
				}
				return true;
			});
			const store = await mountDialog(eligible());
			await submitUpdate();
			if (key === KEY_25) store.state = eligible({ seq: 2, offer: null });
			store.state = eligible({
				seq: 3,
				offer: { key, occurrence: 3, mandatory: false, signal: "true" },
			});
			await settle();
			refused?.("The Microsoft Store could not be opened.");
			await settle();
			expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }]);
			expect(dialog()?.querySelector(".update-error")).toBeNull();
			expect(useToastStore().messages).toHaveLength(0);
		},
	);

	it("keeps the confirmation through a refresh of the same offer and discards it on replacement", async () => {
		const store = await mountDialog(eligible());
		button("Update now")?.click();
		await settle();
		store.state = eligible({
			seq: 2,
			offer: { key: KEY_25, occurrence: 1, mandatory: true, signal: "true" },
		});
		await settle();
		expect(confirmation()).not.toBeNull();

		store.state = eligible({
			seq: 3,
			offer: { key: KEY_26, occurrence: 3, mandatory: false, signal: "true" },
		});
		await settle();
		expect(confirmation()).toBeNull();
		expect(invoked("confirm_store_update")).toEqual([]);
		await submitUpdate();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 3 }]);
	});

	it("abandons an unsent confirmation when another modal takes priority", async () => {
		await mountDialog(eligible());
		button("Update now")?.click();
		await settle();
		expect(confirmation()).not.toBeNull();
		const prompt = document.createElement("div");
		prompt.setAttribute("aria-modal", "true");
		document.body.appendChild(prompt);
		await settle();
		expect(confirmation()).toBeNull();
		prompt.remove();
		await settle();
		expect(dialog()).not.toBeNull();
		expect(confirmation()).toBeNull();
		expect(invoked("confirm_store_update")).toHaveLength(0);
	});

	it("reports a refused launch after the automatic dialog has gone", async () => {
		let refused: ((reason: string) => void) | undefined;
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command !== "confirm_store_update") return undefined;
			await new Promise<void>((_resolve, reject) => {
				refused = reject;
			});
		});
		const store = await mountDialog(eligible({ mode: "auto" }));
		await submitUpdate();
		store.state = eligible({ seq: 2, mode: "auto", wantsDialog: false });
		await settle();
		refused?.("The Microsoft Store could not be opened.");
		await settle();
		expect(dialog()).toBeNull();
		expect(useToastStore().messages.at(-1)?.text).toBe("The Microsoft Store could not be opened.");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		document.body.appendChild(opener);
		mocks.invoke.mockResolvedValue(true);
		store.openFromSettings();
		await settle();
		expect(button("Update now")?.disabled).toBe(false);
		await submitUpdate();
		expect(invoked("confirm_store_update")).toEqual([{ occurrence: 1 }, { occurrence: 1 }]);
	});
});

describe("the keyboard when the dialog steps aside or closes (AC-10)", () => {
	it("leaves the keyboard to a dialog that comes after it", async () => {
		// The terminal had the keyboard before the dialog showed.
		const terminal = document.createElement("textarea");
		document.body.appendChild(terminal);
		terminal.focus();
		await mountDialog(eligible());
		expect(document.activeElement?.textContent?.trim()).toBe("Later");
		const prompt = document.createElement("div");
		prompt.setAttribute("aria-modal", "true");
		const password = document.createElement("input");
		prompt.appendChild(password);
		document.body.appendChild(prompt);
		password.focus();
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(password);
	});

	it("hands the keyboard to a dialog that came without taking it", async () => {
		await mountDialog(eligible());
		expect(document.activeElement?.textContent?.trim()).toBe("Later");
		// The close question, which takes no keyboard of its own.
		const question = document.createElement("div");
		question.setAttribute("aria-modal", "true");
		const keep = document.createElement("button");
		keep.textContent = "Keep running";
		question.appendChild(keep);
		document.body.appendChild(question);
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(keep);
	});

	it("closed from Settings with an offer still waiting, gives the keyboard back to its opener", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		const closeSettings = document.createElement("button");
		closeSettings.textContent = "✕";
		settings.append(closeSettings, opener);
		document.body.appendChild(settings);
		opener.focus();
		// Mode ask: the offer is wanted, and waits behind Settings.
		const store = await mountDialog(eligible({ mode: "ask", wantsDialog: true }));
		expect(dialog()).toBeNull();
		store.openFromSettings();
		await settle();
		expect(document.activeElement?.textContent?.trim()).toBe("Later");
		dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(opener);
	});

	it("gives the keyboard to Check for updates when its opener has gone", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		const check = document.createElement("button");
		check.setAttribute("data-update-check", "");
		settings.append(opener, check);
		document.body.appendChild(settings);
		opener.focus();
		const store = await mountDialog(eligible({ mode: "off", wantsDialog: false }));
		store.openFromSettings();
		await settle();
		expect(document.activeElement?.textContent?.trim()).toBe("Later");
		opener.remove();
		dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(dialog()).toBeNull();
		expect(document.activeElement).toBe(check);
	});
});

/** What a page reload leaves: a new page and new stores, mounted on the state read again. */
async function reload(state: UpdateState, page: () => void = () => undefined) {
	app?.unmount();
	app = null;
	document.body.innerHTML = "";
	page();
	pinia = createPinia();
	setActivePinia(pinia);
	return mountDialog(state);
}

describe("a page reload (AC-18)", () => {
	it("forgets a dialog opened from Settings and brings back a wanted one", async () => {
		const settings = document.createElement("div");
		settings.className = "settings-panel";
		settings.setAttribute("aria-modal", "true");
		const opener = document.createElement("button");
		opener.setAttribute("data-update-opener", "");
		settings.appendChild(opener);
		document.body.appendChild(settings);
		const store = await mountDialog(eligible({ mode: "off", wantsDialog: false }));
		store.openFromSettings();
		await settle();
		expect(dialog()).not.toBeNull();

		// The reload: a new page, Settings closed, its stores new, the desktop state read again.
		await reload(eligible({ mode: "off", wantsDialog: false }), () => {
			// The reloaded page shows Settings › Desktop again, its Update now… unpressed.
			const again = document.createElement("div");
			again.className = "settings-panel";
			again.setAttribute("aria-modal", "true");
			const againOpener = document.createElement("button");
			againOpener.setAttribute("data-update-opener", "");
			again.appendChild(againOpener);
			document.body.appendChild(again);
		});
		expect(dialog()).toBeNull();
		await reload(eligible({ wantsDialog: true }));
		expect(dialog()).not.toBeNull();
	});
});

describe("a notice whose acknowledgement is on its way (AC-15)", () => {
	it("is not shown again by a state sent before the desktop dropped it", async () => {
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "acknowledge_notice") await new Promise(() => undefined);
			return undefined;
		});
		const updated = { id: 5, kind: "updated" as const, text: "Lasterm was updated to 0.25.0." };
		const store = await mountDialog(eligible({ offer: null, notices: [updated] }));
		const toasts = useToastStore();
		toasts.close(toasts.messages[0]?.id ?? -1);
		store.state = eligible({ seq: 2, offer: null, notices: [updated] });
		await settle();
		expect(toasts.messages).toEqual([]);
		expect(invoked("acknowledge_notice")).toEqual([{ noticeId: 5 }]);
	});
});

describe("the page's other dialogs, watched only while the update dialog is wanted", () => {
	it("watches nothing without an offer, and starts with one", async () => {
		const Real = globalThis.MutationObserver;
		let made = 0;
		globalThis.MutationObserver = class extends Real {
			constructor(callback: MutationCallback) {
				super(callback);
				made += 1;
			}
		};
		try {
			const store = await mountDialog(eligible({ offer: null, wantsDialog: false }));
			expect(made).toBe(0);
			store.state = eligible({ seq: 2 });
			await settle();
			expect(made).toBe(1);
			expect(dialog()).not.toBeNull();
		} finally {
			globalThis.MutationObserver = Real;
		}
	});
});
