<template>
	<!-- Transfers (#836, #837, #840): every upload of the window and every download of this
	     computer, whatever host the Files part above is on. Neutral: no banner, no border, no tint, a host on each
	     group and each row. -->
	<div class="transfers surface-card">
		<h3 class="transfers__heading">
			<button
				type="button"
				class="surface-row transfers__toggle"
				:aria-expanded="!collapsed"
				:aria-controls="bodyId"
				data-files-entry
				@click="filesPanel.setTransfersCollapsed(!collapsed)"
			>
				<FilesIcon :name="collapsed ? 'chevron-right' : 'chevron-down'" />
				<span class="transfers__title">{{ t(copy.heading) }}</span>
				<span class="transfers__count" :class="{ 'transfers__count--warn': count.warn }">
					· {{ count.text }}
				</span>
			</button>
		</h3>
		<!-- The desktop holds a quit, or a restart, until these uploads end (#863): said here
		     whether or not Transfers is collapsed, with its Cancel. -->
		<p v-if="quitLine !== null" class="transfers__quit" role="status">
			<span>{{ quitLine }}</span>
			<AppButton kind="quiet" size="small" @click="transfers.cancelQuitWhenFinished()">{{ t(dialogActions.cancel) }}</AppButton>
		</p>
		<div
			v-if="!collapsed"
			:id="bodyId"
			ref="body"
			class="transfers__body"
			data-transfers-list
			@pointerenter="pointerInside = true"
			@pointerleave="pointerInside = false"
			@focusin="keyboardInside = true"
			@focusout="onFocusOut"
		>
			<InterruptedUploads :may-control="mayControl" />
			<div v-if="rows.length > 0" class="transfers__tools">
				<div class="app-segments" role="radiogroup" :aria-label="t(copy.filter)">
					<label v-for="option in FILTERS" :key="option">
						<input
							type="radio"
							:name="filterName"
							:value="option"
							:checked="transfers.filter === option"
							@change="transfers.setFilter(option)"
						/>
						{{ t(copy[option]) }}
					</label>
				</div>
				<AppButton v-if="finished > 0" kind="quiet" size="small" @click="clearFinished">
					{{ t(copy.clear) }}
				</AppButton>
			</div>
			<p v-if="groups.length === 0 && (rows.length > 0 || !someInterrupted)" class="transfers__empty">
				{{ t(rows.length === 0 ? copy.empty : copy.emptyTerminal) }}
			</p>
			<ul v-else class="transfers__groups">
				<li v-for="group in groups" :key="group.hostId" class="transfers__group">
					<button
						type="button"
						class="surface-row transfers__host"
						:class="{ 'transfers__host--warn': !expanded(group) && summaryOf(group).warn }"
						:aria-expanded="expanded(group)"
						@click="toggleGroup(group)"
					>
						<FilesIcon :name="expanded(group) ? 'chevron-down' : 'chevron-right'" />
						<HostBadge v-if="hostOf(group.hostId)" :host="hostOf(group.hostId)!" :size="16" />
						<span class="transfers__host-name">
							{{ expanded(group) ? labelOf(group) : summaryOf(group).text }}
						</span>
						<span
							v-if="expanded(group) && group.terminals.length === 1 && !terminalGone(group.terminals[0]!)"
							class="transfers__host-terminal"
						>
							{{ titleOf(group.terminals[0]!.channelId) }}
						</span>
						<span v-if="group.focused" class="transfers__this">{{ t(copy.focused) }}</span>
					</button>
					<div v-if="expanded(group)" class="transfers__terminals">
						<div v-for="terminal in group.terminals" :key="terminal.channelId" class="transfers__terminal">
							<p
								v-if="!terminalGone(terminal) && (group.terminals.length > 1 || transfers.originOf(terminal) !== 'shown')"
								class="transfers__terminal-name"
							>
								<span v-if="group.terminals.length > 1">{{ titleOf(terminal.channelId) }}</span>
								<span v-if="transfers.originOf(terminal) !== 'shown'" class="transfers__origin">
									{{ t(transfers.originOf(terminal) === 'pane closed' ? copy.paneClosed : copy.terminalEnded) }}
								</span>
							</p>
							<template v-for="row in terminal.uploads" :key="row.id">
								<TransferDownload
									v-if="isDownload(row)"
									:row="row"
									:host-label="downloads.hostLabelOf(row)"
									:data-transfer-id="row.id"
									:data-transfer-channel="row.channelId"
								/>
								<TransferUpload
									v-else
									:upload="row"
									:host-label="hostLabel(row.hostId)"
									:may-control="mayControl(row)"
									:data-transfer-channel="row.channelId"
								/>
							</template>
						</div>
					</div>
				</li>
			</ul>
		</div>
	</div>
</template>

<script setup lang="ts">
import type { Host } from "@lasterm/shared";
import { DEFAULT_CHANNEL_NAME } from "@lasterm/shared";
import { computed, nextTick, ref, shallowRef, useId, useTemplateRef, watch } from "vue";
import { useKeptFocus } from "../../composables/useKeptFocus.js";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { interruptedUploadMessages } from "../../i18n/interrupted-upload-messages.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferListMessages as copy } from "../../i18n/transfer-list-messages.js";
import { useAuthStore } from "../../stores/auth.js";
import { useChannelsStore } from "../../stores/channels.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import { isDownloadOver } from "../../utils/downloads-view.js";
import {
	afterFocusMove,
	filterGroups,
	groupSummary,
	groupUploads,
	type HostGroup,
	inOrder,
	isDownload,
	isExpanded,
	isOver,
	quitPendingText,
	stableOrder,
	type TerminalGroup,
	type TransferRow,
	type TransfersFilter,
	transfersCount,
	type UploadView,
} from "../../utils/transfers-view.js";
import { dropRole } from "../../utils/upload-drop.js";
import AppButton from "../AppButton.vue";
import HostBadge from "../HostBadge.vue";
import FilesIcon from "./FilesIcon.vue";
import InterruptedUploads from "./InterruptedUploads.vue";
import TransferDownload from "./TransferDownload.vue";
import TransferUpload from "./TransferUpload.vue";

const props = defineProps<{
	/** The focused terminal, whose group comes first and expanded. */
	focusedChannelId: string | null;
}>();

const FILTERS: readonly TransfersFilter[] = ["all", "terminal"];

const filesPanel = useFilesPanelStore();
const transfers = useTransfersStore();
const downloads = useDownloadsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => message(language.locale, key);
const hostsStore = useHostsStore();
const channelsStore = useChannelsStore();
const writeLockStore = useWriteLockStore();
const authStore = useAuthStore();
const bodyId = useId();
const filterName = useId();

const collapsed = computed(() => filesPanel.transfersCollapsed);
// The interrupted ones have their own block above the groups (#837).
const everything = computed<TransferRow[]>(() => [...transfers.uploads, ...downloads.rows]);
const rows = computed(() =>
	everything.value.filter((row) =>
		isDownload(row) ? row.download.status !== "interrupted" : row.state !== "interrupted",
	),
);
const someInterrupted = computed(
	() => transfers.interrupted.length > 0 || downloads.interrupted.length > 0,
);
// Collapsed, the header still counts what runs, fails and waits for a resume; a failure turns it
// to the warning style and does not expand it.
const count = computed(() => transfersCount(everything.value, language));
const quitLine = computed(() => quitPendingText(transfers.quitPending, language.locale));
const finished = computed(
	() => rows.value.filter((row) => (isDownload(row) ? isDownloadOver(row) : isOver(row))).length,
);

function clearFinished(): void {
	transfers.dismissFinished();
	downloads.dismissFinished();
}

// ─── The focus, and rows that never move under the pointer or the keyboard ──

const pointerInside = ref(false);
const keyboardInside = ref(false);
const inside = computed(() => pointerInside.value || keyboardInside.value);

/** The focus the list is laid out for: the focused terminal, held while someone is in the list. */
const shownFocus = ref<string | null>(props.focusedChannelId);
/** Groups expanded or collapsed by hand, by host. */
const byHand = ref<Map<string, boolean>>(new Map());

function applyFocus(channelId: string | null): void {
	if (channelId === shownFocus.value) return;
	// Moving the focus re-orders and re-expands; it removes nothing and stops nothing.
	byHand.value = afterFocusMove(byHand.value);
	shownFocus.value = channelId;
}

watch(
	() => props.focusedChannelId,
	(channelId) => {
		if (!inside.value) applyFocus(channelId);
	},
);

/** The order shown when someone came into the list: kept while they are in it. */
const frozen = shallowRef<{ groups: string[]; uploads: Map<string, string[]> } | null>(null);

const natural = computed(() =>
	filterGroups(groupUploads(rows.value, shownFocus.value), transfers.filter, shownFocus.value),
);

const groups = computed<HostGroup[]>(() => {
	const next = natural.value;
	const held = frozen.value;
	if (held === null) return next;
	const ordered = inOrder(next, stableOrder(next.map((g) => g.hostId), held.groups), (g) => g.hostId);
	return ordered.map((group) => ({
		...group,
		terminals: group.terminals.map((terminal) => {
			const key = `${group.hostId}:${terminal.channelId}`;
			const order = stableOrder(
				terminal.uploads.map((u) => u.id),
				held.uploads.get(key) ?? null,
			);
			return { ...terminal, uploads: inOrder(terminal.uploads, order, (u) => u.id) };
		}),
	}));
});

watch(inside, (now) => {
	if (now) {
		frozen.value = {
			groups: groups.value.map((g) => g.hostId),
			uploads: new Map(
				groups.value.flatMap((g) =>
					g.terminals.map((t) => [`${g.hostId}:${t.channelId}`, t.uploads.map((u) => u.id)] as const),
				),
			),
		};
	} else {
		frozen.value = null;
		applyFocus(props.focusedChannelId);
	}
});

function onFocusOut(event: FocusEvent): void {
	const to = event.relatedTarget as Node | null;
	const body = event.currentTarget as HTMLElement | null;
	if (to !== null && body?.contains(to)) return;
	keyboardInside.value = false;
}

function expanded(group: HostGroup): boolean {
	return isExpanded(group, byHand.value);
}

function toggleGroup(group: HostGroup): void {
	const next = new Map(byHand.value);
	next.set(group.hostId, !expanded(group));
	byHand.value = next;
}

const body = useTemplateRef<HTMLElement>("body");
// Answering, dismissing or resuming takes the pressed button away.
useKeptFocus(body);

// The chip of a pane, or a toast's Show: that terminal's transfers in sight, whatever the filter,
// in a list the request may have just opened.
watch(
	() => transfers.expandRequest,
	async (request) => {
		if (request === null) return;
		const { channelId, rowId } = request;
		transfers.expandRequest = null;
		const hostId = rows.value.find((row) => row.channelId === channelId)?.hostId;
		if (hostId !== undefined) {
			if (transfers.filter === "terminal" && channelId !== shownFocus.value)
				transfers.setFilter("all");
			const next = new Map(byHand.value);
			next.set(hostId, true);
			byHand.value = next;
		}
		// An interrupted one is in the block above, which Not now folded.
		if (downloads.interrupted.some((row) => row.id === rowId)) transfers.showInterrupted();
		await nextTick();
		const row =
			rowId === null
				? null
				: body.value?.querySelector<HTMLElement>(`[data-transfer-id="${CSS.escape(rowId)}"]`);
		(row ?? body.value?.querySelector(`[data-transfer-channel="${CSS.escape(channelId)}"]`))?.scrollIntoView(
			{ block: "nearest" },
		);
		// The keyboard goes with it, on the row: on its first button, a held Enter would press that.
		if (row) {
			row.tabIndex = -1;
			row.focus({ preventScroll: true });
		}
	},
	{ immediate: true },
);

// ─── Names ───────────────────────────────────────────────────────────────────

function hostOf(hostId: string): Host | undefined {
	return hostsStore.hosts.find((host) => host.id === hostId);
}

function hostLabel(hostId: string): string {
	return hostOf(hostId)?.label ?? t(interruptedUploadMessages.unknownHost);
}

/** A host removed from Lasterm keeps the name its downloads knew it by. */
function labelOf(group: HostGroup): string {
	const known = group.terminals.flatMap((terminal) => terminal.uploads).find(isDownload);
	return known === undefined ? hostLabel(group.hostId) : downloads.hostLabelOf(known);
}

/** A download outlives its terminal, across a restart too: it is then listed under its host. */
function terminalGone(terminal: TerminalGroup): boolean {
	return (
		terminal.uploads.every(isDownload) &&
		channelsStore.statusOf(terminal.channelId) === undefined &&
		!channelsStore.channelIndex.has(terminal.channelId)
	);
}

function summaryOf(group: HostGroup): { text: string; warn: boolean } {
	return groupSummary(
		labelOf(group),
		group.terminals.flatMap((terminal) => terminal.uploads),
		language,
	);
}

function titleOf(channelId: string): string {
	return (
		channelsStore.channels.find((channel) => channel.id === channelId)?.displayTitle ??
		channelsStore.channelIndex.get(channelId)?.displayTitle ??
		DEFAULT_CHANNEL_NAME
	);
}

/**
 * Retry, Cancel and the conflicts' answers: for a window that may type into the terminal, or,
 * once the terminal ended, for the device that started the upload. Readers see the rows only.
 */
function mayControl(upload: UploadView): boolean {
	// The device that started it, once its terminal ended: the hub says which (#837).
	if (transfers.originOf(upload) === "terminal ended") return upload.fromThisDevice !== false;
	const holder = writeLockStore.locks.get(upload.channelId)?.holder;
	return dropRole(holder, authStore.clientId) !== "reader";
}
</script>

<style scoped>
.transfers {
	display: flex;
	flex-direction: column;
	min-height: 0;
	height: 100%;
	color: var(--s-text);
}

.transfers__heading {
	margin: 0;
	flex-shrink: 0;
}

.transfers__toggle,
.transfers__host {
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
	min-height: 28px;
	border: none;
	font: inherit;
	font-size: 12px;
	font-weight: 600;
	text-align: left;
	cursor: pointer;
}

.transfers__toggle {
	padding: 6px 10px;
}

.transfers__title,
.transfers__host-name {
	color: var(--s-text);
}

.transfers__count {
	font-weight: 400;
	color: var(--s-soft);
}

.transfers__count--warn {
	color: var(--s-warning);
	font-weight: 600;
}

.transfers__quit {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 4px;
	flex-shrink: 0;
	margin: 0 10px 6px;
	font-size: 12px;
	font-weight: 600;
}

.transfers__body {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	padding: 0 10px 8px;
}

.transfers__tools {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 6px 8px;
	padding: 2px 0 6px;
}

.transfers__empty {
	margin: 0;
	font-size: 12px;
	line-height: 1.4;
	color: var(--s-soft);
}

.transfers__groups {
	margin: 0;
	padding: 0;
	list-style: none;
}

.transfers__group + .transfers__group {
	margin-top: 4px;
}

.transfers__host {
	padding: 4px 6px;
	border-radius: 6px;
}

.transfers__host--warn .transfers__host-name {
	color: var(--s-warning);
}

.transfers__host-name,
.transfers__host-terminal {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

/* It has the room the host's name leaves, and gives way first (#1482). */
.transfers__host-terminal {
	flex: 1 1 0;
	font-weight: 400;
	font-size: 11px;
	color: var(--s-soft);
}

.transfers__this {
	margin-left: auto;
	flex-shrink: 0;
	font-size: 11px;
	font-weight: 400;
	color: var(--s-soft);
}

.transfers__terminals {
	padding: 0 0 6px 14px;
}

.transfers__terminal-name {
	display: flex;
	gap: 6px;
	margin: 4px 0 2px;
	font-size: 11px;
	color: var(--s-soft);
}

.transfers__origin {
	font-style: italic;
}

/* Forced colours drop the ground a hovered line has: these keep an outline. */
@media (forced-colors: active) {
	.transfers__toggle:not(:focus-visible),
	.transfers__host:not(:focus-visible) {
		outline: 1px solid ButtonBorder;
		outline-offset: -1px;
	}
}
</style>
