/**
 * The dialogs and the notices in a real browser (#1378): their buttons and what the keyboard finds
 * first, their place in a small window with long content in every language, and their colours in
 * every theme, a user's own included. The frame they share has DialogFrame.browser.spec.ts.
 */
import { DISPLAY_LANGUAGES, type Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, type Component, createApp, h, nextTick, ref, type VNode } from "vue";
import "../styles/base.css";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../services/ws-client.js", () =>
	import("../App.doubles.fixture.js").then((m) => m.wsClientModule),
);
vi.mock("../composables/useHubUpdate.js", () => ({
	useHubUpdate: () => ({ bannerVisible: { value: true }, applyUpdate() {} }),
}));

import { json, startHub } from "../App.doubles.fixture.js";
import { useShortcutsOverlay } from "../composables/useShortcutsOverlay.js";
import { appMessages } from "../i18n/app-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useAgentVerifyStore } from "../stores/agent-verify.js";
import { useAuthPromptStore } from "../stores/auth-prompt.js";
import { useDesktopUpdatesStore } from "../stores/desktopUpdates.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostVerifyStore } from "../stores/host-verify.js";
import { useHostsStore } from "../stores/hosts.js";
import { type RecordingRow, useRecordingsStore } from "../stores/recordings.js";
import { contrastRatio, useThemeStore } from "../stores/theme.js";
import { useToastStore } from "../stores/toast.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { settingsKeyHints } from "../utils/key-hints.js";
import AboutModal from "./AboutModal.vue";
import AgentBinaryVerify from "./AgentBinaryVerify.vue";
import AgentDeployFailed from "./AgentDeployFailed.vue";
import AuthPromptDialog from "./AuthPromptDialog.vue";
import CastPlayer from "./CastPlayer.vue";
import CloseModal from "./CloseModal.vue";
import {
	coloursIn,
	drawnGround,
	EVERY_THEME,
	inEachState,
	over,
	textContrast,
	textsIn,
	withoutTransitions,
} from "./calm-look.fixture.js";
import DeleteHostModal from "./DeleteHostModal.vue";
import GroupActionDialog from "./GroupActionDialog.vue";
import HostKeyWarning from "./HostKeyWarning.vue";
import HubExitedModal from "./HubExitedModal.vue";
import HubUpdateBanner from "./HubUpdateBanner.vue";
import KeyHintStrip from "./KeyHintStrip.vue";
import PasteConfirm from "./PasteConfirm.vue";
import RecordingsModal from "./RecordingsModal.vue";
import ShortcutsOverlay from "./ShortcutsOverlay.vue";
import ToastContainer from "./ToastContainer.vue";
import UpdateDialog from "./UpdateDialog.vue";
import WriteRequestDialog from "./WriteRequestDialog.vue";

let app: App | null = null;
const LANGUAGE_KEY = "lasterm:display-language";
const languageBefore = localStorage.getItem(LANGUAGE_KEY);
let still: HTMLStyleElement;

beforeEach(() => {
	still = withoutTransitions();
	invoke.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	still.remove();
	useShortcutsOverlay().close();
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	vi.restoreAllMocks();
	if (languageBefore === null) localStorage.removeItem(LANGUAGE_KEY);
	else localStorage.setItem(LANGUAGE_KEY, languageBefore);
});

async function settle(): Promise<void> {
	await nextTick();
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

/** Mount anew, `setup` run on its stores first. */
async function mount(render: () => VNode, setup = () => {}, locale = "en-US"): Promise<void> {
	app?.unmount();
	document.body.replaceChildren();
	const pinia = createPinia();
	setActivePinia(pinia);
	startHub();
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render });
	app.use(pinia);
	await useDisplayLanguageStore().choose(locale);
	setup();
	app.mount(root);
	await settle();
}

const one = (selector: string, within: ParentNode = document): HTMLElement => {
	const found = within.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};

const LONG_NAME = "a-server-with-a-rather-long-name.in-a-subdomain.of-some-company.example";
const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `${i} ${LONG_NAME}`).join(" ");
const SHA = "0123456789abcdef".repeat(4);

