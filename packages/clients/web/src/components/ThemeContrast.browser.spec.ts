/**
 * Text on the chrome's filled controls, in every bundled theme (#1173).
 * The components are mounted with their own styles so the browser resolves the
 * theme tokens and the actual foreground/background pair.
 */
import { BUNDLED_THEMES, type Channel, type Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";

const whiteWallpaper = vi.hoisted(
	() =>
		`data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="white"/></svg>')}`,
);

vi.mock("../services/ws-client.js", () =>
	import("../App.doubles.fixture.js").then((m) => m.wsClientModule),
);
vi.mock("@xterm/xterm", () => import("../App.doubles.fixture.js").then((m) => m.xtermModule));
vi.mock("@xterm/addon-fit", () =>
	import("../App.doubles.fixture.js").then((m) => m.fitAddonModule),
);
vi.mock("@xterm/addon-unicode11", () =>
	import("../App.doubles.fixture.js").then((m) => m.unicodeAddonModule),
);
vi.mock("@xterm/addon-search", () =>
	import("../App.doubles.fixture.js").then((m) => m.searchAddonModule),
);
vi.mock("../composables/terminal-font.js", () => ({ awaitTerminalFont: () => Promise.resolve() }));
vi.mock("../composables/useBellSound.js", () => ({ playBellSound: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
	getCurrentWindow: () => ({
		isMaximized: async () => false,
		onResized: async () => () => {},
	}),
}));
vi.mock("../utils/asset-holder.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../utils/asset-holder.js")>()),
	acquireAsset: async () => ({ url: whiteWallpaper, release() {} }),
}));

import { type App, type Component, createApp, h, nextTick, ref } from "vue";
import { type ChannelRow, json, startHub } from "../App.doubles.fixture.js";
import {
	click,
	focusPane,
	HOST_A,
	HOST_B,
	mountWindow,
	press,
	settle,
	split,
	term,
	unmountWindow,
	vacant,
} from "../App.fixture.js";
import "../styles/base.css";
import { useAgentVerifyStore } from "../stores/agent-verify.js";
import { useAuthStore } from "../stores/auth.js";
import { useChannelsStore } from "../stores/channels.js";
import { useConfigStore } from "../stores/config.js";
import { useHostVerifyStore } from "../stores/host-verify.js";
import { useHostsStore } from "../stores/hosts.js";
import { useNotificationStore } from "../stores/notifications.js";
import { useProfilesStore } from "../stores/profiles.js";
import { useSessionStore } from "../stores/session.js";
import { contrastRatio, TEXT_CONTRAST_AA, useThemeStore } from "../stores/theme.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { setAssetTokenForTests } from "../utils/hub-url.js";
import AgentBinaryVerify from "./AgentBinaryVerify.vue";
import AgentDeployFailed from "./AgentDeployFailed.vue";
import AppButton from "./AppButton.vue";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";
import AppSubmenu from "./AppSubmenu.vue";
import BatchImportModal from "./BatchImportModal.vue";
import ChannelItem from "./ChannelItem.vue";
import ChannelSidebar from "./ChannelSidebar.vue";
import CloseModal from "./CloseModal.vue";
import ConfigureCommandDialog from "./ConfigureCommandDialog.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import {
	coloursIn,
	drawnGround,
	EVERY_THEME,
	inEachState,
	over,
	pixels,
	type Rgb,
	textContrast,
	textsIn,
	themeColour,
	withoutTransitions,
} from "./calm-look.fixture.js";
import DeleteHostModal from "./DeleteHostModal.vue";
import GroupActionDialog from "./GroupActionDialog.vue";
import HostBadge from "./HostBadge.vue";
import HostKeyWarning from "./HostKeyWarning.vue";
import HostModal from "./HostModal.vue";
import HostRail from "./HostRail.vue";
import HubExitedModal from "./HubExitedModal.vue";
import PairingCodeGenerator from "./PairingCodeGenerator.vue";
import PairingScreen from "./PairingScreen.vue";
import SearchOverlay from "./SearchOverlay.vue";
import WallpaperCategory from "./settings/categories/WallpaperCategory.vue";
import SettingControl from "./settings/SettingControl.vue";
import TabBar from "./TabBar.vue";
import TitleBar from "./TitleBar.vue";
import UnreadLinesBar from "./UnreadLinesBar.vue";
import WriteLockIndicator from "./WriteLockIndicator.vue";

let app: App | null = null;
let windowMounted = false;

let still: HTMLStyleElement;

beforeEach(() => {
	still = withoutTransitions();
});

afterEach(async () => {
	still.remove();
	await userEvent.unhover(document.body);
	if (windowMounted) {
		await unmountWindow();
		windowMounted = false;
	}
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
	setAssetTokenForTests(null);
	vi.restoreAllMocks();
});

/** A colour as the browser computes it, which must be opaque. */
function solid(css: string, what: string): [number, number, number] {
	const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(css);
	if (m === null) {
		const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(css);
		if (srgb === null) throw new Error(`cannot read the colour ${css} of ${what}`);
		expect(Number(srgb[4] ?? 1), `${what} (${css}) is see-through`).toBe(1);
		return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255];
	}
	expect(Number(m[4] ?? 1), `${what} (${css}) is see-through`).toBe(1);
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** The contrast of `el`'s text on its own background. */
function textOnFill(el: Element, what: string): number {
	const style = getComputedStyle(el);
	return contrastRatio(solid(style.color, `${what} text`), solid(style.backgroundColor, what));
}

/** Text on a control's translucent fill over a known, loaded image's colour. */
function textOnImage(el: Element, image: [number, number, number], what: string): number {
	const style = getComputedStyle(el);
	const match = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(
		style.backgroundColor,
	);
	if (match === null) throw new Error(`cannot read the translucent fill of ${what}`);
	const alpha = Number(match[4] ?? 1);
	const ground: [number, number, number] = [
		Number(match[1]) * alpha + image[0] * (1 - alpha),
		Number(match[2]) * alpha + image[1] * (1 - alpha),
		Number(match[3]) * alpha + image[2] * (1 - alpha),
	];
	return contrastRatio(solid(style.color, `${what} text`), ground);
}

/** The contrast of `el`'s text on what it is drawn on. */
function textOnGround(el: Element, what: string): number {
	return contrastRatio(solid(getComputedStyle(el).color, `${what} text`), drawnGround(el));
}

function mount(
	component: Parameters<typeof h>[0],
	props?: Record<string, unknown>,
	setup?: () => void,
	parentStyle?: Record<string, string>,
): void {
	app?.unmount();
	document.body.replaceChildren();
	const pinia = createPinia();
	setActivePinia(pinia);
	setup?.();
	const root = document.createElement("div");
	Object.assign(root.style, parentStyle);
	document.body.appendChild(root);
	app = createApp({ render: () => h(component, props) });
	app.use(pinia);
	app.mount(root);
}

async function mountBatchImport(): Promise<void> {
	app?.unmount();
	document.body.replaceChildren();
	const pinia = createPinia();
	setActivePinia(pinia);
	const show = ref(false);
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(BatchImportModal, { show: show.value }) });
	app.use(pinia);
	app.mount(root);
	show.value = true;
	await nextTick();
}

