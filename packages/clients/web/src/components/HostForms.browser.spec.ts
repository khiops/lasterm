/**
 * The hosts' forms in a real browser (#1378): every text reads in every theme and state, and in a
 * small window, with long content in every language, the title and the buttons stay in view.
 */
import { DISPLAY_LANGUAGES, type Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type App, type Component, createApp, h, nextTick, ref } from "vue";
import "../styles/base.css";

vi.mock("../services/ws-client.js", () =>
	import("../App.doubles.fixture.js").then((m) => m.wsClientModule),
);

import { startHub } from "../App.doubles.fixture.js";
import { useChannelsStore } from "../stores/channels.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostsStore } from "../stores/hosts.js";
import { useSessionStore } from "../stores/session.js";
import { TEXT_CONTRAST_AA, useThemeStore } from "../stores/theme.js";
import BatchImportModal from "./BatchImportModal.vue";
import ConfigureCommandDialog from "./ConfigureCommandDialog.vue";
import {
	drawnGround,
	EVERY_THEME,
	inEachState,
	textContrast,
	textsIn,
	withoutTransitions,
} from "./calm-look.fixture.js";
import HostModal from "./HostModal.vue";
import SshKeyPicker from "./SshKeyPicker.vue";
import SshPortsDialog from "./SshPortsDialog.vue";

const LONG_NAME = "a-server-with-a-rather-long-name.in-a-subdomain.of-some-company.example";
const REFUSED = `${LONG_NAME} was refused by the hub`;
const STAMP = "2026-12-24T00:00:00.000Z";

const HOST: Host = {
	id: "web",
	type: "ssh",
	label: "Web-01",
	iconType: "auto",
	color: "#3fa9f5",
	trustRemoteHints: "ask",
	sortOrder: 0,
	sshHost: "10.0.0.8",
	sshAuth: "key",
	sshKeyPath: "~/.ssh/id_ed25519",
	os: null,
	arch: null,
	createdAt: STAMP,
	updatedAt: STAMP,
	profileJson: JSON.stringify({
		visualProfile: {
			preset: "custom",
			banner: { enabled: true, text: "Prod – {host}", bgColor: "#7a1f1f", textColor: "#ffffff" },
			border: { style: "strong", color: "#ff0000" },
			tint: { enabled: true, color: "#ff0000", opacity: 5 },
		},
	}),
};

const STATUSES = [
	"disabled",
	"waiting",
	"reconnect_required",
	"starting",
	"listening",
	"port_in_use",
	"listen_failed",
];

/** What the hub answers: enough of everything for each list to be longer than a small window. */
function answer(path: string, method: string): Response {
	const refusal = () =>
		Response.json({ error: { code: "REFUSED", message: REFUSED } }, { status: 409 });
	if (path === "/api/ssh-config")
		return Response.json({
			has_include: true,
			entries: Array.from({ length: 20 }, (_, i) => ({
				name: i === 0 ? "app" : `${i}-${LONG_NAME}`,
				hostname: "10.0.0.8",
				port: 22 + i,
				user: null,
				identity_file: null,
				proxy_jump: i === 1 ? "app" : null,
				is_git_host: i === 2,
			})),
		});
	if (path === "/api/ssh-keys")
		return Response.json({
			path: "",
			entries: [
				{ name: "keys-of-the-servers-at-work", type: "directory", items: 3 },
				...["ED25519", "ECDSA", "RSA", "DSA", "SK-SSH-ED448"].map((algorithm) => ({
					name: `id_${algorithm}`,
					type: "key",
					algorithm,
					bits: 4096,
					encrypted: true,
					mtime: STAMP,
					fingerprint: "SHA256:ABCDEFGHIJKLMNOPQRST",
				})),
				...Array.from({ length: 10 }, (_, i) => ({ name: `${i}-${LONG_NAME}`, type: "key" })),
			],
		});
	if (path.endsWith("/test"))
		return Response.json({
			result: path.includes("rule-4") ? "connected" : "failed",
			checked_at: STAMP,
			diagnostic: "timeout",
		});
	if (path.endsWith("/ssh-ports") && method === "GET")
		return Response.json(
			STATUSES.map((status, i) => ({
				id: `rule-${i}`,
				remote_host: LONG_NAME,
				remote_port: 80,
				local_port: 9000 + i,
				enabled: i > 0,
				status,
			})),
		);
	return method === "GET" ? Response.json([]) : refusal();
}