const HOST: Host = {
	id: "h1",
	type: "ssh",
	label: LONG_NAME,
	iconType: "auto",
	trustRemoteHints: "ask",
	sortOrder: 0,
	os: null,
	arch: null,
	createdAt: "2026-11-23T00:00:00.000Z",
	updatedAt: "2026-11-23T00:00:00.000Z",
};

const recording = (n: number, ended = true): RecordingRow => ({
	id: `01K80REC00000000000000000${n}`,
	channel_id: `ch-${n}`,
	host_label: LONG_NAME,
	title: `build ${n} on ${LONG_NAME}`,
	started_at: "2026-11-22T10:00:00.000Z",
	ended_at: ended ? "2026-11-22T10:05:00.000Z" : null,
	end_reason: ended ? "exited" : null,
	cols: 80,
	rows: 24,
	duration_ms: 300_000,
	bytes: 2048,
});

const agentPrompt = (changed: "approval" | "pin" | false) => () =>
	useAgentVerifyStore().handleAgentVerify({
		type: "AGENT_BINARY_VERIFY",
		promptId: "p1",
		hostId: "h1",
		hostname: LONG_NAME,
		remotePath: `/home/someone/${LONG_NAME}/lasterm-agent`,
		remoteSha256: SHA,
		os: "linux",
		arch: "x64",
		mismatch: changed === "pin",
		...(changed === "approval" && { previousSha256: SHA }),
		...(changed === "pin" && { pinnedSha256: SHA }),
	});

const hostKey = (first: boolean) => () =>
	useHostVerifyStore().handleHostVerify(
		"h1",
		LONG_NAME,
		`SHA256:${SHA}`,
		"ssh-ed25519",
		first ? "" : `SHA256:${SHA}`,
		"p1",
		first,
		{ verdict: first ? "trusted" : "other-key", file: `/home/x/${LONG_NAME}`, line: 3 },
	);

const recordings = () => {
	const store = useRecordingsStore();
	vi.spyOn(store, "refresh").mockResolvedValue();
	store.rows = Array.from({ length: 9 }, (_, i) => recording(i + 1, i > 0));
	store.usedBytes = 2048;
	store.capBytes = 1024;
};

const update = () => {
	useDesktopUpdatesStore().state = {
		seq: 1,
		eligible: true,
		mode: "ask",
		runningVersion: "0.24.0.0",
		checking: "idle",
		offer: { key: "k", occurrence: 1, mandatory: true, signal: "true" },
		wantsDialog: true,
		notices: [],
	};
};

async function* cast(): AsyncGenerator<string> {
	yield '{"version":3,"term":{"cols":80,"rows":24}}\n[0, "o", "hello "]\n[100, "o", "end"]\n';
}

/** What each button is, by the class its look comes from. */
const kindOf = (button: Element): string =>
	["main", "ordinary", "quiet", "danger"].find((kind) =>
		button.classList.contains(`app-button--${kind}`),
	) ?? "unknown";

interface Case {
	card: string;
	render: () => VNode;
	setup?: () => void;
	/** What brings it to its fullest: a refusal, a question in it. */
	fullest?: () => Promise<void>;
	/** Its row of buttons, in order. */
	buttons: Array<[text: string, kind: string]>;
	/** The control that has the keyboard when it opens, when it is not a field. */
	first?: string;
	cross?: true;
}

const press = async (selector: string) => {
	one(selector).click();
	await settle();
};

const refusals = () =>
	vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(json({ error: { code: "X", message: LONG_TEXT } }, 500));

const said = (key: LocalizedMessage, params?: Record<string, string>) =>
	message(useDisplayLanguageStore().locale, key, params);

const group = (more: Record<string, unknown>) => () =>
	h(GroupActionDialog as Component, {
		visible: true,
		title: said(appMessages.renameGroup),
		message: said(appMessages.renameGroupPrompt, { name: LONG_NAME }),
		confirmLabel: "Do it",
		error: LONG_NAME,
		...more,
	});

