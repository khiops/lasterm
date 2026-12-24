/**
 * The settings' lists and tools in a real browser (#1378): Profiles, Agents, Desktop, Elevation,
 * Environment, Keybindings and Logs. In every theme the texts of the scenes below read, each look of
 * control at rest, hovered and pressed. Left out: an open list, which the browser draws with the
 * colours that base.css gives its options. The import's controls show the keyboard's ring. In a small window, in every language, the dialogs keep
 * their title and buttons in view.
 */
import { DEFAULT_PROFILE, DISPLAY_LANGUAGES, type LaunchProfile } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, type Component, createApp, h, nextTick, ref } from "vue";
import "../../styles/base.css";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => undefined }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));

import { useAgentManagerStore } from "../../stores/agent-manager.js";
import { useDesktopUpdatesStore } from "../../stores/desktopUpdates.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useKeybindingsStore } from "../../stores/keybindings.js";
import { useLoggingStore } from "../../stores/logging.js";
import { useProfilesStore } from "../../stores/profiles.js";
import { useSettingsStore } from "../../stores/settings.js";
import { contrastRatio, TEXT_CONTRAST_AA, useThemeStore } from "../../stores/theme.js";
import { recordShortcutKey } from "../../utils/shortcut-presses.js";
import {
	coloursIn,
	drawnGround,
	EVERY_THEME,
	inEachState,
	textContrast,
	textsIn,
	withoutTransitions,
} from "../calm-look.fixture.js";
import AgentImportModal from "./AgentImportModal.vue";
import AgentManagerCategory from "./categories/AgentManagerCategory.vue";
import DesktopCategory from "./categories/DesktopCategory.vue";
import ElevationCategory from "./categories/ElevationCategory.vue";
import EnvironmentCategory from "./categories/EnvironmentCategory.vue";
import KeybindingsCategory from "./categories/KeybindingsCategory.vue";
import LogsCategory from "./categories/LogsCategory.vue";
import ProfilesSettings from "./ProfilesSettings.vue";

/** A disabled text, and a mark such as an icon, a ring or the edge of a field. */
const FAINT = 3;
const STAMP = "2026-12-01T00:00:00.000Z";
const LONG_NAME = "a-rather-long-name.in-a-subdomain.of-some-company.example";
const LONG_TEXT = [
	"x".repeat(250),
	...Array.from({ length: 30 }, (_, i) => `${i} ${LONG_NAME}`),
].join(" ");

const profile = (id: string, name: string, more: Partial<LaunchProfile> = {}): LaunchProfile => ({
	id,
	name,
	shell: "/bin/bash",
	mode: "shell",
	elevated: false,
	supportedOs: "any",
	iconType: "auto",
	sortOrder: 0,
	createdAt: STAMP,
	updatedAt: STAMP,
	...more,
});
const PROFILES = [
	profile("p1", "Bash"),
	profile("p2", "Admin", {
		shell: "tool",
		elevated: true,
		color: "#123456",
		args: ["-l"],
		env: { API_TOKEN: "example" },
	}),
	profile("p3", "Pale", { shell: "tool", color: "#fefefe" }),
];

const target = (os: string, arch: string, status: string) => ({
	os,
	arch,
	triple: `${arch}-${os}`,
	status,
	version: "0.29.0",
	expected_version: "0.30.0",
});
const machine = (id: string, more: Record<string, unknown> = {}) => ({
	id,
	on: false,
	state: null,
	date: null,
	agent_connected: true,
	logs_dir: "/state/logs",
	...more,
});

/** The agents the hub answers with, when not one in each state. */
let targets: unknown[] | null = null;