let app: App | null = null;
let still: HTMLStyleElement;

beforeEach(() => {
	still = withoutTransitions();
	startHub();
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) =>
		answer(new URL(String(url), location.href).pathname, init?.method ?? "GET"),
	);
});

afterEach(async () => {
	still.remove();
	await userEvent.unhover(document.body);
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	vi.restoreAllMocks();
});

async function settle(): Promise<void> {
	await nextTick();
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

const one = (selector: string): HTMLElement => {
	const found = document.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};

/** Press it from the page, wherever it is. */
async function press(selector: string): Promise<void> {
	one(selector).click();
	await settle();
}

async function type(selector: string, value: string): Promise<void> {
	const field = one(selector) as HTMLInputElement;
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

/** Open a form as its parent does: put on the page, then shown. */
async function open(
	component: Component,
	props: Record<string, unknown>,
	shown: string | null,
	locale: string,
): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	const visible = ref(false);
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () => h(component, shown === null ? props : { ...props, [shown]: visible.value }),
	});
	app.use(pinia);
	useHostsStore().hosts = [HOST];
	await useDisplayLanguageStore().choose(locale);
	app.mount(root);
	visible.value = true;
	await settle();
}

type Form = { card: string; open: (locale: string) => Promise<void> };

const editHost = (tab: string) => async (locale: string) => {
	await open(HostModal, { editHost: HOST }, "visible", locale);
	await press(`#tab-${tab}`);
};

const FORMS: Record<string, Form> = {
	"a new host, with what is wrong in it": {
		card: ".host-modal",
		open: async (locale) => {
			await open(HostModal, { editHost: null }, "visible", locale);
			await press(".source-tab:last-child");
			await vi.waitFor(() => one("#host-ssh-config"));
			await type("#host-port", "none");
			await type("#host-connect-timeout", "1");
		},
	},
	"a host's connection, its save refused": {
		card: ".host-modal",
		open: async (locale) => {
			await editHost("connection")(locale);
			await press(".host-modal .btn-primary");
			await vi.waitFor(() => one(".save-error"));
		},
	},
	"a host's connection, tested": {
		card: ".host-modal",
		open: async (locale) => {
			await editHost("connection")(locale);
			vi.spyOn(useSessionStore().wsClient, "on").mockImplementation(((
				type: string,
				answer: (msg: unknown) => void,
			) => {
				const platform = { system: "FreeBSD 14", agentVersion: "0.30.0", agent: "unsupported" };
				if (type === "TEST_CONNECT_OK") setTimeout(() => answer({ type, hostId: "web", platform }));
				return () => {};
			}) as never);
			await press(".btn-test");
			await vi.waitFor(() => one(".test-platform.text-warning"));
		},
	},
	"a host's terminal": { card: ".host-modal", open: editHost("terminal") },
	"a host's appearance": { card: ".host-modal", open: editHost("appearance") },
	"the emoji picker": {
		card: ".host-modal",
		open: async (locale) => {
			await editHost("appearance")(locale);
			await press('#panel-appearance [value="emoji"]');
			await press(".emoji-toggle");
			await vi.waitFor(() => one(".emoji-picker"));
		},
	},
	"the import from the SSH config, refused": {
		card: ".batch-import-modal",
		open: async (locale) => {
			await open(BatchImportModal, {}, "show", locale);
			await vi.waitFor(() => one(".entry-row"));
			await press(".entry-row input");
			await press(".batch-import-modal .btn-primary");
			await vi.waitFor(() => one(".import-result"));
		},
	},
	"a terminal's command": {
		card: ".configure-command",
		open: async (locale) => {
			await open(ConfigureCommandDialog, { channelId: "dead" }, "visible", locale);
			const channels = useChannelsStore();
			channels.channels = [{ id: "dead", sessionId: "s", status: "dead" }] as never;
			vi.spyOn(channels, "updateChannelConfig").mockResolvedValue(false);
			await type("#command-program", "/bin/bash");
			await press(".btn-restart");
			await vi.waitFor(() => one(".field-error"));
		},
	},
	"the key picker": {
		card: ".ssh-picker-dialog",
		open: async (locale) => {
			await open(SshKeyPicker, { modelValue: "~/.ssh/id_RSA" }, "show", locale);
			await vi.waitFor(() => one(".key-card--key"));
			await press(".key-card-delete");
		},
	},
	"the SSH ports, one being added and refused": {
		card: ".ports-dialog",
		open: async (locale) => {
			await open(
				SshPortsDialog,
				{ hostId: "web", hostLabel: LONG_NAME, connectionAction: "Reconnect", unusableJump: true },
				null,
				locale,
			);
			await vi.waitFor(() => one(".ports-rule"));
			for (const rule of [4, 6]) {
				await press(`.ports-rule:nth-child(${rule + 1}) .ports-rule-actions button:nth-child(2)`);
				await vi.waitFor(() => one(`.ports-rule:nth-child(${rule + 1}) .ports-result`));
			}
			await press(".ports-add");
			const [address, remote] = document.querySelectorAll<HTMLInputElement>(".ports-fields input");
			for (const [field, value] of [
				[address, "db"],
				[remote, "5432"],
			] as const) {
				if (field === undefined) throw new Error("no field for a port");
				field.value = value;
				field.dispatchEvent(new Event("input", { bubbles: true }));
			}
			await settle();
			await press('.ports-dialog [type="submit"]');
			await vi.waitFor(() => one(".ports-error"));
		},
	},
};