const CASES: Record<string, Case> = {
	"a changed host key": {
		card: ".hkw-card",
		render: () => h(HostKeyWarning),
		setup: hostKey(false),
		buttons: [
			["Reject", "ordinary"],
			["Trust Once", "ordinary"],
			["Accept New Key", "danger"],
		],
		first: "Reject",
	},
	"a first host key": {
		card: ".hkw-card",
		render: () => h(HostKeyWarning),
		setup: hostKey(true),
		fullest: async () => {
			refusals();
			await press(".hkw-known-choice input");
			await vi.waitFor(() => one(".hkw-known-error"));
		},
		buttons: [
			["Reject", "ordinary"],
			["Trust Once", "ordinary"],
			["Trust Permanently", "main"],
		],
		first: "Reject",
	},
	"a changed agent": {
		card: ".abv-card",
		render: () => h(AgentBinaryVerify),
		setup: agentPrompt("approval"),
		buttons: [
			["Reject", "ordinary"],
			["Trust Once", "ordinary"],
			["Trust Permanently", "danger"],
		],
		first: "Reject",
	},
	"an agent unlike the one pinned": {
		card: ".abv-card",
		render: () => h(AgentBinaryVerify),
		setup: agentPrompt("pin"),
		buttons: [
			["Reject", "ordinary"],
			["Trust Once", "ordinary"],
			["Trust Permanently", "danger"],
		],
		first: "Reject",
	},
	"an unknown agent": {
		card: ".abv-card",
		render: () => h(AgentBinaryVerify),
		setup: agentPrompt(false),
		buttons: [
			["Reject", "ordinary"],
			["Trust Once", "ordinary"],
			["Trust Permanently", "main"],
		],
		first: "Reject",
	},
	"an agent not deployed": {
		card: ".adf-card",
		render: () => h(AgentDeployFailed),
		setup: () =>
			useAgentVerifyStore().handleDeployError(
				`Agent binary not found in cache: /home/${LONG_NAME}/${LONG_NAME}/lasterm-agent-linux-x64. Download it.`,
				"h1",
			),
		buttons: [
			["Close", "ordinary"],
			["Try Again", "main"],
		],
		first: "Close",
	},
	"a passphrase asked": {
		card: ".apd-card",
		render: () => h(AuthPromptDialog),
		setup: () => useAuthPromptStore().handleAuthPrompt("h1", "passphrase", LONG_TEXT, "p1", 0),
		fullest: () => userEvent.fill(one(".apd-input"), "a secret"),
		buttons: [
			["Cancel", "ordinary"],
			["Submit", "main"],
		],
	},
	"the window closed": {
		card: ".close-dialog",
		render: () => h(CloseModal, { visible: true }),
		buttons: [
			["Cancel", "ordinary"],
			["Minimize to tray", "ordinary"],
			["Quit completely", "danger"],
		],
		first: "Cancel",
	},
	"the window closed for the Store": {
		card: ".close-dialog",
		render: () => h(CloseModal, { visible: true, storeUpdate: true }),
		buttons: [
			["Cancel", "ordinary"],
			["Open Store and quit", "danger"],
		],
		first: "Cancel",
	},
	"a host deleted": {
		card: ".delete-host-modal",
		render: () => h(DeleteHostModal, { visible: true, hostId: HOST.id }),
		setup: () => {
			useHostsStore().hosts = [HOST];
		},
		fullest: async () => {
			const answers = [
				json({ error: { code: "TERMINALS_WOULD_END", message: "m", terminals: 2 } }, 409),
				json({ error: { code: "X", message: LONG_TEXT } }, 500),
			];
			vi.spyOn(globalThis, "fetch").mockImplementation(async () => answers.shift() as Response);
			await press(".btn-danger");
			await vi.waitFor(() => one(".field-input"));
			await userEvent.fill(one(".field-input"), LONG_NAME);
			await press(".btn-danger");
			await vi.waitFor(() => one('[role="alert"]'));
			await settle();
		},
		buttons: [
			["Cancel", "ordinary"],
			["Delete", "danger"],
		],
		first: "Cancel",
	},
	"a group named": {
		card: ".group-action-dialog",
		render: () => group({ inputLabel: said(appMessages.newName), inputValue: "ops" })(),
		buttons: [
			["Cancel", "ordinary"],
			["Do it", "main"],
		],
	},
	"a group deleted": {
		card: ".group-action-dialog",
		render: group({ confirmDanger: true }),
		buttons: [
			["Cancel", "ordinary"],
			["Do it", "danger"],
		],
		first: "Cancel",
	},
	"the hub stopped": {
		card: ".hub-exit-dialog",
		render: () => h(HubExitedModal, { code: 1 }),
		fullest: async () => {
			invoke.mockRejectedValue(new Error(LONG_TEXT));
			await press(".btn-primary");
			await vi.waitFor(() => one(".hub-exit-error"));
			await settle();
		},
		buttons: [
			["Quit Lasterm", "ordinary"],
			["Restart the hub", "main"],
		],
		first: "Restart the hub",
	},
	"the recordings": {
		card: ".rec-dialog",
		render: () => h(RecordingsModal),
		setup: recordings,
		fullest: async () => {
			await press(".rec-discard");
			const input = one(".rec-file") as HTMLInputElement;
			const file = new File([""], `${LONG_NAME}.cast`);
			Object.defineProperty(file, "size", { value: Number.MAX_SAFE_INTEGER });
			Object.defineProperty(input, "files", { value: [file], configurable: true });
			input.dispatchEvent(new Event("change"));
			await vi.waitFor(() => one(".rec-file-error"));
		},
		buttons: [
			["Close", "ordinary"],
			["Open a .cast file…", "ordinary"],
		],
	},
	"a recording replayed": {
		card: ".player",
		render: () => h(CastPlayer, { chunks: cast, title: `build on ${LONG_NAME}` }),
		fullest: async () => {
			await vi.waitFor(() => one(".player__screen .xterm-rows"), 10_000);
		},
		buttons: [],
		cross: true,
	},
	"the shortcuts": {
		card: ".shortcuts-dialog",
		render: () => h(ShortcutsOverlay),
		setup: () => useShortcutsOverlay().open(),
		buttons: [],
		cross: true,
	},
	"an update": {
		card: ".update-dialog",
		render: () => h(UpdateDialog),
		setup: update,
		fullest: async () => {
			invoke.mockRejectedValue({ code: "STORE_FAILED", detail: LONG_TEXT });
			await userEvent.click(document.querySelectorAll(".update-dialog .app-button")[1] as Element);
			await vi.waitFor(() => one(".update-error"));
			await settle();
		},
		buttons: [
			["Later", "ordinary"],
			["See what's new", "ordinary"],
			["Always update", "ordinary"],
			["Update now", "main"],
		],
		first: "Later",
	},
	about: {
		card: ".about-modal",
		render: () => h(AboutModal, { show: true }),
		buttons: [["Close", "ordinary"]],
		cross: true,
	},
};

