<template>
	<!-- The files panel (#836): Files on top, the attached terminal's host in its colours;
	     Transfers below, the window's, neutral. A landmark of its own, and an F6 zone. -->
	<aside
		:id="FILES_PANEL_ID"
		ref="panelEl"
		class="files-panel surface-card"
		:class="[
			`files-panel--${form}`,
			`files-panel--${side}`,
			{ 'app-card': form !== 'sheet' || maximized },
			{ 'files-panel--follows': filesPanel.followsWriter, 'files-panel--maximized': maximized },
		]"
		:style="panelStyle"
		:aria-label="hostLabel === '' ? t(copy.files) : t(copy.hostFiles, { host: hostLabel })"
		data-focus-zone="files"
	>
		<!-- Said once: a retarget to another host, following turned on or off. -->
		<div class="files-announce" role="status" aria-live="polite">{{ announcement }}</div>

		<section
			class="files-part"
			:class="{ 'files-part--retarget': highlight }"
			:style="borderStyle"
			data-files-part="files"
			role="region"
			:aria-label="t(copy.files)"
		>
			<header class="files-header">
				<HostBadge v-if="host" :host="host" :size="22" :status="hostStatus" />
				<div class="files-header__names">
					<span class="files-header__host">{{ hostLabel === "" ? t(copy.files) : hostLabel }}</span>
					<!-- A reader shows the writer's panel, floating, until it makes it its own (#838). -->
					<span v-if="filesPanel.followsWriter" class="files-header__owner">{{ t(copy.writerPanel) }}</span>
					<span v-else-if="title !== ''" class="files-header__title">{{ title }}</span>
				</div>
				<div class="files-header__actions">
					<AppButton
						v-if="filesPanel.followsWriter"
						kind="quiet"
						size="small"
						:title="t(copy.dockTitle)"
						@click="filesPanel.dockHere()"
					>
						{{ t(copy.dock) }}
					</AppButton>
					<AppButton
						v-if="filesPanel.pinned && !attachedOnScreen"
						kind="quiet"
						size="small"
						@click="emit('show-terminal')"
					>
						{{ t(copy.showTerminal) }}
					</AppButton>
					<AppButton
						kind="quiet"
						size="small"
						icon
						:aria-pressed="filesPanel.pinned"
						:disabled="channelId === null"
						:label="t(copy.pin)"
						:title="t(filesPanel.pinned ? copy.pinned : copy.pin)"
						@click="filesPanel.togglePin()"
					>
						<FilesIcon name="pin" />
					</AppButton>
					<!-- A sheet already fills the tab: only a panel that docks or floats can maximize. -->
					<AppButton
						v-if="form !== 'sheet' || maximized"
						kind="quiet"
						size="small"
						icon
						:label="t(maximized ? copy.restore : copy.maximize)"
						:title="t(maximized ? copy.restoreKey : copy.fillTab)"
						@click="emit('toggle-maximize')"
					>
						<FilesIcon :name="maximized ? 'restore' : 'maximize'" />
					</AppButton>
					<AppButton
						kind="quiet"
						size="small"
						icon
						:label="t(copy.close)"
						:title="shortcutLabel('files.toggle') ? t(copy.closeKey, { shortcut: shortcutLabel('files.toggle') }) : t(copy.close)"
						@click="emit('close')"
					>
						<FilesIcon name="close" />
					</AppButton>
				</div>
			</header>
			<EnvironmentBanner
				v-if="bannerText"
				:text="bannerText"
				:bg-color="visualProfile.banner.bgColor"
				:text-color="visualProfile.banner.textColor"
			/>
			<template v-if="channelId !== null">
				<FilesBrowser
					:key="channelId"
					:channel-id="channelId"
					:host-id="hostId"
					:host-label="hostLabel"
					:host-os="host?.os ?? null"
					:writer="writer"
					:follow-by-default="resolvedProfile.transferFollowCwd !== false"
					:show-hidden="showHidden"
					:sftp-unavailable="sftpUnavailable"
					:agent-updatable="agentUpdatable"
					:shell="shell"
					:tint="tintStyle"
					@announce="announce"
				/>
				<FilesOptions
					:host-id="hostId"
					:channel-id="channelId"
					:host-label="hostLabel"
					:verify-applies="sftpUnavailable"
					:verify-reason="verifyReason"
				/>
			</template>
			<p v-else class="files-empty">{{ t(copy.noTerminal) }}</p>
		</section>

		<!-- The split: Transfers takes at most 70 % of the panel. Arrows move it when focused,
		     a double click puts it back. -->
		<div
			v-if="!filesPanel.transfersCollapsed"
			class="files-split"
			role="separator"
			aria-orientation="horizontal"
			:aria-label="t(copy.resize)"
			tabindex="0"
			:aria-valuenow="Math.round(filesPanel.transfersShare * 100)"
			:aria-valuemin="Math.round(TRANSFERS_SHARE_MIN * 100)"
			:aria-valuemax="Math.round(TRANSFERS_SHARE_MAX * 100)"
			:aria-valuetext="t(copy.share, { share: formattedShare })"
			@pointerdown="onSplitDown"
			@keydown="onSplitKey"
			@dblclick="filesPanel.resetTransfersShare()"
		/>
		<section
			class="files-transfers"
			:class="{ 'files-transfers--collapsed': filesPanel.transfersCollapsed }"
			:style="transfersStyle"
			data-files-part="transfers"
			role="region"
			:aria-label="t(copy.transfers)"
		>
			<TransfersPart :focused-channel-id="filesPanel.focusedChannelId" />
		</section>
	</aside>