// ─── Every text reads ────────────────────────────────────────────────────────

const isOff = (el: Element) =>
	el.matches(":disabled") ||
	el.closest("button:disabled") !== null ||
	el.closest("label")?.querySelector("input:disabled") != null;

/** Each text of `el` reads, a field's own included. The banner is in the user's colours. */
function expectReadable(el: Element, state: string): void {
	const wrong: string[] = [];
	const check = (at: Element, pseudo?: string) => {
		const ratio = textContrast(at, pseudo);
		if (ratio < (isOff(at) ? 3 : TEXT_CONTRAST_AA))
			wrong.push(
				`"${at.textContent?.trim() || at.id}"${pseudo ?? ""} ${state}: ${ratio.toFixed(2)}`,
			);
	};
	for (const at of textsIn(el)) if (at.closest(".environment-banner") === null) check(at);
	for (const at of [el, ...el.querySelectorAll("input, select")]) {
		if (at.getClientRects().length === 0) continue;
		if (at.matches("select, input:not([type]), [type='text'], [type='number']"))
			check(at, at.matches(":placeholder-shown") ? "::placeholder" : undefined);
	}
	expect(wrong).toEqual([]);
}

const ACTED_ON =
	"button:enabled, label.app-check:has(input:enabled), .app-segments label, .surface-row, .app-field:enabled";

describe.each(Object.entries(EVERY_THEME))("in %s", (_name, theme) => {
	it.each(Object.entries(FORMS))("reads %s", async (_form, form) => {
		await page.viewport(1000, 800);
		await form.open("en-US");
		useThemeStore().setGlobalTheme(theme);
		await settle();
		const card = document.querySelector(".emoji-picker") ?? one(form.card);
		expect(textsIn(card).length).toBeGreaterThan(5);
		expectReadable(card, "at rest");
		for (const el of card.querySelectorAll(ACTED_ON)) {
			if (el.getClientRects().length === 0) continue;
			// A list repeats its rows: the first of each look is enough.
			if (el.closest(".key-card:nth-child(n + 8), .entry-row:nth-child(n + 5)") !== null) continue;
			if (el.closest(".ports-rule:nth-child(n + 3):not(:nth-child(5))") !== null) continue;
			if (el.matches(".emoji-cell:nth-child(n + 2)")) continue;
			const twoStates = el.matches(".surface-row--selected");
			await inEachState(el, (state) => {
				expectReadable(el, state);
				if (state === "pressed" || (twoStates && state === "hovered"))
					if (el.matches(".surface-row")) expectStrongest(el, state);
			});
		}
	});
});