const names = Object.entries(CASES);
const open = ({ render, setup }: Case, locale?: string) => mount(render, setup, locale);

describe("the row of buttons", () => {
	it.each(names)(
		"%s: its order, its one main action, and what the keyboard finds first",
		async (_, it) => {
			await page.viewport(1000, 800);
			await open(it);
			const card = one(it.card);
			const row = [...card.querySelectorAll(".dialog-frame__buttons button")];
			expect(row.map((el) => [el.textContent?.trim(), kindOf(el)])).toEqual(it.buttons);
			for (const el of row) expect(el.getBoundingClientRect().height, "as high as F's").toBe(36);
			expect(card.querySelectorAll(".dialog-frame__head button"), "a cross").toHaveLength(
				it.cross ? 1 : 0,
			);
			if (it.first !== undefined)
				expect(document.activeElement?.textContent?.trim()).toBe(it.first);
			expect(kindOf(document.activeElement as Element), "never on what destroys").not.toBe(
				"danger",
			);
		},
	);
});

it("gives the questions outside a dialog's row the same order and kinds", async () => {
	await page.viewport(1000, 800);
	const rowOf = (selector: string) =>
		[...document.querySelectorAll(`${selector} button`)].map((el) => {
			expect(el.getBoundingClientRect().height, selector).toBe(36);
			return [el.textContent?.trim(), kindOf(el)];
		});
	await mount(() => h("div", { style: "position: relative; height: 500px" }, [paste("cd")]));
	expect(rowOf(".paste-confirm")).toEqual([
		["Cancel", "ordinary"],
		["Paste", "main"],
	]);
	// From the card, which has the keyboard, the answers come before what to remember.
	await userEvent.tab();
	expect(document.activeElement?.textContent?.trim()).toBe("Cancel");
	await userEvent.tab();
	expect(document.activeElement?.textContent?.trim()).toBe("Paste");

	await mount(
		() => h(WriteRequestDialog),
		() => useWriteLockStore().handleWriteRequest("01ARZ3NDEKTSV4RRFFQ69G5FAV", "someone"),
	);
	expect(rowOf(".wrd-card")).toEqual([
		["Deny", "ordinary"],
		["Allow", "main"],
	]);
	expect(document.elementFromPoint(5, 5)?.closest(".dialog-frame"), "nothing over").toBeNull();
	const backdrop = one(".wrd-card").parentElement as Element;
	expect(getComputedStyle(backdrop).backgroundColor, "dims nothing").toBe("rgba(0, 0, 0, 0)");

	await open(CASES["the recordings"]!);
	const own = [...document.querySelectorAll('[data-recording$="2"] button')];
	expect(own.map((el) => [el.textContent?.trim(), kindOf(el)])).toEqual([
		["Replay", "ordinary"],
		["Save…", "ordinary"],
		["Discard", "ordinary"],
	]);
	await press(".rec-discard");
	expect(rowOf(".rec-row__confirm")).toEqual([
		["Keep", "ordinary"],
		["Discard", "danger"],
	]);
});