/** The hub: what each page asks it. */
function answer(url: string, method: string): unknown {
	if (url.includes("/agent-environment"))
		return {
			mode: "inherit",
			os: "linux",
			env: { PATH: "/usr/bin", HOME: "/root", TERM: "xterm" },
		};
	if (url.endsWith("/api/logging"))
		return {
			by_hand: "debug",
			machines: [machine("local", { on: true, state: "no_end" }), machine("h1"), machine("h2")],
		};
	if (url.endsWith("/api/config/logging")) return { agentFilesKept: 7 };
	if (url.includes("/api/agents") && method === "GET")
		return {
			hub_version: "0.30.0",
			targets: targets ?? [
				target("linux", "x64", "bundled"),
				target("linux", "arm64", "cached"),
				target("darwin", "x64", "stale"),
				target("darwin", "arm64", "missing"),
				target("windows", "x64", "untrusted"),
				target("windows", "arm64", "unsupported"),
			],
		};
	if (url.endsWith("/h1/profiles")) return [{ id: "p2", override_type: "pin", set_by_user: false }];
	if (url.endsWith("/h2/profiles")) return [];
	if (url.endsWith("/api/launch-profiles")) return [];
	if (url.endsWith("/api/hosts"))
		return [
			{ id: "h1", type: "ssh", label: "web-server", ssh_host: "web.example" },
			{ id: "h2", type: "local", label: "This computer" },
		];
	return {};
}

let app: App | null = null;
let still: HTMLStyleElement;

/** The window hands its keys to the shortcut being recorded, as the app does. */
const toRecorder = (event: KeyboardEvent) => {
	if (recordShortcutKey(event)) event.preventDefault();
};

beforeEach(async () => {
	targets = null;
	window.addEventListener("keydown", toRecorder, true);
	localStorage.setItem("lasterm_token", "test-token");
	still = withoutTransitions();
	vi.spyOn(globalThis, "fetch").mockImplementation(
		async (input, init) =>
			new Response(JSON.stringify(answer(String(input), init?.method ?? "GET"))),
	);
	await page.viewport(1000, 800);
});

afterEach(async () => {
	window.removeEventListener("keydown", toRecorder, true);
	await userEvent.unhover(document.body);
	app?.unmount();
	app = null;
	still.remove();
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	localStorage.clear();
	vi.restoreAllMocks();
});

