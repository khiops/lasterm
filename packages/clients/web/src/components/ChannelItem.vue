<template>
	<div
		class="channel-item surface-row"
		:class="{
			'surface-row--selected channel-item--selected': isSelected,
			'channel-item--dead': channel.status === 'dead',
		}"
		:title="displayLabel"
		:tabindex="focusable ? 0 : -1"
		:data-channel-id="channel.id"
		data-zone-item
		@click="emit('select')"
		@contextmenu.prevent="onContextMenu"
	>
		<span v-if="isSelected" class="channel-item__pill" aria-hidden="true"></span>
		<span class="channel-item__status" :class="`channel-item__status--${channel.status}`"></span>
		<input
			v-if="isEditing"
			ref="editInput"
			v-model="editValue"
			class="channel-rename-input"
			@keydown.enter="commitRename"
			@keydown.escape="cancelRename"
			@blur="commitRename"
			@click.stop
		/>
		<span v-else class="channel-item__label" @dblclick="startRename">{{ displayLabel }}</span>
		<span v-if="channel.isWelcome" class="channel-item__welcome-star" :title="t('welcomeTab')">&#x2605;</span>
		<span
			v-if="hasActivity && !isSelected"
			class="channel-item__activity-dot"
			:aria-label="t('newActivity')"
		></span>
		<span
			v-if="bellCount > 0"
			class="channel-item__bell-badge"
		>{{ formatCount(language.formatLocale, bellCount) }}</span>
		<span v-if="isUnread" class="channel-item__unread" :aria-label="t('unread')"></span>
	</div>

	<!-- Context menu -->
	<AppMenu
		class="channel-context-menu"
		:open="menuAt !== null"
		:x="menuAt?.x ?? 0"
		:y="menuAt?.y ?? 0"
		:label="displayLabel"
		@close="menuAt = null"
	>
		<AppMenuItem @choose="emit('openNewTab', channel.id)">{{ t('openNewTab') }}</AppMenuItem>
		<AppMenuItem @choose="emit('openCurrentTab', channel.id)">{{ t('openCurrentTab') }}</AppMenuItem>

		<hr />

		<AppMenuItem @choose="onRename">{{ t('rename') }}</AppMenuItem>
		<AppMenuItem v-if="!isSavedOutput" @choose="emit('configureCommand', channel.id)">
			{{ t('configureCommand') }}
		</AppMenuItem>
		<AppMenuItem @choose="emit('setWelcome', channel.id)">
			{{ t(channel.isWelcome ? 'unsetWelcome' : 'setWelcome') }}
		</AppMenuItem>

		<template v-if="channel.status === 'dead' && !isSavedOutput">
			<hr />
			<AppMenuItem @choose="emit('restart', channel.id)">{{ t('restart') }}</AppMenuItem>
		</template>

		<hr v-if="availableGroups.length > 0 || channel.groupId != null" />
		<AppMenuItem v-if="channel.groupId != null" @choose="emit('moveToGroup', channel.id, null)">
			{{ t('removeFromGroup') }}
		</AppMenuItem>
		<AppMenuItem
			v-for="group in availableGroups"
			:key="group.id"
			@choose="emit('moveToGroup', channel.id, group.id)"
		>
			{{ t('moveToGroup', { name: group.name }) }}
		</AppMenuItem>

		<hr />
		<AppMenuItem v-if="channel.status !== 'dead'" danger @choose="emit('destroy', channel.id)">
			{{ t('killTerminal') }}
		</AppMenuItem>
		<AppMenuItem v-else danger @choose="emit('delete', channel.id)">
			{{ t('deleteTerminal') }}
		</AppMenuItem>
	</AppMenu>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import type { Channel, ChannelGroup } from "@lasterm/shared";
import { useRename } from "../composables/useRename.js";
import { formatCount, message } from "../i18n/messages.js";
import { terminalNavigationMessages } from "../i18n/terminal-navigation-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useNotificationStore } from "../stores/notifications.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";

const props = defineProps<{
	channel: Channel;
	/** 1-based display index within its group, used as fallback label. */
	index: number;
	isSelected: boolean;
	isUnread: boolean;
	availableGroups: ChannelGroup[];
	/** The one item of the list that takes Tab (#637); the arrow keys reach the others. */
	focusable?: boolean;
}>();