it("starts on opening a file when there is no recording", async () => {
	await mount(
		() => h(RecordingsModal),
		() => vi.spyOn(useRecordingsStore(), "refresh").mockResolvedValue(),
	);
	expect(document.activeElement?.textContent?.trim()).toBe("Open a .cast file…");
});

describe("leaving a dialog that has no cross", () => {
	const leave = {
		Escape: () => userEvent.keyboard("{Escape}"),
		"a press beside it": (card: string) =>
			userEvent.click(one(card).parentElement as Element, { position: { x: 5, y: 5 } }),
		Enter: () => userEvent.keyboard("{Enter}"),
	};
	const left = vi.fn();
	const chosen = vi.fn();
	const LEFT: Record<string, [card: string, component: Component, props: Record<string, unknown>]> =
		{
			"the window closed": [".close-dialog", CloseModal, { onCancel: left, onSelect: chosen }],
			"the window closed for the Store": [
				".close-dialog",
				CloseModal,
				{ storeUpdate: true, onCancel: left, onSelect: chosen },
			],
			"a host deleted": [".delete-host-modal", DeleteHostModal, { hostId: "h1", onClose: left }],
			"a group named": [
				".group-action-dialog",
				GroupActionDialog,
				{ title: "t", message: "m", confirmLabel: "Rename", inputLabel: "Name", onClose: left },
			],
			"a group deleted": [
				".group-action-dialog",
				GroupActionDialog,
				{
					title: "t",
					message: "m",
					confirmLabel: "Delete",
					confirmDanger: true,
					onClose: left,
					onConfirm: chosen,
				},
			],
		};
	beforeEach(() => {
		left.mockReset();
		chosen.mockReset();
	});

	// In a name, Enter answers instead.
	const ways = Object.keys(LEFT).flatMap((name) => Object.keys(leave).map((by) => [name, by]));
	it.each(ways.filter(([name, by]) => !(name === "a group named" && by === "Enter")))(
		"%s: by %s",
		async (name, by) => {
			await page.viewport(1000, 800);
			const [card, component, props] = LEFT[name as string]!;
			const fetched = vi.spyOn(globalThis, "fetch");
			await mount(
				() => h(component, { visible: true, ...props }),
				() => {
					useHostsStore().hosts = [HOST];
				},
			);
			fetched.mockClear();
			await leave[by as keyof typeof leave](card);
			expect(left).toHaveBeenCalledTimes(1);
			expect(chosen).not.toHaveBeenCalled();
			expect(fetched).not.toHaveBeenCalled();
		},
	);

	it("keeps a recording by Enter, once asked whether to discard it", async () => {
		await page.viewport(1000, 800);
		await open(CASES["the recordings"]!);
		const discard = vi.spyOn(useRecordingsStore(), "discard").mockResolvedValue(true);
		const asked = one('[data-recording$="1"] .rec-discard');
		asked.focus();
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(document.activeElement).toBe(one(".rec-keep"));
		await userEvent.keyboard("{Enter}");
		await settle();
		expect(document.querySelector(".rec-keep")).toBeNull();
		expect(document.activeElement).toBe(one('[data-recording$="1"] .rec-discard'));
		expect(discard).not.toHaveBeenCalled();
	});

	it("stays while the Store opens, whatever is pressed", async () => {
		await page.viewport(1000, 800);
		const busy = ref(false);
		await mount(() =>
			h(CloseModal, {
				visible: true,
				storeUpdate: true,
				busy: busy.value,
				onCancel: left,
				onSelect: () => {
					busy.value = true;
				},
			}),
		);
		await userEvent.click(one(".close-dialog .btn-danger"));
		await settle();
		await leave.Escape();
		await leave["a press beside it"](".close-dialog");
		expect(left).not.toHaveBeenCalled();
		expect(one(".close-dialog").isConnected).toBe(true);
	});
});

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