</template>

<script setup lang="ts">
import { DEFAULT_CHANNEL_NAME } from "@lasterm/shared";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { useResolvedProfile } from "../../composables/useResolvedProfile.js";
import { useVisualProfile } from "../../composables/useVisualProfile.js";
import { filesPanelMessages as copy } from "../../i18n/files-panel-messages.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { useChannelsStore } from "../../stores/channels.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import { shortcutLabel } from "../../utils/app-shortcuts.js";
import type { PaneBox } from "../../composables/usePaneBox.js";
import {
	FILES_PANEL_ID,
	type FilesPanelForm,
	TRANSFERS_SHARE_MAX,
	TRANSFERS_SHARE_MIN,
} from "../../utils/files-panel.js";
import AppButton from "../AppButton.vue";
import EnvironmentBanner from "../EnvironmentBanner.vue";
import HostBadge from "../HostBadge.vue";
import FilesBrowser from "./FilesBrowser.vue";
import FilesIcon from "./FilesIcon.vue";
import FilesOptions from "./FilesOptions.vue";
import TransfersPart from "./TransfersPart.vue";

const props = defineProps<{
	form: FilesPanelForm;
	side: "left" | "right";
	/** Its width, docked or floating; a sheet takes the terminal area's. */
	width: number;
	/** The terminal it is attached to is in the tab shown. */
	attachedOnScreen: boolean;
	/** It fills the tab over the panes (#1208): drawn as a sheet, with its restore button. */
	maximized?: boolean;
	/**
	 * Floating, the pane it floats over, below its header: the writer's panel a reader follows
	 * covers that terminal's pane and no other (#838). Absent, it floats over the right of the
	 * pane area.
	 */
	over?: PaneBox | null;
}>();

const emit = defineEmits<{
	(e: "close"): void;
	/** The maximize button, or the restore one while it fills the tab. */
	(e: "toggle-maximize"): void;
	/** Show the tab of the terminal the panel is pinned to. */
	(e: "show-terminal"): void;
}>();

const filesPanel = useFilesPanelStore();
const channelsStore = useChannelsStore();
const hostsStore = useHostsStore();
const configStore = useConfigStore();
const writeLockStore = useWriteLockStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const percentFormat = computed(() => new Intl.NumberFormat(language.formatLocale, { style: "percent" }));
const formattedShare = computed(() => percentFormat.value.format(filesPanel.transfersShare));

const channelId = computed(() => filesPanel.attachedChannelId);
const hostId = computed(() =>
	channelId.value === null ? null : (channelsStore.channelHostMap.get(channelId.value) ?? null),
);
const host = computed(() => hostsStore.hosts.find((candidate) => candidate.id === hostId.value));
const hostLabel = computed(() => host.value?.label ?? "");
const hostStatus = computed(() => (hostId.value === null ? null : hostsStore.getHostStatus(hostId.value)));
const channel = computed(() => channelsStore.channels.find((candidate) => candidate.id === channelId.value));
const title = computed(() => {
	if (channelId.value === null) return "";
	return (
		channel.value?.displayTitle ??
		channelsStore.channelIndex.get(channelId.value)?.displayTitle ??
		DEFAULT_CHANNEL_NAME
	);
});
const shell = computed(
	() => channel.value?.processTitle ?? channel.value?.shell ?? host.value?.discoveredDefaultShell,
);
const writer = computed(() => channelId.value !== null && writeLockStore.isWriter(channelId.value));
const showHidden = computed(() => configStore.uiConfig.transfer?.showHidden === true);
const sftpUnavailable = computed(
	() =>
		hostId.value !== null && host.value?.type !== "local" && hostsStore.isSftpUnavailable(hostId.value),
);
const agentUpdatable = computed(
	() =>
		hostId.value !== null &&
		host.value?.type === "ssh" &&
		hostsStore.getOutdatedAgent(hostId.value) !== null,
);
const verifyReason = computed(() =>
	t(host.value?.type === "local" ? copy.verifyLocal : copy.verifySftp),
);