async function settle(): Promise<void> {
	await nextTick();
	await new Promise((done) => setTimeout(done, 30));
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

const one = <T extends HTMLElement = HTMLElement>(
	selector: string,
	within: ParentNode = document,
) => {
	const found = within.querySelector<T>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};
const labelled = (label: string) => one<HTMLButtonElement>(`button[aria-label="${label}"]`);

async function mount(component: Component, props: Record<string, unknown> = {}, locale = "en-US") {
	const pinia = createPinia();
	setActivePinia(pinia);
	const profiles = useProfilesStore();
	vi.spyOn(profiles, "fetchProfiles").mockResolvedValue();
	profiles.profiles = PROFILES;
	const settings = useSettingsStore();
	settings.currentHostId = "h1";
	settings.cascade = {
		terminal: {
			defaults: DEFAULT_PROFILE,
			global: { env: { PAGER: "less", LANG: null } },
			host: { env: { HOME: null, TERM: "dumb", EDITOR: "vi" } },
			resolved: DEFAULT_PROFILE,
		},
	} as unknown as NonNullable<typeof settings.cascade>;
	const root = document.createElement("div");
	// The settings panel, which paints the ground of its pages.
	root.className = "surface-card";
	root.style.cssText = "padding: 8px; background: var(--s-ground)";
	document.body.appendChild(root);
	app = createApp({ render: () => h(component, props) });
	app.use(pinia);
	await useDisplayLanguageStore().choose(locale);
	app.mount(root);
	await settle();
}

/** Each page, brought to where it shows the most: every kind of row, control and message. */
const PAGES: Record<string, () => Promise<void>> = {
	Profiles: () => mount(ProfilesSettings),
	"a profile's form": async () => {
		await mount(ProfilesSettings);
		await userEvent.click(document.querySelectorAll('button[aria-label="Edit profile"]')[1]!);
		await userEvent.click(one(".collapsible-header"));
		await userEvent.fill(one("#pf-name"), "");
		await userEvent.click(one(".app-button--main"));
		await settle();
		expect(one("#pf-name").getAttribute("aria-invalid")).toBe("true");
		one(".env-reveal");
		one(".override-automatic");
	},
	"a profile without its shell": async () => {
		await mount(ProfilesSettings);
		await userEvent.click(document.querySelectorAll('button[aria-label="Edit profile"]')[1]!);
		await userEvent.fill(one("#pf-shell"), " ");
		await userEvent.click(one(".app-button--main"));
		await settle();
		expect(one("#pf-shell").getAttribute("aria-invalid")).toBe("true");
	},
	Agents: async () => {
		await mount(AgentManagerCategory, { desktopVersion: "0.28.0" });
		const store = useAgentManagerStore();
		store.lastError = "Failed to load";
		store.jobsById = {
			job: {
				jobId: "job",
				os: "darwin",
				arch: "arm64",
				downloaded: 1536,
				total: 2048,
				phase: "download",
			},
		};
		store.targetJobIds = { "darwin:arm64": "job" };
		await settle();
		expect(document.querySelectorAll(".status-badge")).toHaveLength(6);
		one(".target-progress");
		one(".agent-warning");
	},
	Desktop: async () => {
		await mount(DesktopCategory);
		useDesktopUpdatesStore().state = {
			seq: 1,
			eligible: true,
			mode: "ask",
			runningVersion: "0.29.0.0",
			checking: "waiting",
			checkError: "The Store did not answer",
			loadError: "Not read",
			offer: { key: "k", version: "0.30.0.0" },
			wantsDialog: false,
			notices: [],
		} as unknown as NonNullable<ReturnType<typeof useDesktopUpdatesStore>["state"]>;
		await settle();
		one("[data-update-opener]");
		one(".update-error");
	},
	Elevation: () => mount(ElevationCategory, { scope: "global" }),
	"a command of one's own for elevation": async () => {
		await mount(ElevationCategory, { scope: "global" });
		const cascade = useSettingsStore().cascade as unknown as Record<string, unknown>;
		cascade.elevation = {
			methodLinux: "custom",
			customCommandLinux: "/usr/local/bin/my-elevate",
		};
		await settle();
		expect(one<HTMLInputElement>("input:enabled").value).toBe("/usr/local/bin/my-elevate");
	},
	"unused agents being removed": async () => {
		await mount(AgentManagerCategory);
		vi.spyOn(useAgentManagerStore(), "pruneStale").mockReturnValue(new Promise(() => {}));
		await userEvent.click(one(".agent-prune"));
		await settle();
		await userEvent.click(one(".app-button--danger"));
		await settle();
		one('.agent-prune[aria-disabled="true"]');
	},
	Environment: async () => {
		await mount(EnvironmentCategory, { scope: "host" });
		for (const state of ["inherited", "changed", "added", "removed", "removed-above"])
			one(`.env-row--${state}`);
	},
	Keybindings: async () => {
		await mount(KeybindingsCategory);
		const store = useKeybindingsStore();
		store.status = "ready";
		store.snapshot = { overrides: { "tab.new": "none" }, diagnostic: "One chord was ignored" };
		store.operations = {
			"palette.open": { kind: "confirmed" },
			"settings.open": { kind: "refused", detail: "Refused" },
			"help.shortcuts": { kind: "unknown" },
			"zone.next": { kind: "pending" },
		};
		await settle();
		expect(document.querySelectorAll(".keybinding-row-result")).toHaveLength(4);
	},
	Logs: async () => {
		await mount(LogsCategory);
		const store = useLoggingStore();
		store.switchErrors = { "": "Refused", h1: "Refused" };
		await userEvent.fill(one("#agent-log-files-kept"), "-3");
		await userEvent.tab();
		await settle();
		expect(document.querySelectorAll("[data-machine]").length).toBeGreaterThan(1);
	},
	"the agent import": async () => {
		await openImport();
		one(".import-result.text-error");
	},
	"an accepted import, a file held over it": async () => {
		await openImport("en-US", null);
		one(".import-result.text-success");
		for (const zone of document.querySelectorAll(".drop-zone")) {
			const dataTransfer = new DataTransfer();
			dataTransfer.items.add(new File(["content"], "SHA256SUMS.txt"));
			zone.dispatchEvent(
				new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer }),
			);
		}
		await settle();
		expect(document.querySelectorAll(".drop-zone--dragging")).toHaveLength(2);
	},
	"an import with no agent to replace": async () => {
		targets = [];
		const show = ref(false);
		await mount({ render: () => h(AgentImportModal, { show: show.value }) } as Component);
		show.value = true;
		await settle();
		one(".modal-empty");
		one(".agent-import-dialog select:disabled");
	},
	"the removal of unused agents": async () => {
		await mount(AgentManagerCategory);
		await userEvent.click(one(".agent-prune"));
		await settle();
		one('[role="alertdialog"], .confirm-dialog');
	},
	"a profile's deletion": async () => {
		await mount(ProfilesSettings);
		await userEvent.click(document.querySelectorAll('button[aria-label="Delete profile"]')[0]!);
		await settle();
		one('[role="alertdialog"]');
	},
	"a shortcut's capture": async () => {
		await PAGES.Keybindings?.();
		await userEvent.click(labelled("Change shortcut: Split Right"));
		await settle();
		await userEvent.keyboard("{Control>}{Shift>}p{/Shift}{/Control}");
		await settle();
		one(".keybinding-recorder .text-error");
		one(".keybinding-preview kbd");
		const said = one(".keybinding-recorder").getAttribute("aria-describedby");
		expect(one(`#${said}`).className, "what a screen reader says of it").toBe("keybinding-prompt");
	},
	"a shortcut ready to be saved": async () => {
		await PAGES.Keybindings?.();
		await userEvent.click(labelled("Change shortcut: Split Right"));
		await settle();
		await userEvent.keyboard("{Control>}{F9}{/Control}");
		await settle();
		one(".keybinding-recorder .app-button--main:enabled");
	},
};