it("shows why the choice about known hosts was not saved, in a window too low for all of it", async () => {
	await page.viewport(360, 480);
	await open(CASES["a first host key"]!);
	await CASES["a first host key"]!.fullest?.();
	await settle();
	inView(one(".hkw-known-error"), "the refusal");
});

/** Read as they are written, line after line, once the row has wrapped. */
function inOrder(buttons: Iterable<Element>, what: string): void {
	const boxes = [...buttons].map((el) => el.getBoundingClientRect());
	for (const [i, box] of boxes.entries()) {
		const before = boxes[i - 1];
		if (before !== undefined)
			expect(box.top > before.top || box.left >= before.right, `in order, ${what}`).toBe(true);
	}
}

const SIZES = [
	[800, 600],
	[360, 640],
] as const;

describe.each(DISPLAY_LANGUAGES.map(({ locale }) => locale))(
	"in a small window, in %s",
	(locale) => {
		it.each(names)("%s keeps its title and buttons in view", async (_, it) => {
			await page.viewport(800, 600);
			await open(it, locale);
			await it.fullest?.();
			const card = one(it.card);
			const parts = (size: string) => {
				inView(card, `the dialog, ${size}`);
				inOrder(card.querySelectorAll(".dialog-frame__buttons button"), size);
				for (const part of card.querySelectorAll(
					"h2, .dialog-frame__buttons .app-button, .dialog-frame__close, .player__controls button, .player__controls select",
				))
					inView(part, `${part.textContent?.trim() || "the cross"}, ${size}`);
			};
			for (const [width, height] of SIZES) {
				await page.viewport(width, height);
				await settle();
				const size = `${width} by ${height}`;
				parts(size);
				const content =
					card.querySelector(".shortcuts-list") ?? one(".dialog-frame__content", card);
				expect(content.scrollWidth, `cut on the side, ${size}`).toBeLessThanOrEqual(
					content.clientWidth,
				);
				if (content.scrollHeight > content.clientHeight)
					expect(getComputedStyle(content).overflowY, `scrolls, ${size}`).toBe("auto");
				content.scrollTop = content.scrollHeight;
				const last = content.lastElementChild as Element;
				expect(last.getBoundingClientRect().bottom, `the end, ${size}`).toBeLessThanOrEqual(
					content.getBoundingClientRect().bottom + 1,
				);
				parts(`${size}, scrolled`);
			}
		});

		it("the notices and the write request stay in it", async () => {
			await mount(
				() => h("div", [h(ToastContainer), h(HubUpdateBanner), h(WriteRequestDialog)]),
				() => useWriteLockStore().handleWriteRequest("01ARZ3NDEKTSV4RRFFQ69G5FAV", LONG_NAME),
				locale,
			);
			for (const [width, height] of SIZES) {
				await page.viewport(width, height);
				await settle();
				for (const part of [
					".hub-update-banner",
					".hub-update-reload",
					".wrd-card",
					".wrd-card h2",
					".wrd-deny",
					".wrd-allow",
				])
					inView(one(part), part);
				const id = useToastStore().show("error", `Could not reach ${LONG_NAME}`, null, {
					label: "Try again",
					run() {},
				});
				await settle();
				for (const part of [".toast-item", ".toast-text", ".toast-action", ".toast-close"])
					inView(one(part), part);
				useToastStore().dismiss(id);
				await settle();
			}
		});
	},
);