const { profile: resolvedProfile } = useResolvedProfile(hostId, channelId);

// The host's identity on the Files part only: banner, border on its outer edges, tint over the
// list. Transfers is the window's, and wears none of it.
const groupName = computed(() => (host.value ? hostsStore.getHostGroupName(host.value) : null));
const { profile: visualProfile, bannerText, borderStyle, tintStyle } = useVisualProfile(host, groupName);

// ─── Saying it, once ─────────────────────────────────────────────────────────

const announcement = ref("");

function announce(text: string): void {
	// Emptied first, so that the same words said again are heard again.
	announcement.value = "";
	void nextTick(() => {
		announcement.value = text;
	});
}

// A focus move to a pane on another host moves the panel there: its header shows it for a moment
// (an accent ring, none under reduced motion), and a screen reader hears it once.
const highlight = ref(false);
let highlightTimer: ReturnType<typeof setTimeout> | null = null;

watch(hostId, (now, before) => {
	if (now === null || before === null || before === undefined || now === before) return;
	highlight.value = false;
	if (highlightTimer !== null) clearTimeout(highlightTimer);
	void nextTick(() => {
		highlight.value = true;
		highlightTimer = setTimeout(() => {
			highlight.value = false;
		}, 600);
	});
	announce(t(copy.hostFiles, { host: hostLabel.value }));
});

onUnmounted(() => {
	if (highlightTimer !== null) clearTimeout(highlightTimer);
	stopDrag();
});

// ─── Size, and the split ─────────────────────────────────────────────────────

const panelEl = ref<HTMLElement | null>(null);

const panelStyle = computed(() => {
	if (props.form === "sheet") return {};
	const over = props.over;
	if (props.form !== "overlay" || over === null || over === undefined) {
		return { width: `${props.width}px` };
	}
	// Over its pane, on the side the panel opens on, no wider than the pane.
	return {
		width: `${Math.min(props.width, over.width)}px`,
		top: `${over.top}px`,
		bottom: `${over.bottom}px`,
		...(props.side === "right" ? { right: `${over.right}px` } : { left: `${over.left}px` }),
	};
});
const transfersStyle = computed(() =>
	filesPanel.transfersCollapsed ? {} : { flexBasis: `${filesPanel.transfersShare * 100}%` },
);

const SPLIT_STEP = 0.05;

function onSplitKey(event: KeyboardEvent): void {
	const share = filesPanel.transfersShare;
	const to =
		event.key === "ArrowUp"
			? share + SPLIT_STEP
			: event.key === "ArrowDown"
				? share - SPLIT_STEP
				: event.key === "Home"
					? TRANSFERS_SHARE_MIN
					: event.key === "End"
						? TRANSFERS_SHARE_MAX
						: null;
	if (to === null) return;
	event.preventDefault();
	filesPanel.setTransfersShare(to);
}

let dragging = false;

function onSplitMove(event: PointerEvent): void {
	const rect = panelEl.value?.getBoundingClientRect();
	if (!dragging || rect === undefined || rect.height <= 0) return;
	filesPanel.setTransfersShare((rect.bottom - event.clientY) / rect.height);
}

function stopDrag(): void {
	dragging = false;
	document.removeEventListener("pointermove", onSplitMove);
	document.removeEventListener("pointerup", stopDrag);
	document.body.style.userSelect = "";
}

function onSplitDown(event: PointerEvent): void {
	event.preventDefault();
	dragging = true;
	document.addEventListener("pointermove", onSplitMove);
	document.addEventListener("pointerup", stopDrag);
	document.body.style.userSelect = "none";
}
</script>

<style scoped>
/* A card, at the terminal list's opacity, so the panel follows it under Mica, Acrylic, a
   see-through window or a wallpaper. Floating, it is opaque. */