/** The import dialog, its files chosen, then refused by the hub, or accepted with no refusal. */
async function openImport(
	locale = "en-US",
	refusal: string | null = "expected deadbeef",
): Promise<void> {
	const show = ref(false);
	await mount({ render: () => h(AgentImportModal, { show: show.value }) } as Component, {}, locale);
	const store = useAgentManagerStore();
	await store.loadTargets();
	vi.spyOn(store, "importAgent").mockResolvedValue(
		refusal === null
			? { verified: true, version: "0.30.0" }
			: { code: "CHECKSUM_MISMATCH", message: refusal, verified: false },
	);
	show.value = true;
	await settle();
	const [binary, manifest] = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
	for (const [input, name] of [
		[binary, `lasterm-agent-linux-arm64${"_rebuilt".repeat(12)}`],
		[manifest, "SHA256SUMS-0.30.0.txt"],
	] as const) {
		const files = new DataTransfer();
		files.items.add(new File(["content"], name));
		if (input === undefined) throw new Error("no file input");
		input.files = files.files;
		input.dispatchEvent(new Event("change"));
	}
	await userEvent.click(one(".attestation input"));
	await userEvent.click(one(".agent-import-dialog .app-button--main"));
	await settle();
}

const isOff = (el: Element) => el.closest(':disabled, [aria-disabled="true"]') !== null;
/** What `SettingRow` draws is its own part's to check, and it fades an inherited row. */
const isOurs = (el: Element) => el.closest(".setting-info, .setting-row.inherited") === null;

function expectTexts(within: Element, what: string): void {
	for (const el of textsIn(within)) {
		if (!isOurs(el) || el.matches("option, datalist *")) continue;
		const ratio = textContrast(el);
		expect(
			ratio,
			`${what}: "${el.textContent?.trim().slice(0, 40)}" ${el.className}, ${ratio.toFixed(2)}`,
		).toBeGreaterThanOrEqual(isOff(el) ? FAINT : TEXT_CONTRAST_AA);
	}
}