it("keeps the paste question's buttons in view in a small pane, in every language", async () => {
	await page.viewport(800, 600);
	const panes = [340, 200].flatMap((width) => DISPLAY_LANGUAGES.map((l) => ({ ...l, width })));
	for (const { locale, width } of panes) {
		await mount(
			() => h("div", { style: `position: relative; width: ${width}px; height: 300px` }, [paste()]),
			undefined,
			locale,
		);
		inView(one(".paste-confirm"), "the question");
		inView(one(".paste-confirm__title"), "its title");
		inOrder(document.querySelectorAll(".paste-confirm__actions button"), `${width}, ${locale}`);
		for (const el of document.querySelectorAll(".paste-confirm__actions button"))
			inView(el, el.textContent?.trim() ?? "");
	}
	// A pane made low by its separator.
	await mount(() =>
		h("div", { style: "position: relative; width: 340px; height: 150px" }, [paste()]),
	);
	const card = one(".paste-confirm");
	expect(card.scrollHeight, "nothing of it to scroll to").toBeLessThanOrEqual(card.clientHeight);
	inView(one(".paste-confirm__title"), "its title, low");
	for (const el of document.querySelectorAll(".paste-confirm__actions button"))
		inView(el, `${el.textContent?.trim()}, low`);
});

async function* refused(): AsyncIterable<string> {
	yield "not a recording";
}

const paste = (first = LONG_NAME) =>
	h(PasteConfirm, {
		pending: { id: 1, lines: 12, preview: [first, "make", "ls"], bracketed: false },
		hostLabel: LONG_NAME,
	});