.files-panel {
	position: relative;
	display: flex;
	flex-direction: column;
	min-height: 0;
	flex-shrink: 0;
	background: rgba(var(--nt-card-rgb), var(--nt-sidebar-alpha));
	--nt-sidebar-text: var(--nt-card-text);
	color: var(--s-text);
	font-size: 12px;
	overflow: hidden;
	z-index: 5;
}

/* The ground outside its corners stays inside its own box. */
.files-panel--docked {
	clip-path: inset(0);
}

/* Floating over the right of the pane area, below the pane header, so that its folder button
   and lock stay in view: no room taken, no terminal resized. The writer's panel a reader follows
   floats the same way over its own terminal's pane, which App.vue measures (#838). */
.files-panel--overlay {
	position: absolute;
	/* A card's line and a pane's header. */
	top: 29px;
	bottom: 0;
	background: var(--nt-card);
	box-shadow: var(--nt-shadow);
	z-index: 30;
}

.files-panel--overlay.files-panel--right {
	right: 0;
}

.files-panel--overlay.files-panel--left {
	left: 0;
}

/* The whole terminal area: a phone's width, or a panel made to fill it, which stays a card. */
.files-panel--sheet {
	position: absolute;
	inset: 0;
	width: auto;
	background: var(--nt-card);
	z-index: 30;
}

.files-panel--maximized {
	box-shadow: var(--nt-shadow);
}

/* The system's colours leave a pressed button its shape alone, which is that of any other. */
@media (forced-colors: active) {
	.files-header .files-header__actions :deep(.app-button[aria-pressed="true"]) {
		forced-color-adjust: none;
		background: Highlight;
		border-color: Highlight;
		color: HighlightText;
		outline-color: CanvasText;
	}
}

.files-announce {
	position: absolute;
	width: 1px;
	height: 1px;
	overflow: hidden;
	clip-path: inset(50%);
	white-space: nowrap;
}

.files-part {
	position: relative;
	display: flex;
	flex-direction: column;
	flex: 1 1 0;
	min-height: 0;
}

/* An option asks its scope: until it is answered, Files asks for the height of its header and its
   options, which Transfers gives up in a low panel. The list keeps the part the options leave. */
.files-part:has(.files-scope) {
	flex: 1 1 auto;
}

.files-part:has(.files-scope) > .files-browser {
	flex-basis: 0;
	overflow: hidden;
}

/* A retarget to another host: an accent ring that fades out. */
.files-part--retarget .files-header {
	animation: files-retarget 600ms ease-out;
}

@keyframes files-retarget {
	from {
		box-shadow: inset 0 0 0 2px var(--s-mark);
	}
	to {
		box-shadow: inset 0 0 0 2px transparent;
	}
}

@media (prefers-reduced-motion: reduce) {
	.files-part--retarget .files-header {
		animation: none;
	}
}

.files-header {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 2px 8px;
	flex-shrink: 0;
	min-height: 40px;
	padding: 4px 6px 2px 12px;
}

.files-header__names {
	flex: 1 1 90px;
	min-width: 0;
	line-height: 1.3;
}

.files-header__host,
.files-header__title,
.files-header__owner {
	display: block;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.files-header__host {
	font-size: 13px;
	font-weight: 600;
}

.files-header__title {
	font-size: 11px;
	color: var(--s-soft);
}

/* Whose panel it is, when a reader follows the writer's. */
.files-header__owner {
	font-size: 11px;
	font-weight: 600;
}

.files-header__actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 2px;
	margin-left: auto;
}

.files-empty {
	margin: 0;
	padding: 16px 12px;
	color: var(--s-soft);
	font-size: 12px;
}

.files-split {
	flex-shrink: 0;
	height: 6px;
	margin: -2px 0;
	position: relative;
	z-index: 2;
	cursor: row-resize;
	background: transparent;
}

.files-split::after {
	content: "";
	position: absolute;
	left: 50%;
	top: 2px;
	width: 32px;
	height: 2px;
	margin-left: -16px;
	border-radius: 1px;
	background: var(--s-edge);
}

.files-split:hover,
.files-split:active {
	background: var(--s-selected);
}

.files-split:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
}

.files-transfers {
	display: flex;
	flex-direction: column;
	flex: 0 0 auto;
	min-height: 0;
	border-top: 1px solid var(--s-line);
}

.files-transfers--collapsed {
	flex: 0 0 auto;
}

.files-part:has(.files-scope) ~ .files-transfers:not(.files-transfers--collapsed) {
	flex-shrink: 1;
}
</style>