const CONTROLS = "button, a[href], .app-field, .app-check, .drop-zone";

/** One control of each look: the same classes on the same ground draw the same. */
function eachLook(within: ParentNode): Element[] {
	const seen = new Set<string>();
	return [...within.querySelectorAll(CONTROLS)].filter((el) => {
		if (!isOurs(el) || el.getClientRects().length === 0) return false;
		const look = [el.tagName, el.className, isOff(el), drawnGround(el), getComputedStyle(el).color];
		const key = look.join();
		return seen.has(key) ? false : seen.add(key);
	});
}

describe.each(Object.entries(EVERY_THEME))("in %s", (_, theme) => {
	it.each(Object.keys(PAGES))("reads %s, at rest, under the pointer and pressed", async (name) => {
		await PAGES[name]?.();
		useThemeStore().applyTheme(theme);
		await settle();
		expectTexts(document.body, name);
		const front = document.querySelector('[aria-modal="true"]') ?? document.body;
		const looks = eachLook(front);
		for (const el of looks) {
			await inEachState(el, (state) => {
				const what = `${name}, ${el.className} ${state}`;
				expectTexts(el, what);
				const ratio = textContrast(el);
				expect(ratio, `${what}, its value or icon: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
					isOff(el) || el.matches(".app-button--icon") ? FAINT : TEXT_CONTRAST_AA,
				);
				if (el.matches("input[placeholder]"))
					expect(textContrast(el, "::placeholder"), `${what}, placeholder`).toBeGreaterThanOrEqual(
						isOff(el) ? FAINT : TEXT_CONTRAST_AA,
					);
			});
		}
		if (name !== "Elevation") expect(looks.length, "controls read").toBeGreaterThan(0);
	});

	it("gives a drop zone pressed, or in two states, the strongest ground alone", async () => {
		await PAGES["an accepted import, a file held over it"]?.();
		useThemeStore().applyTheme(theme);
		await settle();
		const [zone, other] = document.querySelectorAll(".drop-zone--dragging");
		if (zone === undefined || other === undefined) throw new Error("no two drop zones");
		const plain = document.createElement("i");
		plain.style.background = "var(--s-pressed)";
		zone.parentElement?.append(plain);
		const strongest = drawnGround(plain);
		plain.remove();
		await inEachState(zone, (state) => {
			if (state !== "at rest") expect(drawnGround(zone), state).toEqual(strongest);
		});
		other.classList.remove("drop-zone--dragging");
		await inEachState(other, (state) => {
			if (state === "pressed") expect(drawnGround(other), "pressed alone").toEqual(strongest);
		});
	});

	it("rings each control of the agent import that has the keyboard", async () => {
		await PAGES["the agent import"]?.();
		useThemeStore().applyTheme(theme);
		await settle();
		const card = one(".agent-import-dialog");
		const controls = [
			...card.querySelectorAll<HTMLElement>(
				'button:enabled, select:enabled, input[type="checkbox"], .drop-zone',
			),
		];
		expect(controls.filter((el) => el.matches(".drop-zone"))).toHaveLength(2);
		controls.at(-1)?.focus();
		for (const el of controls) {
			await userEvent.tab();
			expect(document.activeElement, "the control with the keyboard").toBe(el);
			const ring = getComputedStyle(el);
			expect([ring.outlineStyle, ring.outlineWidth], el.className).toEqual(["solid", "2px"]);
			const [r, g, b] = coloursIn(ring.outlineColor)[0]!;
			expect(contrastRatio([r, g, b], drawnGround(card)), el.className).toBeGreaterThanOrEqual(
				FAINT,
			);
		}
	});
});

/** All of `el` is inside the window, nothing covers its middle, and its text is not cut. */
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
	expect(el.scrollHeight, `${what} is not cut below`).toBeLessThanOrEqual(el.clientHeight + 1);
}

/** Each dialog with more than fits, and what ends its content. */
const DIALOGS: Record<string, [(locale: string) => Promise<void>, string]> = {
	"the agent import": [(locale) => openImport(locale, LONG_TEXT), ".import-result"],
	"a profile's deletion": [
		async (locale) => {
			await mount(ProfilesSettings, {}, locale);
			useProfilesStore().profiles = [profile("p1", LONG_TEXT)];
			await settle();
			await userEvent.click(one(".profile-actions button:last-child"));
			await settle();
		},
		".delete-confirm-msg",
	],
	"a shortcut's capture": [
		async (locale) => {
			await mount(KeybindingsCategory, {}, locale);
			const store = useKeybindingsStore();
			store.status = "ready";
			store.snapshot = { overrides: {}, diagnostic: null };
			await settle();
			await userEvent.click(one(".keybinding-action"));
			store.operations = { "palette.open": { kind: "refused", detail: LONG_TEXT } };
			await settle();
		},
		".keybinding-recorder .keybinding-status",
	],
	"the removal of unused agents": [
		async (locale) => {
			await mount(AgentManagerCategory, {}, locale);
			await userEvent.click(one(".agent-prune"));
			await settle();
		},
		".confirm-dialog p",
	],
};

describe.each([
	[800, 600],
	[360, 640],
])("in a window of %i by %i", (width, height) => {
	describe.each(Object.keys(DIALOGS))("%s", (name) => {
		it.each(DISPLAY_LANGUAGES.map(({ locale }) => locale))(
			"keeps its title and buttons in view, and its content is reached, in %s",
			async (locale) => {
				await page.viewport(width, height);
				const [open, end] = DIALOGS[name]!;
				await open(locale);
				const card = one('[aria-modal="true"]');
				expect(card.getAttribute("role")).toMatch(/^(alert)?dialog$/);
				expect(card.getAttribute("aria-labelledby")).toBe(one("h2", card).id);
				const whole = (when: string) => {
					inView(card, `the dialog, ${when}`);
					inView(one("h2", card), `the title, ${when}`);
					const buttons = [...card.querySelectorAll(".dialog-frame__buttons button")];
					expect(buttons).toHaveLength(2);
					for (const button of buttons) inView(button, `${button.textContent}, ${when}`);
					expect(
						buttons.map((button) => /app-button--(\w+)/.exec(button.className)?.[1]),
						"the harmless one, then the action",
					).toEqual(["ordinary", expect.stringMatching(/^(main|danger)$/)]);
					const [refuse, act] = buttons.map((button) => button.getBoundingClientRect());
					expect(Math.min(refuse!.height, act!.height), "36 px or more").toBeGreaterThanOrEqual(36);
					expect(card.getBoundingClientRect().right - act!.right, "at the right").toBeLessThan(24);
					expect(
						refuse!.right <= act!.left || refuse!.bottom <= act!.top,
						`the action comes last, ${when}`,
					).toBe(true);
					const cross = card.querySelector(".dialog-frame__close");
					if (cross !== null) inView(cross, `the cross, ${when}`);
				};
				whole("as it opens");
				const wide = [...card.querySelectorAll("*")].filter(
					(el) =>
						!el.matches("input, select, option") &&
						getComputedStyle(el).overflowX !== "visible" &&
						el.scrollWidth > el.clientWidth + 1,
				);
				expect(wide, "nothing scrolls sideways or is cut").toEqual([]);
				const last = one(end);
				last.scrollIntoView({ block: "end" });
				for (let at = last.parentElement; at !== null && card.contains(at); at = at.parentElement)
					if (at.scrollTop > 0)
						expect(getComputedStyle(at).overflowY, "scrolled by the wheel too").toBe("auto");
				whole("scrolled to its end");
				const box = last.getBoundingClientRect();
				const row = one(".app-button--large", card).getBoundingClientRect();
				expect(box.bottom, "the end is above the buttons").toBeLessThanOrEqual(row.top + 1);
				const shown = document.elementFromPoint(box.x + box.width / 2, box.bottom - 3);
				expect(last.contains(shown), "the end is seen").toBe(true);
				expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
			},
		);
	});
});