/** What shows for a moment only: a file held over the key picker, an import on its way. */
describe.each(Object.entries(EVERY_THEME))("in %s, for a moment", (_name, theme) => {
	it("reads what to do with a file held over the key picker", async () => {
		await FORMS["the key picker"]?.open("en-US");
		useThemeStore().setGlobalTheme(theme);
		const files = new DataTransfer();
		files.items.add(new File(["key"], "id_new"));
		one(".ssh-picker-dialog").dispatchEvent(
			new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: files }),
		);
		await settle();
		expect(textsIn(one(".ssh-picker-drop-overlay"))).toHaveLength(2);
		expectReadable(one(".ssh-picker-drop-overlay"), "over the picker");
	});

	it("reads a port being saved", async () => {
		await open(
			SshPortsDialog,
			{ hostId: "web", hostLabel: "Web-01", connectionAction: "Reconnect", unusableJump: false },
			null,
			"en-US",
		);
		await vi.waitFor(() => one(".ports-rule"));
		await press(".ports-rule .ports-rule-actions button:nth-child(3)");
		vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
		useThemeStore().setGlobalTheme(theme);
		await press('.ports-dialog [type="submit"]');
		expect(one('.ports-dialog [type="submit"]').matches(":disabled")).toBe(true);
		expectReadable(one(".ports-dialog"), "being saved");
	});

	it("reads how many hosts were imported", async () => {
		await open(BatchImportModal, {}, "show", "en-US");
		await vi.waitFor(() => one(".entry-row"));
		await press(".entry-row input");
		vi.mocked(fetch).mockResolvedValue(Response.json([HOST], { status: 201 }));
		useThemeStore().setGlobalTheme(theme);
		await press(".batch-import-modal .btn-primary");
		await vi.waitFor(() => one(".success-banner"));
		await settle();
		expectReadable(one(".success-banner"), "imported");
	});

	it("reads what goes in a banner still empty", async () => {
		await FORMS["a host's appearance"]?.open("en-US");
		useThemeStore().setGlobalTheme(theme);
		await type("#banner-text", "");
		expect(one("#banner-text").matches(":placeholder-shown")).toBe(true);
		expectReadable(one(".host-modal"), "with no banner text");
	});

	it("reads the hosts being imported", async () => {
		await open(BatchImportModal, {}, "show", "en-US");
		await vi.waitFor(() => one(".entry-row"));
		await press(".entry-row input");
		vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
		useThemeStore().setGlobalTheme(theme);
		await press(".batch-import-modal .btn-primary");
		expect(one(".entry-row input").matches(":disabled")).toBe(true);
		expectReadable(one(".batch-import-modal"), "being imported");
	});
});

it("puts one ground alone under a chosen host of the import", async () => {
	await FORMS["the import from the SSH config, refused"]?.open("en-US");
	await press(".entry-row:nth-child(5) input");
	const [chosen, , , , other] = document.querySelectorAll(".entry-row");
	if (chosen === undefined || other === undefined) throw new Error("no hosts to import");
	const grounds: number[][] = [];
	for (const row of [chosen, other]) {
		await userEvent.hover(row);
		await settle();
		grounds.push(drawnGround(row).map(Math.round));
	}
	const boxes = [chosen, other].map((row) => row.querySelector("input")?.checked);
	expect(boxes).toEqual([true, false]);
	expect(grounds[0]).toEqual(grounds[1]);
	await userEvent.unhover(other);
	await settle();
	expect(drawnGround(other).map(Math.round)).not.toEqual(grounds[1]);
});

/** Pressed, or in two states at once, a row has the strongest ground of its surface, alone. */
function expectStrongest(row: Element, state: string): void {
	const parent = row.parentElement as Element;
	const probe = document.createElement("i");
	probe.style.background = "var(--s-pressed)";
	parent.append(probe);
	const strongest = drawnGround(probe).map(Math.round);
	probe.remove();
	expect(drawnGround(row).map(Math.round), `${row.textContent?.trim()} ${state}`).toEqual(
		strongest,
	);
}