async function expectHoverContrast(el: Element, what: string): Promise<void> {
	await userEvent.hover(el);
	expect(el.matches(":hover")).toBe(true);
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(Number(getComputedStyle(el).opacity), `hovered ${what} opacity`).toBe(1);
	const ratio = textOnGround(el, `hovered ${what}`);
	expect(ratio, `hovered ${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
	await userEvent.unhover(document.body);
}

async function expectFilledButton(selector: string, what: string, text: string): Promise<void> {
	const button = document.querySelector<HTMLButtonElement>(selector);
	if (button === null) throw new Error(`no ${what}`);
	expect(button.disabled, `${what} is enabled`).toBe(false);
	expect(button.textContent?.trim()).toBe(text);
	const ratio = textOnFill(button, what);
	expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
	await expectHoverContrast(button, what);
}

describe("filled controls' contrast (#1173)", () => {
	it("uses the dialog button styles throughout shortcut capture", async () => {
		windowMounted = true;
		await mountWindow({
			ui: { keybindings: { overrides: {}, diagnostic: null } },
		});
		await press(",", { ctrl: true });
		await click("Keybindings");
		await click("Change shortcut: Command Palette");

		const recorder = document.querySelector(".keybinding-recorder");
		const cancel = recorder?.querySelector<HTMLButtonElement>(".btn-secondary");
		const save = recorder?.querySelector<HTMLButtonElement>(".btn-primary");
		if (!cancel || !save) throw new Error("Missing shortcut recorder actions");
		expect([cancel.textContent?.trim(), save.textContent?.trim()]).toEqual(["Cancel", "Save"]);
		expect([cancel.offsetHeight, save.offsetHeight]).toEqual([28, 28]);
		expect(save.disabled).toBe(true);
		expect(getComputedStyle(save).opacity).toBe("0.5");

		await press("Y", { ctrl: true, shift: true, code: "KeyY" });
		expect(save.disabled).toBe(false);
		await expectFilledButton(".keybinding-recorder .btn-primary", "shortcut save", "Save");
		expect(textOnFill(cancel, "shortcut cancel")).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
	});

	for (const [name, theme] of Object.entries(BUNDLED_THEMES)) {
		it(`reads the dialog buttons in ${name}`, async () => {
			mount(HubExitedModal, { code: 1 });
			useThemeStore().applyTheme(theme);
			await nextTick();
			const button = document.querySelector(".hub-exit-actions .btn-primary");
			if (button === null) throw new Error("no hub restart button");
			const ratio = textOnFill(button, "hub restart button");
			expect(ratio, `hub restart: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
			await expectHoverContrast(button, "hub restart button");

			mount(GroupActionDialog, { visible: true, title: "Rename", message: "Rename this group" });
			await nextTick();
			const confirm = document.querySelector(".group-action-dialog .btn-primary");
			if (confirm === null) throw new Error("no group confirmation button");
			const confirmed = textOnFill(confirm, "group confirmation button");
			expect(confirmed, `group confirmation: ${confirmed.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectHoverContrast(confirm, "group confirmation button");

			mount(GroupActionDialog, {
				visible: true,
				title: "Delete",
				message: "Delete this group",
				confirmDanger: true,
			});
			await nextTick();
			const dangerButton = document.querySelector(".group-action-dialog .btn-danger");
			if (dangerButton === null) throw new Error("no danger confirmation button");
			const danger = textOnFill(dangerButton, "danger confirmation button");
			expect(danger, `danger confirmation: ${danger.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectHoverContrast(dangerButton, "danger confirmation button");
		});

		it(`reads the empty window's open-terminal action in ${name}`, async () => {
			windowMounted = true;
			const { root } = await mountWindow({
				hosts: [{ id: "host-alpha", label: "alpha", type: "ssh", connected: true }],
				layout: { tabs: [] },
			});
			useThemeStore().applyTheme(theme);
			await nextTick();
			const button = root.querySelector(".pane-empty-action");
			if (button === null) throw new Error("no empty-window open-terminal action");
			expect(button.textContent?.trim()).toBe("Open a terminal on alpha");
			const ratio = textOnFill(button, "empty-window open-terminal action");
			expect(ratio, `empty-window open-terminal: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectHoverContrast(button, "empty-window open-terminal action");
		});

		it(`reads the configure-and-restart button in ${name}`, async () => {
			mount(ConfigureCommandDialog, { visible: true, channelId: "channel-1" });
			useThemeStore().applyTheme(theme);
			const program = document.querySelector(".field-input");
			if (program === null) throw new Error("no command program field");
			await userEvent.fill(program, "/bin/bash");
			await nextTick();
			const button = document.querySelector<HTMLButtonElement>(".dialog-actions .btn-accent");
			if (button === null) throw new Error("no configure-and-restart button");
			expect(button.disabled).toBe(false);
			expect(button.textContent?.trim()).toBe("Apply & Restart");
			const ratio = textOnFill(button, "configure-and-restart button");
			expect(ratio, `configure-and-restart: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectHoverContrast(button, "configure-and-restart button");
		});

		it(`reads the title bar's hovered close control in ${name}`, async () => {
			mount(TitleBar);
			useThemeStore().applyTheme(theme);
			const button = await vi.waitFor(() => {
				const close = document.querySelector('button[aria-label="Close"]');
				if (close === null) throw new Error("no title-bar close control");
				return close;
			});
			await userEvent.hover(button);
			expect(button.matches(":hover")).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 200));
			const ratio = textOnFill(button, "hovered title-bar close control");
			expect(ratio, `title-bar close hover: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads the host-key accept button in ${name}`, async () => {
			mount(HostKeyWarning, undefined, () => {
				useHostVerifyStore().handleHostVerify(
					"host-1",
					"build.example",
					"SHA256:new",
					"ssh-ed25519",
					"SHA256:old",
					"prompt-1",
				);
			});
			useThemeStore().applyTheme(theme);
			await nextTick();
			await expectFilledButton(".hkw-trust-once", "host key trust once", "Trust Once");
			const button = document.querySelector(".hkw-accept");
			if (button === null) throw new Error("no host-key accept button");
			expect(button.textContent?.trim()).toBe("Accept New Key");
			const ratio = textOnFill(button, "host-key accept button");
			expect(ratio, `host-key accept: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectHoverContrast(button, "host-key accept button");
		});

		it(`reads the unread-lines jump button in ${name}`, async () => {
			mount(UnreadLinesBar, { lineCount: 12, show: true });
			useThemeStore().applyTheme(theme);
			await nextTick();
			const button = document.querySelector(".unread-lines-btn--jump");
			if (button === null) throw new Error("no unread-lines jump button");
			expect(button.textContent?.trim()).toBe("Jump ↓");
			const ratio = textOnFill(button, "unread-lines jump button");
			expect(ratio, `unread-lines jump: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectHoverContrast(button, "unread-lines jump button");
		});

		it(`reads a channel's bell badge in ${name}`, async () => {
			const channel: Channel = {
				id: "channel-1",
				sessionId: "session-1",
				cols: 80,
				rows: 24,
				status: "live",
				createdAt: "2026-11-23T00:00:00.000Z",
				updatedAt: "2026-11-23T00:00:00.000Z",
			};
			mount(
				ChannelItem,
				{
					channel,
					index: 1,
					isSelected: false,
					isUnread: false,
					availableGroups: [],
				},
				() => useNotificationStore().incrementBellCount(channel.id),
			);
			useThemeStore().applyTheme(theme);
			await nextTick();
			const badge = document.querySelector(".channel-item__bell-badge");
			if (badge === null) throw new Error("no channel bell badge");
			expect(badge.textContent?.trim()).toBe("1");
			const ratio = textOnFill(badge, "channel bell badge");
			expect(ratio, `channel bell badge: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads a tab's filled badges in ${name}`, async () => {
			mount(
				TabBar,
				{
					tabs: [{ id: "tab-1" }],
					activeTabIndex: 0,
					getTabLabel: () => "Build terminal",
					getActiveChannelId: () => "channel-1",
					getTabChannelIds: () => ["channel-1"],
					visibleTabIds: null,
				},
				() => {
					const host: Host = {
						id: "build",
						type: "ssh",
						label: "Build",
						iconType: "auto",
						color: "#d43535",
						trustRemoteHints: "ask",
						sortOrder: 0,
						os: null,
						arch: null,
						createdAt: "2026-11-23T00:00:00.000Z",
						updatedAt: "2026-11-23T00:00:00.000Z",
					};
					useHostsStore().hosts = [host];
					const channelsStore = useChannelsStore();
					channelsStore.activeHostId = "local";
					channelsStore.registerChannelHost("channel-1", host.id);
					useNotificationStore().incrementBellCount("channel-1");
					const configStore = useConfigStore();
					configStore.uiConfig = {
						...configStore.uiConfig,
						tabs: { ...configStore.uiConfig.tabs, hostMarker: "initials" },
					};
				},
			);
			useThemeStore().applyTheme(theme);
			await nextTick();

			const initials = document.querySelector(".tab__host-initials");
			if (initials === null) throw new Error("no tab host initials");
			expect(initials.textContent?.trim()).toBe("BU");
			const hostRatio = textOnFill(initials, "tab host initials");
			expect(hostRatio, `tab host initials: ${hostRatio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);

			const badge = document.querySelector(".tab__bell-badge");
			if (badge === null) throw new Error("no tab bell badge");
			expect(badge.textContent?.trim()).toBe("1");
			const badgeRatio = textOnFill(badge, "tab bell badge");
			expect(badgeRatio, `tab bell badge: ${badgeRatio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads the Add Host preview against its own colour in ${name}`, async () => {
			mount(HostModal, { visible: true, editHost: null });
			useThemeStore().applyTheme(theme);
			const label = document.querySelector('input[placeholder="prod-server"]');
			if (label === null) throw new Error("no host label field");
			await userEvent.fill(label, "prod");
			await nextTick();
			const preview = document.querySelector(".preview-badge");
			if (preview === null) throw new Error("no Add Host preview badge");
			expect(preview.textContent?.trim()).toBe("PR");
			expect(getComputedStyle(preview).backgroundColor).toBe("rgb(53, 53, 212)");
			expect(getComputedStyle(preview).color).toBe("rgb(255, 255, 255)");
			const ratio = textOnFill(preview, "Add Host preview badge");
			expect(ratio, `Add Host preview: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			await expectFilledButton(".source-tab.active", "Add Host active source tab", "Manual");

			const picked: Host = {
				id: "prod",
				type: "ssh",
				label: "prod",
				iconType: "auto",
				color: "#ffe066",
				trustRemoteHints: "ask",
				sortOrder: 0,
				os: null,
				arch: null,
				createdAt: "2026-11-23T00:00:00.000Z",
				updatedAt: "2026-11-23T00:00:00.000Z",
			};
			mount(HostModal, { visible: true, editHost: picked }, () => {
				useHostsStore().hosts = [picked];
			});
			useThemeStore().applyTheme(theme);
			await nextTick();
			const pickedPreview = document.querySelector(".preview-badge");
			if (pickedPreview === null) throw new Error("no Edit Host preview badge");
			expect(pickedPreview.textContent?.trim()).toBe("PR");
			expect(getComputedStyle(pickedPreview).backgroundColor).toBe("rgb(255, 224, 102)");
			expect(getComputedStyle(pickedPreview).color).toBe("rgb(0, 0, 0)");
			const pickedRatio = textOnFill(pickedPreview, "Edit Host preview badge");
			expect(pickedRatio, `Edit Host preview: ${pickedRatio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads every remaining changed dialog control in ${name}`, async () => {
			const apply = async () => {
				useThemeStore().applyTheme(theme);
				await nextTick();
			};
			const host: Host = {
				id: "local",
				type: "local",
				label: "local",
				iconType: "auto",
				trustRemoteHints: "apply",
				sortOrder: 0,
				os: "linux",
				arch: "x64",
				createdAt: "2026-11-23T00:00:00.000Z",
				updatedAt: "2026-11-23T00:00:00.000Z",
			};

			mount(CloseModal, { visible: true, busy: false });
			await apply();
			await expectFilledButton(
				".close-actions .btn-danger",
				"CloseModal danger",
				"Quit completely",
			);

			mount(DeleteHostModal, { visible: true, hostId: host.id }, () => {
				useHostsStore().hosts = [host];
			});
			await apply();
			await expectFilledButton(
				".delete-host-modal .btn-danger",
				"DeleteHostModal danger",
				"Delete",
			);

			mount(HostModal, { visible: true, editHost: host }, () => {
				useHostsStore().hosts = [host];
			});
			await apply();
			await expectFilledButton(".host-modal .btn-primary", "HostModal save", "Save");

			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				Response.json({
					entries: [
						{
							name: "app",
							hostname: "10.0.0.8",
							port: 22,
							user: null,
							identity_file: null,
							proxy_jump: null,
							is_git_host: false,
						},
					],
					has_include: false,
				}),
			);
			await mountBatchImport();
			await apply();
			await vi.waitFor(() => {
				const button = document.querySelector<HTMLButtonElement>(
					".batch-import-modal .btn-primary",
				);
				if (button === null || button.disabled) throw new Error("batch import is not ready");
			});
			await expectFilledButton(
				".batch-import-modal .btn-primary",
				"BatchImportModal import",
				"Import 1 host",
			);

			mount(PairingCodeGenerator);
			await apply();
			await expectFilledButton(
				".gen-btn",
				"PairingCodeGenerator generate",
				"Generate Pairing Code",
			);

			mount(AgentBinaryVerify, undefined, () => {
				useAgentVerifyStore().handleAgentVerify({
					type: "AGENT_BINARY_VERIFY",
					promptId: "prompt-1",
					hostId: "host-1",
					hostname: "build.example",
					remotePath: "/usr/bin/lasterm-agent",
					remoteSha256: "abc123",
					os: "linux",
					arch: "x64",
					mismatch: false,
				});
			});
			await apply();
			await expectFilledButton(".abv-trust-once", "agent trust once", "Trust Once");
			await expectFilledButton(".abv-accept", "AgentBinaryVerify accept", "Trust Permanently");

			mount(AgentDeployFailed, undefined, () => {
				useAgentVerifyStore().handleDeployError(
					"Agent binary not found in cache: /tmp/lasterm-agent-linux-x64. Download it.",
					"host-1",
				);
			});
			await apply();
			await expectFilledButton(".adf-retry", "AgentDeployFailed retry", "Try Again");
		});

		it(`reads the host rail's filled badges in ${name}`, async () => {
			mount(HostRail, { recordingCount: 3 }, () => {
				const hostsStore = useHostsStore();
				const host: Host = {
					id: "build",
					type: "ssh",
					label: "Build",
					iconType: "auto",
					color: "#d43535",
					trustRemoteHints: "ask",
					sortOrder: 0,
					os: null,
					arch: null,
					createdAt: "2026-11-23T00:00:00.000Z",
					updatedAt: "2026-11-23T00:00:00.000Z",
				};
				hostsStore.hosts = [host];
				vi.spyOn(hostsStore, "fetchHosts").mockResolvedValue();
				useChannelsStore().registerChannelHost("channel-1", host.id);
				useNotificationStore().incrementBellCount("channel-1");
			});
			useThemeStore().applyTheme(theme);
			await nextTick();

			const initials = document.querySelector(".badge-initials");
			if (initials === null) throw new Error("no host initials");
			expect(initials.textContent?.trim()).toBe("BU");
			const hostRatio = textOnGround(initials, "host initials");
			expect(hostRatio, `host initials: ${hostRatio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);

			for (const [selector, what] of [
				[".host-bell-badge", "host notification"],
				[".rail-rec-badge", "recording count"],
			] as const) {
				const badge = document.querySelector(selector);
				if (badge === null) throw new Error(`no ${what} badge`);
				const ratio = textOnFill(badge, what);
				expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
			}

			mount(HostBadge, {
				host: {
					id: "build",
					type: "ssh",
					label: "Build",
					iconType: "auto",
					color: "#d43535",
					trustRemoteHints: "ask",
					sortOrder: 0,
					os: null,
					arch: null,
					createdAt: "2026-11-23T00:00:00.000Z",
					updatedAt: "2026-11-23T00:00:00.000Z",
				} satisfies Host,
			});
			useThemeStore().applyTheme(theme);
			await nextTick();
			const sharedInitials = document.querySelector(".host-badge__text");
			if (sharedInitials === null) throw new Error("no shared host initials");
			const sharedRatio = textOnGround(sharedInitials, "shared host initials");
			expect(sharedRatio, `shared host initials: ${sharedRatio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads the sidebar's empty state in ${name}`, async () => {
			mount(
				ChannelSidebar,
				{
					style: {
						background: "rgba(var(--nt-sidebar-rgb), var(--nt-sidebar-alpha))",
					},
				},
				() => {
					const channelsStore = useChannelsStore();
					channelsStore.activeHostId = "host-1";
					channelsStore.channels = [];
					channelsStore.groups = [];
				},
			);
			useThemeStore().applyTheme(theme);
			await nextTick();
			const state = document.querySelector(".sidebar-state-text");
			if (state === null) throw new Error("no sidebar empty state");
			expect(state.textContent?.trim()).toBe("No terminals yet on this host.");
			const ratio = textOnGround(state, "sidebar empty state");
			expect(ratio, `sidebar empty state: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads the visible wallpaper delete control over a white image in ${name}`, async () => {
			mount(WallpaperCategory, { scope: "global" }, () => {
				useAuthStore().setToken("a".repeat(64));
				setAssetTokenForTests("asset-token");
				vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
					const url = new URL(
						input instanceof Request ? input.url : input.toString(),
						window.location.href,
					);
					if (url.pathname === "/api/wallpapers") {
						return Response.json({ wallpapers: ["white.svg"] });
					}
					return new Response("not found", { status: 404 });
				});
			});
			useThemeStore().applyTheme(theme);
			const button = await vi.waitFor(() => {
				const control = document.querySelector<HTMLButtonElement>(
					'[aria-label="Delete wallpaper white.svg"]',
				);
				if (control === null) throw new Error("no wallpaper delete control");
				return control;
			});
			const wrapper = button.closest(".wallpaper-thumb-wrapper");
			const image = wrapper?.querySelector("img");
			if (wrapper === null || image == null) throw new Error("no wallpaper thumbnail");
			await vi.waitFor(() => {
				if (!image.complete || image.naturalWidth === 0) throw new Error("wallpaper did not load");
			});

			await userEvent.hover(wrapper);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(Number(getComputedStyle(button).opacity)).toBe(1);
			const hovered = textOnImage(button, [255, 255, 255], "wallpaper delete on white image");
			expect(hovered, `wallpaper delete hover: ${hovered.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);

			await userEvent.unhover(document.body);
			button.focus();
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(Number(getComputedStyle(button).opacity)).toBe(1);
			const focused = textOnImage(button, [255, 255, 255], "focused wallpaper delete");
			expect(focused, `wallpaper delete focus: ${focused.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
		});

		it(`reads the pane's reader lock controls in ${name}`, async () => {
			mount(
				WriteLockIndicator,
				{ channelId: "channel-1" },
				() => {
					useAuthStore().setClientId("this-client");
					useWriteLockStore().handleWriteLock("channel-1", "another-client");
				},
				{ background: "var(--nt-card)", color: "var(--nt-card-text-soft)" },
			);
			useThemeStore().applyTheme(theme);
			await nextTick();
			const label = document.querySelector(".wl-label");
			if (label === null) throw new Error("no write-lock label");
			expect(label.textContent?.trim()).toBe("Reader");
			const labelRatio = textOnGround(label, "reader lock label");
			expect(labelRatio, `reader lock label: ${labelRatio.toFixed(2)}`).toBeGreaterThanOrEqual(
				TEXT_CONTRAST_AA,
			);
			const buttons = [...document.querySelectorAll(".wl-action-btn")];
			expect(buttons.map((button) => button.textContent?.trim())).toEqual([
				"Request Write",
				"Force Take",
			]);
			for (const button of buttons) {
				const what = button.textContent?.trim() ?? "lock action";
				const ratio = textOnGround(button, what);
				expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
				await userEvent.hover(button);
				expect(button.matches(":hover")).toBe(true);
				await new Promise((resolve) => setTimeout(resolve, 200));
				const hovered = textOnGround(button, `hovered ${what}`);
				expect(hovered, `hovered ${what}: ${hovered.toFixed(2)}`).toBeGreaterThanOrEqual(
					TEXT_CONTRAST_AA,
				);
				await userEvent.unhover(document.body);
			}

			const lockStore = useWriteLockStore();
			lockStore.handleWriteLock("channel-1", null, true);
			await nextTick();
			const waiting = document.querySelector(".wl-label");
			if (waiting === null) throw new Error("no label while the writer reconnects");
			expect(waiting.textContent?.trim()).toBe("Writer reconnecting");
			expect(textOnGround(waiting, "reconnecting label")).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);

			lockStore.handleWriteLock("channel-1", "this-client", false);
			await nextTick();
			const release = document.querySelector(".wl-release");
			if (release === null) throw new Error("no write-lock release button");
			expect(textOnGround(release, "Release")).toBeGreaterThanOrEqual(TEXT_CONTRAST_AA);
		});
	}
});

/** WCAG 1.4.11: the least contrast of a graphic that carries meaning. */
const GRAPHIC_CONTRAST = 3;

describe("the older-agent mark's contrast (#1184)", () => {
	for (const [name, theme] of Object.entries(BUNDLED_THEMES)) {
		it(`reads the ring around a host's dot in ${name}`, async () => {
			mount(HostRail, { recordingCount: 0 }, () => {
				const hostsStore = useHostsStore();
				const host: Host = {
					id: "pi",
					type: "ssh",
					label: "Pi",
					iconType: "auto",
					trustRemoteHints: "ask",
					sortOrder: 0,
					os: null,
					arch: null,
					createdAt: "2026-11-24T00:00:00.000Z",
					updatedAt: "2026-11-24T00:00:00.000Z",
				};
				hostsStore.hosts = [host];
				vi.spyOn(hostsStore, "fetchHosts").mockResolvedValue();
				hostsStore.rememberOutdatedAgent("pi", { running: "0.15.2", expected: "0.22.1" });
			});
			useThemeStore().applyTheme(theme);
			await nextTick();

			const dot = document.querySelector(".status-dot--older-agent");
			if (dot === null) throw new Error("no older-agent dot");
			const ring = getComputedStyle(dot, "::after");
			expect([ring.borderTopWidth, ring.outlineWidth]).toEqual(["2px", "1px"]);
			// The ring's edge: the warning colour inside it need not read on every rail.
			const ratio = contrastRatio(
				solid(ring.outlineColor, "ring edge"),
				solid(getComputedStyle(dot).borderTopColor, "rail ground"),
			);
			expect(ratio, `ring on the rail: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
				GRAPHIC_CONTRAST,
			);
		});
	}
});

// ─── The calm look (#1378) ───────────────────────────────────────────────────
//
// Every colour below is worked out from a theme that was not written for it, a user's own
// included, so each is read as the browser draws it, on what is under it.

/** What a text, and a mark or a disabled text, must reach (WCAG 2, AA). */
const READABLE = 4.5;
const MARK = 3;

const HOST_COLOURS = [
	"#e5534b",
	"#f59e0b",
	"#14b8a6",
	"#a855f7",
	"#3b82f6",
	"#000000",
	"#ffffff",
	"#ffff00",
	"#0000ff",
	"#808080",
];

const terminal = (id: string, over: Partial<ChannelRow> = {}): ChannelRow => ({
	id,
	hostId: HOST_A,
	status: "live",
	title: id,
	...over,
});

const one = (selector: string, within: ParentNode = document): HTMLElement => {
	const found = within.querySelector<HTMLElement>(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
};

/** Every text of `within` reads, those of `shown` among them. */
function expectReadable(within: Element, what: string, ...shown: string[]): void {
	const texts = textsIn(within);
	expect(texts.length, `${what}: no text`).toBeGreaterThan(0);
	for (const selector of shown)
		expect(texts, `${what}: ${selector}`).toContain(one(selector, within));
	for (const el of texts) {
		const ratio = textContrast(el);
		expect(
			ratio,
			`${what}, "${el.textContent?.trim()}": ${ratio.toFixed(2)}`,
		).toBeGreaterThanOrEqual(READABLE);
	}
}

/** The contrast of the last colour of a computed style with a ground. */
function drawnOn(css: string, ground: Rgb): number {
	const colour = coloursIn(css).at(-1);
	if (colour === undefined) throw new Error(`no colour in "${css}"`);
	return contrastRatio(over(colour, ground), ground);
}

function expectMark(css: string, ground: Rgb, what: string): void {
	const ratio = drawnOn(css, ground);
	expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(MARK);
}

/** A ring of 2 px, in a colour that shows on `ground`. */
function expectRing(el: Element, ground: Rgb, what: string): void {
	const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(el);
	expect([outlineStyle, outlineWidth], what).toEqual(["solid", "2px"]);
	expectMark(outlineColor, ground, what);
}

/** The mark is on screen: beside a point, as an edge can fall between two pixels, a colour apart from the ground. */
async function expectDrawnMark([x, y]: [number, number], ground: Rgb, what: string) {
	const at = await pixels();
	const best = Math.max(...[-1, 0, 1].map((by) => contrastRatio(at(x, y + by), ground)));
	expect(best, `${what}, on screen: ${best.toFixed(2)}`).toBeGreaterThanOrEqual(MARK);
}

/** A bottom edge that is drawn, and seen on `ground`. */
function expectEdge(el: Element, ground: Rgb, what: string): void {
	const style = getComputedStyle(el);
	expect(style.borderBottomStyle, what).toBe("solid");
	expect(Number.parseFloat(style.borderBottomWidth), what).toBeGreaterThanOrEqual(1);
	expectMark(style.borderBottomColor, ground, what);
}

/** A held space bar, which presses the button with the keyboard. */
const KEY_SPACE = (type: "keyDown" | "keyUp") => ({
	type,
	key: " ",
	code: "Space",
	text: type === "keyDown" ? " " : "",
	windowsVirtualKeyCode: 32,
});

describe.each(Object.entries(EVERY_THEME))("the calm look in %s", (name, theme) => {
	const isBundled = name in BUNDLED_THEMES;

	beforeEach(async () => {
		await page.viewport(1400, 900);
	});

	function showTheme(shown = theme): Promise<void> {
		useThemeStore().setGlobalTheme(shown);
		return nextTick();
	}

	const buttons = () =>
		h(
			"div",
			(["surface-ground", "surface-card"] as const).map((surface) =>
				h(
					"div",
					{ class: surface, style: "background: var(--s-ground); padding: 8px" },
					(["main", "ordinary", "quiet", "danger"] as const).flatMap((kind) => [
						h(
							AppButton as Component,
							{ kind, id: `${surface}-${kind}` },
							() => `${surface} ${kind}`,
						),
						h(
							AppButton as Component,
							{ kind, disabled: true, class: "off" },
							() => `${surface} ${kind}, off`,
						),
					]),
				),
			),
		);

	it("reads every kind of button in every state", async () => {
		mount(buttons);
		await showTheme();
		const live = [...document.querySelectorAll(".app-button:not(.off)")];
		expect(live).toHaveLength(8);
		for (const el of live) {
			await userEvent.tab();
			expect(document.activeElement, "the button with the keyboard").toBe(el);
			const ring = getComputedStyle(el);
			expect([ring.outlineStyle, ring.outlineWidth], `${el.textContent}`).toEqual(["solid", "2px"]);
			expectMark(ring.outlineColor, drawnGround(el.parentElement), `${el.textContent}, its ring`);
			await userEvent.hover(el);
			expectMark(
				getComputedStyle(el).outlineColor,
				drawnGround(el.parentElement),
				`${el.textContent}, its ring under the pointer`,
			);
		}
		for (const el of live) {
			await inEachState(el, (state) => {
				const ratio = textContrast(el);
				expect(ratio, `${el.textContent} ${state}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
					READABLE,
				);
			});
		}
		const off = document.querySelectorAll(".app-button.off:disabled");
		expect(off).toHaveLength(8);
		for (const el of off) {
			await inEachState(
				el,
				(state) => {
					const ratio = textContrast(el);
					expect(ratio, `${el.textContent} ${state}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
						MARK,
					);
				},
				{ press: false },
			);
		}
	});

	it("darkens a lit button, and one in a row, when pressed without the pointer or with it", async () => {
		mount(() =>
			h("div", { class: "surface-card", style: "background: var(--s-ground)" }, [
				h(AppButton as Component, { id: "lit", "aria-pressed": "true" }, () => "Regex"),
				h("div", { class: "surface-row", style: "padding: 8px" }, [
					h(AppButton as Component, { kind: "quiet", id: "in-row" }, () => "Close"),
				]),
			]),
		);
		await showTheme();
		const lit = one("#lit");
		const rest = getComputedStyle(lit).backgroundColor;
		lit.focus();
		await cdp().send("Input.dispatchKeyEvent", KEY_SPACE("keyDown"));
		const held = getComputedStyle(lit).backgroundColor;
		await cdp().send("Input.dispatchKeyEvent", KEY_SPACE("keyUp"));
		if (isBundled) expect(held).not.toBe(rest);
		const grounds: Record<string, Rgb> = {};
		await inEachState(one("#in-row"), (state) => {
			grounds[state] = drawnGround(one("#in-row"));
		});
		if (isBundled) expect(grounds.pressed).not.toEqual(grounds.hovered);
	});

	it("reads a destructive button whose colour the theme got wrong", async () => {
		mount(buttons);
		const drawn: string[] = [];
		for (const badgeDanger of [42, undefined, "#8a1c1c"]) {
			await showTheme({ ...theme, ui: { ...theme.ui, badgeDanger } } as typeof theme);
			const destructive = document.querySelectorAll(".app-button--danger:not(.off)");
			expect(destructive).toHaveLength(2);
			for (const el of destructive)
				expect(textContrast(el), `${el.textContent}, ${badgeDanger}`).toBeGreaterThanOrEqual(
					READABLE,
				);
			drawn.push([...destructive].map((el) => getComputedStyle(el).color).join());
		}
		// A wrong colour is as none: the theme's own danger, not another kind of button.
		expect(drawn[0]).toBe(drawn[1]);
		const [danger, ordinary] = ["danger", "ordinary"].map(
			(kind) => getComputedStyle(one(`.app-button--${kind}:not(.off)`)).color,
		);
		if (isBundled) expect(danger).not.toBe(ordinary);
	});

	const SURFACES = ["surface-ground", "surface-card", "surface-float"] as const;

	/** Every control of base.css on one surface. */
	const controls = (surface: string) =>
		h("div", { class: `${surface} sample`, style: "background: var(--s-ground); padding: 8px" }, [
			...["text-soft", "text-error", "text-warning", "text-success"].map((c) =>
				h("p", { class: c }, c),
			),
			h("input", { class: "app-field filled", value: "typed" }),
			h("input", { class: "app-field empty", placeholder: "nothing yet" }),
			h("input", { class: "app-field wrong", value: "wrong", "aria-invalid": "true" }),
			h("textarea", { class: "app-field", value: "long" }),
			h("select", { class: "app-field" }, [h("option", "one"), h("option", "two")]),
			h("input", { class: "app-field off", value: "typed", disabled: true }),
			h("input", { class: "app-field off empty", placeholder: "nothing yet", disabled: true }),
			...[false, true].map((checked) =>
				h("label", { class: `app-switch ${checked ? "on" : "not-on"}` }, [
					h("input", { type: "checkbox", role: "switch", checked, "aria-label": "switch" }),
					h("span", { class: "app-switch__track" }),
				]),
			),
			h("label", { class: "app-check" }, [h("input", { type: "checkbox" }), "check"]),
			h("label", { class: "app-check off" }, [
				h("input", { type: "checkbox", disabled: true }),
				"check",
			]),
			h("div", { class: "app-segments", role: "radiogroup", "aria-label": "segments" }, [
				h("label", { class: "lit" }, [
					h("input", { type: "radio", name: surface, checked: true }),
					"lit",
				]),
				h("label", { class: "unlit" }, [h("input", { type: "radio", name: surface }), "unlit"]),
				h("label", { class: "off" }, [
					h("input", { type: "radio", name: surface, disabled: true }),
					"off",
				]),
			]),
		]);

	const expectText = (el: Element, what: string, min = TEXT_CONTRAST_AA, pseudo?: string) => {
		const ratio = textContrast(el, pseudo);
		expect(ratio, `${what}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(min);
	};

	it.each(SURFACES)("reads every control on %s in every state, and its marks", async (surface) => {
		mount(() => controls(surface));
		await showTheme();
		const sample = one(".sample");
		const ground = drawnGround(sample);
		for (const el of sample.querySelectorAll("input:enabled, select, textarea")) {
			if (el.matches(".unlit input")) continue; // The arrows reach it, Tab does not.
			await userEvent.tab();
			expect(document.activeElement, "the control with the keyboard").toBe(el);
			const ringed = el.matches(".app-switch input")
				? (el.nextElementSibling as Element)
				: el.matches(".app-segments input")
					? (el.parentElement as Element)
					: el;
			for (const hovered of [false, true]) {
				if (hovered) await userEvent.hover(ringed, { force: true });
				const ring = getComputedStyle(ringed);
				const what = `${ringed.className}, its ring, hovered ${hovered}`;
				expect([ring.outlineStyle, ring.outlineWidth], what).toEqual(["solid", "2px"]);
				expectMark(ring.outlineColor, ground, what);
			}
			await userEvent.unhover(document.body);
		}

		for (const el of sample.querySelectorAll("p")) expectText(el, el.className);

		for (const el of sample.querySelectorAll(".app-field:not(.off)")) {
			await inEachState(el, (state) => {
				const what = `${el.className} ${state}`;
				expectText(el, what);
				if (el.matches(".empty"))
					expectText(el, `${what}, placeholder`, undefined, "::placeholder");
				expectEdge(el, ground, `${what}, its edge`);
				if (el.matches(".wrong"))
					expectMark(getComputedStyle(el).borderTopColor, ground, `${what}, its error edge`);
			});
		}
		for (const el of sample.querySelectorAll("label:not(.off):not(.app-switch)")) {
			const grounds: Record<string, string> = {};
			await inEachState(el, (state) => {
				expectText(el, `${el.className} ${state}`);
				grounds[state] = getComputedStyle(el).backgroundColor;
			});
			// Chosen and hovered, a segment has the strongest ground: pressed adds nothing.
			if (el.matches(".lit")) {
				expect(grounds.hovered).toBe(grounds.pressed);
				const strongest = document.createElement("i");
				strongest.style.background = "var(--s-pressed)";
				el.parentElement?.append(strongest);
				expect(grounds.hovered).toBe(getComputedStyle(strongest).backgroundColor);
				strongest.remove();
				if (isBundled) expect(grounds.hovered).not.toBe(grounds["at rest"]);
			}
		}
		for (const el of sample.querySelectorAll(".app-field.off, label.off"))
			expectText(
				el,
				`${el.className}, off`,
				GRAPHIC_CONTRAST,
				el.matches(".empty") ? "::placeholder" : undefined,
			);

		for (const el of sample.querySelectorAll(".app-field.off"))
			expectEdge(el, ground, `${el.className}, its edge`);

		for (const which of ["on", "not-on"]) {
			const track = one(`.${which} .app-switch__track`, sample);
			await inEachState(one(`.${which}`, sample), (state) => {
				const what = `the switch, ${which}, ${state}`;
				expectEdge(track, ground, `${what}, its edge`);
				const knob = getComputedStyle(track, "::after");
				expect(Number.parseFloat(knob.width), what).toBeGreaterThanOrEqual(8);
				expect(Number.parseFloat(knob.height), what).toBeGreaterThanOrEqual(8);
				expectMark(knob.backgroundColor, drawnGround(track), `${what}, its knob`);
				if (which === "on")
					expectMark(getComputedStyle(track).backgroundColor, ground, `${what}, its fill`);
			});
		}
		expectEdge(one(".lit", sample), ground, "the segment's mark");
	});

	it("reads a menu's entries in every state, and rings the one with the keyboard", async () => {
		const Menu = AppMenu as Component;
		const Entry = AppMenuItem as Component;
		mount(() =>
			h(Menu, { open: true, x: 20, y: 20, label: "Things" }, () => [
				h(Entry, { keys: "Ctrl+C" }, () => "Copy"),
				h(Entry, { checked: true }, () => "Present"),
				h(Entry, { danger: true }, () => "Delete"),
				h(Entry, { disabled: true }, () => "Off"),
				h(AppSubmenu as Component, { label: "More" }, () => h(Entry, () => "Inside")),
			]),
		);
		await showTheme();
		const entries = [...document.querySelectorAll<HTMLElement>(".app-menu-item")];
		expect(entries).toHaveLength(5);
		for (const entry of entries) {
			const text = entry.textContent?.trim();
			if (entry.matches(":disabled")) {
				expectText(one(".app-menu-item__text", entry), `${text}, off`, GRAPHIC_CONTRAST);
				continue;
			}
			let strongest = "";
			for (const keyboard of [false, true]) {
				const grounds: string[] = [];
				(keyboard ? entry : one(".app-menu")).focus({ focusVisible: true } as FocusOptions);
				await inEachState(entry, (state) => {
					const what = `${text} ${state}, keyboard ${keyboard}`;
					expectReadable(entry, what);
					grounds.push(drawnGround(entry).join());
					if (!keyboard) return;
					const ring = getComputedStyle(entry);
					expect([ring.outlineStyle, ring.outlineWidth], what).toEqual(["solid", "2px"]);
					expectMark(ring.outlineColor, drawnGround(entry), `${what}, its ring`);
				});
				// With the keyboard and hovered it is on the strongest ground: pressed adds nothing.
				if (!keyboard) {
					strongest = grounds[2] ?? "";
					if (isBundled) expect(grounds[1], text).not.toBe(strongest);
				} else expect(grounds, text).toEqual([grounds[0], strongest, strongest]);
			}
		}
		const tick = one('[aria-checked="true"] .app-menu-item__tick svg');
		expect(tick.getBoundingClientRect().width).toBeGreaterThan(8);
		expectMark(getComputedStyle(tick).color, drawnGround(tick), "the tick");
	});

	it("reads the settings' own controls, and their marks", async () => {
		const control = (props: Record<string, unknown>) =>
			h(SettingControl as Component, { labelledBy: "name", ...props });
		mount(() =>
			h("div", { class: "surface-card sample", style: "background: var(--s-ground)" }, [
				...[false, true].flatMap((disabled) => [
					control({ type: "text", modelValue: "typed", disabled }),
					control({ type: "number", modelValue: 3, disabled }),
					control({
						type: "select",
						modelValue: "a",
						options: [{ value: "a", label: "Choice" }],
						disabled,
					}),
				]),
				control({ type: "toggle", modelValue: false }),
				control({ type: "toggle", modelValue: true }),
			]),
		);
		await showTheme();
		const ground = drawnGround(one(".sample"));
		const fields = [
			...document.querySelectorAll<HTMLInputElement>('input:not([role="switch"]), select'),
		];
		expect(fields).toHaveLength(6);
		for (const el of fields) {
			expectText(el, el.className, el.disabled ? GRAPHIC_CONTRAST : TEXT_CONTRAST_AA);
			expectEdge(el, ground, `${el.className}, its edge`);
		}
		const tracks = [...document.querySelectorAll('[role="switch"] + *')];
		expect(tracks).toHaveLength(2);
		for (const track of tracks) expectEdge(track, ground, "the switch's edge");
	});

	it.each([
		["main", true],
		["destructive", false],
	])("reads a confirmation whose action is %s, in every state", async (_, primary) => {
		mount(ConfirmDialog, {
			visible: true,
			title: "Delete",
			message: "Delete this item",
			primary,
			showRemember: true,
		});
		await showTheme();
		const card = one(".confirm-dialog");
		expectReadable(card, "the dialog");
		for (const el of card.querySelectorAll("button, label"))
			await inEachState(el, (state) => expectText(el, `${el.textContent?.trim()} ${state}`));
	});

	it("reads the pairing screen, its field and its error", async () => {
		let answer = (_: Response) => {};
		vi.spyOn(globalThis, "fetch").mockImplementation(
			() =>
				new Promise((done) => {
					answer = done;
				}),
		);
		startHub();
		mount(PairingScreen);
		await showTheme();
		const field = one(".code-input");
		for (const part of [".pairing-logo", ".pairing-title", ".pairing-subtitle"])
			expectReadable(one(part), part);
		expectText(field, "the code's placeholder", undefined, "::placeholder");
		expectText(one(".pairing-btn"), "the button, off", GRAPHIC_CONTRAST);
		const ring = getComputedStyle(field);
		expect([ring.outlineStyle, ring.outlineWidth]).toEqual(["solid", "2px"]);
		expectMark(ring.outlineColor, drawnGround(field.parentElement), "the field's ring");
		await userEvent.type(field, "12345678");
		expectEdge(field, drawnGround(field.parentElement), "the field's edge");
		for (const el of [field, one(".pairing-btn")])
			await inEachState(el, (state) => expectText(el, `${el.className} ${state}`));
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => one(".pairing-btn .spinner"));
		expectText(one(".pairing-btn"), "the button, verifying", GRAPHIC_CONTRAST);
		expectText(field, "the code being verified", GRAPHIC_CONTRAST);
		expectEdge(field, drawnGround(field.parentElement), "its edge");
		answer(new Response(JSON.stringify({ error: "no" }), { status: 401 }));
		await vi.waitFor(() => one('[role="alert"]'));
		expect(document.activeElement, "the field, with the keyboard again").toBe(field);
		expectReadable(one('[role="alert"]'), "the refused code");
		expectMark(
			getComputedStyle(field).borderTopColor,
			drawnGround(field.parentElement),
			"the refused field's edge",
		);
		await userEvent.type(field, "12345678");
		await userEvent.keyboard("{Enter}");
		answer(json({ token: "b".repeat(64) }));
		await vi.waitFor(() => one('[role="status"]'));
		expectReadable(one('[role="status"]'), "the accepted code");
	});

	it("reads the code made to pair a device", async () => {
		let answer = (_: Response) => {};
		vi.spyOn(globalThis, "fetch").mockImplementation(
			() =>
				new Promise((done) => {
					answer = done;
				}),
		);
		mount(() => h("div", { class: "app-float surface-float" }, h(PairingCodeGenerator)));
		await showTheme();
		await userEvent.click(one(".gen-btn"));
		await vi.waitFor(() => one(".gen-btn .spinner"));
		expectText(one(".gen-btn"), "Generating");
		answer(new Response(JSON.stringify({ error: "no" }), { status: 500 }));
		await vi.waitFor(() => one('[role="alert"]'));
		expectReadable(one('[role="alert"]'), "the refusal");
		await userEvent.click(one(".gen-btn"));
		await vi.waitFor(() => one(".gen-btn .spinner"));
		answer(json({ code: "12345678", expires_at: "2099-01-01T00:00:00Z" }));
		await vi.waitFor(() => one(".code-value"));
		expectReadable(one(".code-display"), "the code");
		const copyButton = one(".copy-btn");
		await inEachState(copyButton, (state) => expectText(copyButton, `Copy ${state}`));
		vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		await userEvent.click(copyButton);
		await vi.waitFor(() => one(".copy-btn svg"));
		expectText(copyButton, "Copied");
		expectMark(getComputedStyle(one(".copy-btn svg")).color, drawnGround(copyButton), "its tick");
	});

	/** The window with a tab of two terminals and an empty pane, and a tab of an ended one. */
	async function openWindow(): Promise<void> {
		windowMounted = true;
		await mountWindow({
			hosts: [
				{ id: HOST_A, label: "alpha", type: "local" },
				{ id: HOST_B, label: "beta", type: "ssh", connected: true },
			],
			channels: [
				terminal("T1"),
				terminal("T2"),
				terminal("T3", { status: "dead" }),
				// In no tab: the empty pane offers it back.
				terminal("T9"),
			],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split(
							"horizontal",
							term("T1", "P1"),
							split("vertical", term("T2", "P2"), vacant("V1")),
						),
						activePane: "P1",
					},
					{ id: "TAB2", root: term("T3", "P3") },
				],
			},
		});
		await showTheme();
		await settle();
	}

	it("reads the rows of the list, the tabs, the empty pane and the palette, and their marks, in every state", async () => {
		await openWindow();
		const rows = {
			"a tab": [".tab", ".tab__label"],
			"a listed terminal": [".channel-item", ".channel-item__label"],
			"an empty pane's row": [".picker-row", ".host-pick-row__label"],
			"a palette row": [".palette-item", ".palette-item-label"],
		} as const;
		for (const [what, [selector, name]] of Object.entries(rows)) {
			const inPalette = selector === ".palette-item";
			if (inPalette) await press("P", { ctrl: true, shift: true });
			const grounds: Record<string, string> = {};
			for (const lit of ["", "selected, "]) {
				const row = one(
					`${selector}${lit ? ".surface-row--selected" : ":not(.surface-row--selected)"}:has(${name})`,
				);
				await inEachState(row, async (state) => {
					expectReadable(row, `${what}, ${lit}${state}`, name);
					const ground = drawnGround(row);
					grounds[lit + state] = ground.join();
					if (lit === "") return;
					expect(row.querySelector(".channel-item__pill") !== null, what).toBe(
						selector === ".channel-item",
					);
					const [box, pill] = [row, row.querySelector(".channel-item__pill")].map((el) =>
						el?.getBoundingClientRect(),
					) as [DOMRect, DOMRect | undefined];
					// A pill at the row's side, a line under a tab, or a line around the row.
					const mark: [number, number] =
						pill !== undefined
							? [pill.left + pill.width / 2, pill.top + pill.height / 2]
							: selector === ".tab"
								? [box.left + box.width / 2, box.bottom - 1]
								: [box.left + box.width / 2, box.top];
					await expectDrawnMark(mark, ground, `${what}, its mark ${state}`);
				});
			}
			// The strongest ground tells a press, and a row selected and hovered; washes never add up.
			expect(grounds["selected, hovered"], what).toBe(grounds.pressed);
			expect(grounds["selected, pressed"], what).toBe(grounds.pressed);
			const four = ["at rest", "hovered", "selected, at rest", "pressed"]
				// The palette selects the row under the pointer.
				.filter((state) => !(inPalette && state === "hovered"))
				.map((state) => grounds[state]);
			if (isBundled) expect(new Set(four).size, `${what}, ${four}`).toBe(four.length);
		}
	});

	it("reads the first row of each kind in the palette, and the rows that add a host or take a terminal back, in every state", async () => {
		await openWindow();
		const add = one(".picker-row--add");
		await inEachState(add, (state) => expectReadable(add, `the row that adds a host, ${state}`));
		const back = one(".picker-row:has(.picker-terminal-title)");
		await inEachState(back, (state) =>
			expectReadable(back, `a terminal to take back, ${state}`, ".picker-terminal-title"),
		);
		vi.spyOn(useProfilesStore(), "loadHostProfiles").mockResolvedValue();
		useProfilesStore().hostProfiles = [
			{
				id: "PROFILE",
				name: "PowerShell",
				shell: "pwsh",
				mode: "shell",
				elevated: false,
				supportedOs: "any",
				iconType: "auto",
				sortOrder: 0,
				effectiveSort: 0,
				createdAt: "2026-12-24T00:00:00.000Z",
				updatedAt: "2026-12-24T00:00:00.000Z",
			},
		];
		await press("P", { ctrl: true, shift: true });
		const first = [...document.querySelectorAll<HTMLElement>(".palette-group-label")]
			.map((heading) => heading.nextElementSibling)
			.filter((row): row is HTMLElement => row?.matches(".palette-item") ?? false);
		const texts = first.map((row) => row.textContent ?? "");
		for (const name of ["PowerShell", "alpha", "T1"])
			expect(
				texts.some((text) => text.includes(name)),
				`${name} in ${texts}`,
			).toBe(true);
		for (const row of first)
			await inEachState(row, (state) => {
				expectReadable(row, `${row.textContent?.trim()}, ${state}`);
				// Two texts, one strong and one soft, the same in every state.
				const [strong, soft] = ["--s-text", "--s-soft"].map((name) =>
					themeColour(name, row).join(),
				);
				for (const [selector, colour] of [
					[".palette-item-label", strong],
					[".palette-item-desc", soft],
				] as const) {
					const text = row.querySelector(selector);
					if (text === null) continue;
					const drawn = coloursIn(getComputedStyle(text).color)[0]?.slice(0, 3).join();
					expect(drawn, `${text.textContent}, ${state}`).toBe(colour);
				}
			});
	});

	it("reads what is typed in the palette, its hosts, its hint and its lack of an answer", async () => {
		await openWindow();
		await press("P", { ctrl: true, shift: true });
		const palette = one(".palette-card");
		const input = one(".palette-input");
		expect(document.activeElement, "the field with the keyboard").toBe(input);
		expectRing(one(".palette-search"), drawnGround(palette), "the field's focus");
		expect(textContrast(input, "::placeholder"), "the hint").toBeGreaterThanOrEqual(READABLE);
		await userEvent.fill(input, "@beta");
		await settle(2);
		expectReadable(
			one(".palette-item .host-pick-row", palette),
			"a host in the palette",
			".host-pick-row__label",
		);
		expect(textContrast(input), "the text typed").toBeGreaterThanOrEqual(READABLE);
		await userEvent.fill(input, "nothing has this name");
		await settle(2);
		expectReadable(one(".palette-empty", palette), "no answer");
	});

	it("reads the search bar's text, count, error and hint", async () => {
		mount(
			() =>
				h("div", [
					h(SearchOverlay, {
						isOpen: true,
						query: "abc",
						matchCount: 4,
						currentMatch: 1,
						regexError: "Unterminated group",
						options: { caseSensitive: false, regex: true, wholeWord: false },
						history: [{ query: "before", regex: true }],
						showScopeToggle: true,
						matchPane: "alpha",
					}),
				]),
			undefined,
			undefined,
			{ background: "var(--nt-card)", position: "relative", height: "300px" },
		);
		await showTheme();
		const bar = one(".search-overlay");
		expectReadable(bar, "the search bar");
		const input = one(".search-overlay__input");
		expect(textContrast(input), "the text typed").toBeGreaterThanOrEqual(READABLE);
		expect(textContrast(input, "::placeholder"), "the hint").toBeGreaterThanOrEqual(READABLE);
		input.focus();
		expectRing(input, drawnGround(bar), "the field's focus, over an error");
		for (const said of [".search-overlay__match-count", ".search-overlay__regex-error"])
			expect(textsIn(bar), said).toContain(one(said));
	});

	it("reads the count of unread lines and the build's number", async () => {
		mount(
			() => [h(TitleBar), h(UnreadLinesBar, { lineCount: 12, show: true })],
			undefined,
			undefined,
			{
				background: "var(--nt-ground)",
			},
		);
		await showTheme();
		const build = await vi.waitFor(() => one(".titlebar-build"));
		expectReadable(build, "the build's number");
		expectReadable(one(".unread-lines-text"), "the unread lines");
	});

	it("reads an ended terminal's title, and the bells beside a terminal's", async () => {
		await openWindow();
		useNotificationStore().bellCounts = new Map([
			["T1", 3],
			["T3", 2],
		]);
		await settle(2);
		for (const id of ["T1", "T3"]) {
			const row = one(`.channel-item[data-channel-id="${id}"]`);
			expect(row.querySelector(".channel-item__bell-badge")?.textContent).toMatch(/^[32]$/);
			await inEachState(row, (state) =>
				expectReadable(row, `the terminal ${id}, ${state}`, ".channel-item__label"),
			);
		}
		expect(one('[data-channel-id="T3"]').classList).toContain("channel-item--dead");
		const badge = one(".tab .tab__bell-badge");
		await inEachState(badge, (state) => expectReadable(badge, `a tab's bells, ${state}`));

		// A colour the theme makes transparent is drawn whole, as its text is chosen for.
		await showTheme({ ...theme, ui: { ...theme.ui, sidebar: "#ffffff", badge: "#00000000" } });
		for (const bells of [badge, one(".channel-item__bell-badge")])
			expectReadable(bells, "bells of a transparent colour");
	});

	it("reads the keys shown under the rail and the list, with no line over them", async () => {
		await openWindow();
		await press("F6", { ctrl: true });
		const keys = one(".zone-key-hints");
		expectReadable(keys, "the keys of the zone", "kbd");
		const line = getComputedStyle(one(".key-hint-strip__line")).borderTopColor;
		expect(coloursIn(line)[0]?.[3], line).toBe(0);
	});

	it("reads the files panel's texts on its card", async () => {
		await openWindow();
		focusPane("P1");
		await press("E", { ctrl: true, shift: true });
		await settle();
		expectReadable(one("#files-panel .files-header__host"), "the files panel's host");
	});

	it("reads every message laid over a terminal", async () => {
		windowMounted = true;
		const { hub } = await mountWindow({
			hosts: [
				{ id: HOST_A, label: "alpha", type: "local" },
				{ id: HOST_B, label: "beta", type: "ssh", connected: true },
			],
			channels: [
				terminal("T1"),
				terminal("T2", { attach: "none" }),
				terminal("T3", { status: "dead" }),
				terminal("T4", { hostId: HOST_B }),
			],
			layout: {
				tabs: [
					{
						id: "TAB1",
						root: split(
							"vertical",
							split("horizontal", term("T1", "P1"), term("T2", "P2")),
							split(
								"vertical",
								split("horizontal", term("T3", "P3"), term("T4", "P4")),
								vacant("V1"),
							),
						),
						activePane: "P1",
					},
				],
			},
		});
		await showTheme();
		const reads = async (selector: string) => {
			const message = await vi.waitFor(() => one(selector));
			expectReadable(message, selector);
		};
		await reads('[data-pane-id="P2"] .terminal-loading');
		await reads('[data-pane-id="P3"] .exit-card');
		hub.answersSpawns = false;
		one('[data-pane-id="P3"] .exit-card .app-button--main').click();
		await settle();
		const restart = hub.frames("SPAWN").at(-1);
		hub.hear({
			type: "ERROR",
			code: "HOST_UNREACHABLE",
			message: "alpha cannot be reached",
			hostId: restart?.hostId,
			hostStatus: "disconnected",
			requestId: restart?.requestId,
		});
		await reads('[data-pane-id="P3"] .exit-status:has(.app-button)');
		await reads('[data-pane-id="P3"] .exit-status__text');

		useHostsStore().rememberDisconnectedByUser(HOST_B, true);
		await reads('[data-pane-id="P4"] .detached-banner');

		one(".vacant-pane .picker-row").click();
		await settle();
		const spawn = hub.frames("SPAWN").at(-1);
		hub.hear({
			type: "ERROR",
			code: "SPAWN_FAILED",
			message: "the shell could not start",
			hostId: spawn?.hostId,
			requestId: spawn?.requestId,
		});
		await reads(".terminal-error__box");

		one(".terminal-error__box .app-button").click();
		await settle();
		const again = hub.frames("SPAWN").at(-1);
		expect(again?.requestId).not.toBe(spawn?.requestId);
		hub.hear({
			type: "ERROR",
			code: "AUTH_CANCELLED",
			message: "Authentication cancelled by user",
			hostId: again?.hostId,
			requestId: again?.requestId,
		});
		await reads(".terminal-error--not-connected .terminal-error__box");

		useSessionStore().connected = false;
		await reads('[data-pane-id="P1"] .reconnecting-text');
	});

	it("rings the row the keyboard is on, selected and hovered", async () => {
		await openWindow();
		const listed = one(".channel-item.surface-row--selected");
		await press("ArrowDown", {}, one(".channel-item"));
		listed.focus({ focusVisible: true } as FocusOptions);
		await userEvent.hover(listed);
		const ring = getComputedStyle(listed);
		expect([ring.outlineStyle, ring.outlineWidth]).toEqual(["solid", "2px"]);
		expectMark(ring.outlineColor, drawnGround(listed), "the ring of a listed terminal");
	});

	it("marks the active pane on its card when no colour shows on the ground too", async () => {
		await openWindow();
		await showTheme({
			...theme,
			colors: { ...theme.colors, background: "#a0a0a0" },
			ui: { ...theme.ui, sidebar: "#303030" },
		});
		expectMark(
			getComputedStyle(one('[data-pane-id="P1"] .terminal-pane')).borderTopColor,
			[160, 160, 160],
			"the active pane's line",
		);
	});

	it("marks the active pane, and tells who writes by a dot's shape", async () => {
		await openWindow();
		const pane = one('[data-pane-id="P1"] .terminal-pane');
		expect(pane.classList.contains("terminal-pane--marked")).toBe(true);
		expectMark(
			getComputedStyle(pane).borderTopColor,
			drawnGround(one(".pane-header", pane)),
			"the active pane's line",
		);
		const shapes = [];
		for (const [holder, reserved] of [
			[useAuthStore().clientId, false],
			["another-client", false],
			[null, true],
			[null, false],
		] as const) {
			useWriteLockStore().handleWriteLock("T1", holder, reserved);
			await nextTick();
			const dot = one(".wl-dot", pane);
			const style = getComputedStyle(dot);
			const full = (coloursIn(style.backgroundColor)[0]?.[3] ?? 0) > 0;
			shapes.push([full, style.borderTopStyle, style.width].join(" "));
			expect([style.opacity, style.visibility]).toEqual(["1", "visible"]);
			const box = dot.getBoundingClientRect();
			if (full || holder !== null)
				await expectDrawnMark(
					[box.left + (full ? 5 : 1), box.top + 5],
					drawnGround(dot.parentElement),
					"the dot",
				);
			expectMark(
				full ? style.backgroundColor : style.borderTopColor,
				drawnGround(dot.parentElement),
				`the dot, ${shapes.at(-1)}`,
			);
		}
		expect(shapes).toEqual([
			"true none 10px",
			"false solid 10px",
			"false dashed 10px",
			"false solid 7px",
		]);
	});

	it("reads a host's initials on a tint of its colour, in the rail and in a tab", async () => {
		windowMounted = true;
		const hosts = HOST_COLOURS.map((_, i) => ({
			id: `host-${i}`,
			label: `Host ${i}`,
			type: "ssh" as const,
			connected: true,
		}));
		await mountWindow({
			hosts,
			channels: hosts.map(({ id }, i) => terminal(`T${i}`, { hostId: id })),
			layout: { tabs: hosts.map((_, i) => ({ id: `TAB${i}`, root: term(`T${i}`, `P${i}`) })) },
			ui: { tabs: { hostMarker: "initials" } },
		});
		useHostsStore().hosts = useHostsStore().hosts.map((host, i) => ({
			...host,
			color: HOST_COLOURS[i]!,
		}));
		await showTheme();
		await settle();
		const tints: Record<string, Rgb> = {};
		for (const [i, colour] of HOST_COLOURS.entries()) {
			tints[`rail ${colour}`] = drawnGround(one(`[data-host-id="host-${i}"] .badge`));
			tints[`tab ${colour}`] = drawnGround(
				one(`.tab:has([data-tab-id="TAB${i}"]) .tab__host-initials`),
			);
			const drawn: Array<[string, string, string]> = [
				["in the rail", `[data-host-id="host-${i}"]`, ".badge-initials"],
				["in a tab", `.tab:has([data-tab-id="TAB${i}"])`, ".tab__host-initials"],
			];
			const grounds: string[] = [];
			for (const selected of [false, true]) {
				const shown = selected ? i : (i + 1) % HOST_COLOURS.length;
				one(`[data-tab-id="TAB${shown}"]`).click();
				useHostsStore().selectHost(`host-${shown}`);
				await settle(2);
				expect(one(`[data-tab-id="TAB${i}"]`).ariaSelected).toBe(String(selected));
				expect(one(`[data-host-id="host-${i}"]`).ariaPressed).toBe(String(selected));
				for (const [where, whole, initials] of drawn) {
					await inEachState(one(whole), (state) => {
						if (where === "in the rail") grounds.push(drawnGround(one(`${whole} .badge`)).join());
						const ratio = textContrast(one(`${whole} ${initials}`));
						expect(
							ratio,
							`${colour} ${where}, ${selected ? "selected, " : ""}${state}: ${ratio.toFixed(2)}`,
						).toBeGreaterThanOrEqual(READABLE);
					});
				}
			}
			if (colour !== "#ffff00") continue;
			// At rest, then the one stronger tint however the host is hovered, selected or pressed.
			expect(new Set(grounds.slice(1)).size, grounds.join(" | ")).toBe(1);
			if (isBundled) expect(grounds[1]).not.toBe(grounds[0]);
			if (theme.type !== "dark") continue;
			for (const badge of [
				`[data-host-id="host-${i}"] .badge`,
				`.tab:has([data-tab-id="TAB${i}"]) .tab__host-initials`,
			]) {
				const tint = drawnGround(one(badge));
				expect(tint, badge).not.toEqual([255, 255, 0]);
				expect(tint, badge).not.toEqual(drawnGround(one(".host-rail")));
			}
		}
		// Each host keeps its own colour in its tint.
		for (const place of isBundled ? ["rail", "tab"] : []) {
			const three = ["#0000ff", "#ffff00", "#808080"].map((c) => String(tints[`${place} ${c}`]));
			expect(new Set(three).size, place).toBe(3);
		}
	});

	it("reads the name of a group, and its count, while it is dragged", async () => {
		await openWindow();
		useChannelsStore().groups = [
			{
				id: "G",
				hostId: HOST_A,
				name: "Servers",
				sortOrder: 0,
				collapsed: false,
				createdAt: "2026-12-24T00:00:00.000Z",
			},
		];
		await settle();
		const zone = one(".group-drag-zone");
		zone.dispatchEvent(
			new DragEvent("dragstart", { bubbles: true, dataTransfer: new DataTransfer() }),
		);
		await settle();
		expectReadable(zone, "a group dragged", ".group-header__name", ".group-header__count");
		zone.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
	});

	it("rings the field a tab or a listed terminal is renamed in", async () => {
		await openWindow();
		for (const [name, field] of [
			[".tab__label", ".tab-rename-input"],
			[".channel-item__label", ".channel-rename-input"],
		] as const) {
			await userEvent.dblClick(one(name));
			const input = await vi.waitFor(() => one(field));
			expect(document.activeElement, field).toBe(input);
			const { borderWidth, borderStyle, borderColor } = getComputedStyle(input);
			// One value each: the four sides are alike.
			expect([borderWidth, borderStyle], field).toEqual(["1px", "solid"]);
			expectMark(borderColor, drawnGround(input.parentElement), field);
			await userEvent.keyboard("{Escape}");
		}
	});

	it("marks the host selected, in one column and in a grid", async () => {
		for (const columns of [1, 3]) {
			mount(
				HostRail,
				{ recordingCount: 0, columns },
				() => {
					const hostsStore = useHostsStore();
					hostsStore.hosts = ["a", "b"].map(
						(id) =>
							({
								id,
								type: "ssh",
								label: id,
								iconType: "auto",
								trustRemoteHints: "ask",
								sortOrder: 0,
								os: null,
								arch: null,
								createdAt: "2026-12-24T00:00:00.000Z",
								updatedAt: "2026-12-24T00:00:00.000Z",
							}) satisfies Host,
					);
					vi.spyOn(hostsStore, "fetchHosts").mockResolvedValue();
					hostsStore.selectHost("a");
				},
				{ background: "var(--nt-ground)" },
			);
			await showTheme();
			const host = one(".badge-wrapper.selected");
			await inEachState(host, async (state) => {
				const [badge, pill] = [one(".badge", host), host.querySelector(".selection-pill")].map(
					(el) => el?.getBoundingClientRect(),
				) as [DOMRect, DOMRect | undefined];
				// The pill at the rail's edge, or the ring, past a gap of 2 px round the badge.
				expect(pill === undefined).toBe(columns === 3);
				const x = pill === undefined ? badge.left - 3 : pill.left + pill.width / 2;
				await expectDrawnMark(
					[x, badge.top + badge.height / 2],
					drawnGround(host),
					`${columns} columns, ${state}`,
				);
			});
		}
	});
});