describe.each(Object.entries(EVERY_THEME))("in %s", (_, theme) => {
	/** Every text of `card` reads, then every control in every state. */
	async function expectReadable(card: Element, what: string): Promise<void> {
		useThemeStore().setGlobalTheme(theme);
		await settle();
		const seen = new Set<string>();
		const reads = (el: Element, state: string, pseudo?: string) => {
			const ratio = textContrast(el, pseudo);
			const least = el.matches(":disabled, :disabled *") ? 3 : 4.5;
			expect(
				ratio,
				`${what}, "${el.textContent?.trim().slice(0, 40)}" ${el.className} ${state}: ${ratio.toFixed(2)}`,
			).toBeGreaterThanOrEqual(least);
		};
		// The replay's own screen is the terminal's, in its colours.
		const texts = textsIn(card).filter((el) => el.closest(".player__stage, option") === null);
		expect(texts.length, what).toBeGreaterThan(0);
		for (const el of texts) reads(el, "at rest");
		for (const el of card.querySelectorAll("button:enabled, a, label, input.app-field, select")) {
			const level = el.closest(".toast-item")?.className;
			const look = `${el.className} ${el.querySelector("input:checked") !== null} ${level}`;
			if (seen.has(look)) continue;
			seen.add(look);
			await inEachState(el, (state) => {
				if (state === "pressed") oneWash(el, `${what}, ${look}`);
				for (const text of el instanceof HTMLInputElement ? [el] : textsIn(el)) reads(text, state);
				if (el instanceof HTMLInputElement && el.placeholder !== "")
					reads(el, `${state}, its placeholder`, "::placeholder");
				for (const icon of el.querySelectorAll("svg")) isSeen(icon, `${what}, an icon ${state}`);
			});
		}
	}

	/** Pressed, a button has its strongest colour and nothing under it; a choice has none. */
	function oneWash(el: Element, what: string): void {
		const css = getComputedStyle(el);
		expect(css.backgroundImage, what).toBe("none");
		if (el.matches(".app-field")) return;
		const probe = document.createElement("i");
		const kind = kindOf(el);
		if (el.matches(".app-button"))
			probe.style.background = `var(--s-${kind === "main" || kind === "danger" ? `${kind}-` : ""}pressed)`;
		el.append(probe);
		const strongest = getComputedStyle(probe).backgroundColor;
		probe.remove();
		expect(css.backgroundColor, what).toBe(strongest);
		for (let up = el.parentElement; up && !up.matches(".app-float"); up = up.parentElement)
			expect(getComputedStyle(up).backgroundColor, `under ${what}`).toBe("rgba(0, 0, 0, 0)");
	}

	/** A drawing, or a mark, on what is under it. */
	function isSeen(el: Element, what: string, css = getComputedStyle(el).color): void {
		const ground = drawnGround(el.parentElement);
		const ratio = contrastRatio(over(coloursIn(css)[0]!, ground), ground);
		expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(3);
	}

	it("reads every dialog, each control in every state", async () => {
		await page.viewport(1200, 900);
		for (const [name, it] of names) {
			await open(it);
			await it.fullest?.();
			await expectReadable(one(it.card), name);
			for (const icon of document.querySelectorAll(".abv-icon, .hkw-icon, .adf-icon"))
				isSeen(icon, `${name}, its drawing`);
		}
		await mount(() => h(CloseModal, { visible: true, remember: true }));
		expect(document.querySelectorAll(".remember-row input:checked")).toHaveLength(1);
		await expectReadable(one(".close-dialog"), "the window closed, its choice remembered");
		await mount(() => h(CastPlayer, { chunks: refused, title: "a file that is no recording" }));
		await vi.waitFor(() => one(".player__error"));
		await expectReadable(one(".player"), "a replay refused");
		await mount(() => h(CloseModal, { visible: true, storeUpdate: true, busy: true }));
		expect(document.querySelectorAll(".close-dialog button:disabled")).toHaveLength(2);
		await expectReadable(one(".close-dialog"), "the window closed for the Store, at work");
		await open(CASES["the recordings"]!);
		useThemeStore().setGlobalTheme(theme);
		await settle();
		const live = one(".rec-row__live");
		isSeen(live, "the mark of a recording under way", getComputedStyle(live).backgroundColor);
	}, 60_000);

	it("reads the notices, the questions in a corner or a pane, and the keys' help", async () => {
		await page.viewport(1200, 900);
		await mount(() => h(ToastContainer));
		for (const level of ["error", "warning", "info"] as const)
			useToastStore().show(level, `A notice, ${level}`, null, { label: "Show", run() {} });
		await settle();
		await expectReadable(one(".toast-container"), "the notices");
		const icons = [...document.querySelectorAll(".toast-icon")];
		expect(icons).toHaveLength(3);
		for (const icon of icons) isSeen(icon, "a notice's level");

		await mount(() => h(HubUpdateBanner));
		await expectReadable(one(".hub-update-banner"), "the banner");

		await mount(
			() => h(WriteRequestDialog),
			() => useWriteLockStore().handleWriteRequest("01ARZ3NDEKTSV4RRFFQ69G5FAV", "someone"),
		);
		await expectReadable(one(".wrd-card"), "a write request");
		const bar = one(".wrd-countdown-bar");
		isSeen(bar, "the time left", getComputedStyle(bar).backgroundColor);

		await mount(() => h("div", { style: "position: relative; height: 500px" }, [paste()]));
		await expectReadable(one(".paste-confirm"), "a paste");
		await userEvent.click(one('.paste-confirm input[value="global"]'));
		await settle();
		expect(document.querySelectorAll(".paste-confirm input:checked")).toHaveLength(2);
		await expectReadable(one(".paste-confirm"), "a paste, everywhere from now on");

		// Under the rail and in the settings, on the window's own ground.
		await mount(() =>
			h("div", { style: "background: var(--nt-bg)" }, [
				h("button", "a control"),
				h(KeyHintStrip, { resolve: () => settingsKeyHints("menu", "other") }),
			]),
		);
		await userEvent.tab();
		await settle();
		await expectReadable(one(".key-hint-strip"), "the keys' help");
	}, 60_000);
});