it.each([
	["one-half-light", [250, 250, 250], "rgb(56, 58, 66)"],
	["dracula", [40, 42, 54], "rgb(248, 248, 242)"],
])("previews a pane on the terminal colours of %s", async (name, ground, text) => {
	await FORMS["a host's appearance"]?.open("en-US");
	const theme = EVERY_THEME[name];
	if (theme === undefined) throw new Error(`no theme ${name}`);
	useThemeStore().setGlobalTheme(theme);
	await settle();
	const terminal = one(".tint-preview__terminal");
	const tint = one(".tint-preview__tint");
	expect(getComputedStyle(tint).backgroundColor).toBe("rgba(255, 0, 0, 0.05)");
	expect(tint.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
	expect(drawnGround(terminal).map(Math.round)).toEqual(ground);
	expect(getComputedStyle(terminal).color).toBe(text);
	expect(getComputedStyle(one(".tint-preview .environment-banner")).textTransform).toBe("none");
});

// ─── The size of the window ──────────────────────────────────────────────────

it("keeps the preview in view beside each field that changes it", async () => {
	await page.viewport(360, 640);
	await FORMS["a host's appearance"]?.open("en-US");
	for (const field of ["#banner-text", ".border-inherit", "#tint-opacity"]) {
		one(field).scrollIntoView({ block: "nearest" });
		await settle();
		inView(one(".tint-preview"), `the preview, at ${field}`);
		inView(one(field), field);
	}
});

it("leaves room for the keys under a deep folder's path in a narrow window", async () => {
	await page.viewport(360, 640);
	await FORMS["the key picker"]?.open("en-US");
	for (let depth = 0; depth < 20; depth++) {
		await press(".key-card:not(.key-card--key)");
		await vi.waitFor(() => one(".key-card--key"));
	}
	const path = one(".ssh-picker-breadcrumb").getBoundingClientRect();
	expect(one(".ssh-picker-dialog .dialog-frame__content").clientHeight).toBeGreaterThan(
		path.height,
	);
	inView(one(".ssh-picker-add-btn"), "the upload");
});

it("shows the whole name of a folder of keys in a narrow window", async () => {
	const name = "k".repeat(100);
	const usual = vi.mocked(fetch).getMockImplementation();
	vi.mocked(fetch).mockImplementation(async (url, init) =>
		String(url).endsWith("/api/ssh-keys")
			? Response.json({ path: "", entries: [{ name, type: "directory", items: 1 }] })
			: (usual?.(url, init) ?? Response.error()),
	);
	await page.viewport(360, 640);
	await open(SshKeyPicker, { modelValue: "" }, "show", "en-US");
	await vi.waitFor(() => one(".key-card"));
	await press(".key-card");
	const segment = [...document.querySelectorAll(".breadcrumb-seg")].at(-1) as Element;
	expect(segment.textContent?.trim()).toBe(name);
	const words = document.createRange();
	words.selectNodeContents(segment);
	const [drawn, path] = [words, one(".ssh-picker-breadcrumb")].map((at) =>
		at.getBoundingClientRect(),
	) as [DOMRect, DOMRect];
	expect(drawn.left).toBeGreaterThanOrEqual(path.left);
	expect(drawn.right).toBeLessThanOrEqual(path.right);
	expect(drawn.height).toBeLessThanOrEqual(segment.getBoundingClientRect().height);
});

it.each(["a terminal's command", "the import from the SSH config, refused"])(
	"leaves the notice that the hub has stopped, at 10001, above %s",
	async (called) => {
		const form = FORMS[called] as Form;
		await form.open("en-US");
		const backdrop = one(form.card).parentElement as Element;
		expect(getComputedStyle(backdrop).zIndex).toBe("10000");
	},
);

it("keeps the fields in reach under a banner of many lines", async () => {
	await page.viewport(360, 640);
	await FORMS["a host's appearance"]?.open("en-US");
	await type("#host-name", LONG_NAME);
	await type("#banner-text", "{host} ".repeat(17));
	for (const field of ["#banner-text", ".border-inherit", "#tint-opacity"]) {
		one(field).scrollIntoView({ block: "nearest" });
		await settle();
		inView(one(field), field);
	}
});

it("chooses no key on a double click of its bin in a narrow window", async () => {
	await page.viewport(360, 640);
	const chosen = vi.fn();
	const props = { modelValue: "", "onUpdate:modelValue": chosen };
	await open(SshKeyPicker, props, "show", "en-US");
	await vi.waitFor(() => one(".key-card--key"));
	for (const card of [...document.querySelectorAll(".key-card--key")].slice(0, 7)) {
		const bin = (card.querySelector(".key-card-delete") as Element).getBoundingClientRect();
		await userEvent.dblClick(card.querySelector(".key-card-delete") as Element);
		await settle();
		// Asking takes a line of its own, or puts Cancel there.
		const now = card
			.querySelector(".key-card-bin-place, .key-card-delete")
			?.getBoundingClientRect();
		const confirm = card.querySelector(".key-card-confirm")?.getBoundingClientRect();
		if (confirm !== undefined && confirm.top >= (now?.bottom ?? 0)) expect(now?.x).toBe(bin.x);
	}
	expect(document.querySelectorAll(".key-card-confirm").length).toBeGreaterThan(0);
	expect(chosen).not.toHaveBeenCalled();
	const sent = vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? "GET");
	expect(sent).not.toContain("DELETE");
	// Nor on a second press there, however late. One on the name still chooses that key.
	for (const place of document.querySelectorAll(".key-card-bin-place")) {
		place.scrollIntoView({ block: "center" });
		const { x, y, width, height } = place.getBoundingClientRect();
		const there = document.elementFromPoint(x + width / 2, y + height / 2);
		expect(there).toBe(place);
		(there as HTMLElement).click();
	}
	expect(chosen).not.toHaveBeenCalled();
	await userEvent.click(one(".key-card--key:has(.key-card-confirm) .key-card-name"));
	const name = one(".key-card--key:has(.key-card-confirm) .key-card-name").textContent;
	expect(chosen.mock.calls).toEqual([[`~/.ssh/${name}`]]);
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
	if (el.matches("input")) return; // It scrolls what is typed in it.
	expect(el.scrollWidth, `${what} is not cut`).toBeLessThanOrEqual(el.clientWidth + 1);
}

describe.each([
	[800, 600],
	[360, 640],
])("in a window of %i by %i", (width, height) => {
	describe.each(DISPLAY_LANGUAGES.map(({ locale }) => locale))("in %s", (locale) => {
		it.each(Object.entries(FORMS))("keeps in view %s", async (called, form) => {
			await page.viewport(1000, 800);
			await form.open(locale);
			const card = one(form.card);
			const content = one(`${form.card} .dialog-frame__content`);
			const shown = () =>
				[...content.querySelectorAll("input, select, button, p, code")].filter(
					(el) =>
						el.getClientRects().length > 0 && el.checkVisibility({ visibilityProperty: true }),
				);
			const wide = shown();
			await page.viewport(width, height);
			await settle();
			expect(shown(), "nothing is left out").toEqual(wide);
			const always = () => {
				inView(card, "the dialog");
				inView(one(`${form.card} h2`), "the title");
				for (const cross of card.querySelectorAll(".dialog-frame__close"))
					inView(cross, "the cross");
				const buttons = card.querySelectorAll(".dialog-frame__buttons .app-button");
				expect(buttons.length).toBeGreaterThan(1);
				for (const button of buttons) {
					inView(button, `"${button.textContent?.trim()}"`);
					expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
				}
				const said = card.querySelectorAll(".dialog-frame__buttons [role]");
				if (called.includes("refused")) expect(said).toHaveLength(1);
				for (const words of said) inView(words, "what went wrong");
			};
			always();
			// What does not fit scrolls, downwards only, to its very end.
			expect(content.scrollWidth, "nothing beside").toBeLessThanOrEqual(content.clientWidth);
			expect(getComputedStyle(content).overflowY).toBe("auto");
			content.scrollTop = content.scrollHeight;
			await settle();
			const last = shown().at(-1);
			if (last === undefined) throw new Error("nothing in the form");
			const [end, view] = [last.getBoundingClientRect(), content.getBoundingClientRect()];
			expect(end.bottom).toBeLessThanOrEqual(view.bottom + 1);
			expect(end.bottom).toBeGreaterThan(view.top);
			always();
		});
	});
});