const emit = defineEmits<{
	select: [];
	moveToGroup: [channelId: string, groupId: string | null];
	rename: [channelId: string, title: string];
	openNewTab: [channelId: string];
	openCurrentTab: [channelId: string];
	triggerRename: [channelId: string];
	configureCommand: [channelId: string];
	setWelcome: [channelId: string];
	restart: [channelId: string];
	destroy: [channelId: string];
	delete: [channelId: string];
}>();

const notificationStore = useNotificationStore();
const language = useDisplayLanguageStore();

function t(key: keyof typeof terminalNavigationMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, terminalNavigationMessages[key], parameters);
}

const isSavedOutput = computed(() => props.channel.endReason === "ssh_daemon_detached");
const bellCount = computed(() => notificationStore.bellCounts.get(props.channel.id) ?? 0);
const hasActivity = computed(() => notificationStore.activityDots.get(props.channel.id) ?? false);

const displayLabel = computed(
	() => props.channel.displayTitle ?? t("terminal"),
);

// -------------------------------------------------------------------------
// Inline rename
// -------------------------------------------------------------------------

const { isEditing, editValue, editInput, startRename: startRenameRaw, commitRename, cancelRename } = useRename({
	onCommit: (newValue) => emit("rename", props.channel.id, newValue),
});

function startRename(): void {
	startRenameRaw(displayLabel.value);
}

// -------------------------------------------------------------------------
// Context menu
// -------------------------------------------------------------------------

const menuAt = ref<{ x: number; y: number } | null>(null);

function onContextMenu(event: MouseEvent): void {
	menuAt.value = { x: event.clientX, y: event.clientY };
}

function onRename(): void {
	startRename();
	emit("triggerRename", props.channel.id);
}
</script>

<style scoped>
.channel-item {
	display: flex;
	align-items: center;
	gap: 7px;
	padding: 5px 10px 5px 20px;
	cursor: pointer;
	font-size: 13px;
	border-radius: 6px;
	margin: 0 4px;
	transition: background 0.1s, color 0.1s;
	user-select: none;
	position: relative;
}

/* The one selected, marked as a host is in the rail. */
.channel-item__pill {
	position: absolute;
	left: 0;
	top: 50%;
	transform: translateY(-50%);
	width: 4px;
	height: 16px;
	background: var(--s-text);
	border-radius: 0 3px 3px 0;
}

/* Status dot */
.channel-item__status {
	flex-shrink: 0;
	width: 8px;
	height: 8px;
	box-sizing: border-box;
	border-radius: 50%;
}

.channel-item__status--live {
	background: var(--nt-green);
}

.channel-item__status--born {
	background: var(--nt-yellow);
	animation: pulse 1.4s ease-in-out infinite;
}

.channel-item__status--orphan {
	background: var(--s-soft);
}

/* Ended: a ring, nothing runs in it. */
.channel-item__status--dead {
	border: 1px solid var(--s-soft);
}

/* Forced colours draw no ground but the system's: a full dot takes the text's colour. */
@media (forced-colors: active) {
	.channel-item__status:not(.channel-item__status--dead) {
		background: CanvasText;
	}
}

@keyframes pulse {
	0%, 100% { opacity: 1; }
	50% { opacity: 0.4; }
}

.channel-item__label {
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.channel-rename-input {
	flex: 1;
	background: transparent;
	border: 1px solid var(--s-mark);
	border-radius: 4px;
	color: inherit;
	font: inherit;
	outline: none;
	width: 100%;
	padding: 0 3px;
}

/* Welcome tab star */
.channel-item__welcome-star {
	flex-shrink: 0;
	font-size: 10px;
	color: var(--s-mark);
	line-height: 1;
}

/* Activity dot */
.channel-item__activity-dot {
	flex-shrink: 0;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--nt-blue, #3b82f6);
}

/* Bell badge */
.channel-item__bell-badge {
	flex-shrink: 0;
	min-width: 16px;
	height: 16px;
	padding: 0 4px;
	border-radius: 8px;
	background: var(--nt-badge);
	color: var(--nt-badge-fg, #11111b);
	font-size: 10px;
	font-weight: 700;
	line-height: 16px;
	text-align: center;
}

/* Unread indicator dot */
.channel-item__unread {
	flex-shrink: 0;
	width: 8px;
	height: 8px;
	border-radius: 50%;
	background: var(--s-mark);
}
</style>
