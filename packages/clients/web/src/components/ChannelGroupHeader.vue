<template>
	<div
		class="group-header surface-row"
		:class="{ 'group-header--collapsed': group.collapsed }"
		@click="emit('toggle')"
		@contextmenu.prevent="onContextMenu"
	>
		<!-- Chevron rotates on expand/collapse -->
		<span class="group-header__chevron" aria-hidden="true">&#x276F;</span>

		<!-- Editable group name -->
		<span
			v-if="!editing"
			class="group-header__name"
			@dblclick.stop="startEdit"
		>{{ group.name }}</span>
		<input
			v-else
			ref="inputEl"
			v-model="editValue"
			class="group-header__input"
			maxlength="40"
			@blur="commitEdit"
			@keydown.enter.prevent="commitEdit"
			@keydown.escape.prevent="cancelEdit"
			@click.stop
		/>

		<!-- Channel count badge -->
		<span class="group-header__count">{{ formatCount(language.formatLocale, count) }}</span>
	</div>

	<!-- Context menu -->
	<AppMenu
		class="group-context-menu"
		:open="menuAt !== null"
		:x="menuAt?.x ?? 0"
		:y="menuAt?.y ?? 0"
		:label="group.name"
		@close="menuAt = null"
	>
		<AppMenuItem v-if="!general" @choose="startEdit">
			{{ message(language.locale, terminalNavigationMessages.rename) }}
		</AppMenuItem>
		<AppMenuItem v-if="hasDeadChannels || general" danger :disabled="!hasDeadChannels" @choose="emit('purgeDead', group.id)">
			{{ message(language.locale, terminalNavigationMessages.purgeGroup) }}
		</AppMenuItem>
		<hr v-if="!general" />
		<AppMenuItem v-if="!general" danger @choose="emit('delete', group.id)">
			{{ message(language.locale, terminalNavigationMessages.deleteGroup) }}
		</AppMenuItem>
	</AppMenu>
</template>

<script setup lang="ts">
import { ref, nextTick } from "vue";
import type { ChannelGroup } from "@lasterm/shared";
import { formatCount, message } from "../i18n/messages.js";
import { terminalNavigationMessages } from "../i18n/terminal-navigation-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";

const props = defineProps<{
	group: ChannelGroup;
	count: number;
	hasDeadChannels?: boolean;
	/** The group of the terminals in no group: nobody made it, so it has no rename and no delete. */
	general?: boolean;
}>();

const emit = defineEmits<{
	toggle: [];
	rename: [groupId: string, name: string];
	delete: [groupId: string];
	purgeDead: [groupId: string];
}>();

const language = useDisplayLanguageStore();

// -------------------------------------------------------------------------
// Inline rename
// -------------------------------------------------------------------------

const editing = ref(false);
const editValue = ref("");
const inputEl = ref<HTMLInputElement | null>(null);

function startEdit(): void {
	if (props.general) return;
	editValue.value = props.group.name;
	editing.value = true;
	void nextTick(() => inputEl.value?.select());
}

function commitEdit(): void {
	const trimmed = editValue.value.trim();
	if (trimmed.length > 0 && trimmed !== props.group.name) {
		emit("rename", props.group.id, trimmed);
	}
	editing.value = false;
}

function cancelEdit(): void {
	editing.value = false;
}

// -------------------------------------------------------------------------
// Context menu
// -------------------------------------------------------------------------

const menuAt = ref<{ x: number; y: number } | null>(null);

function onContextMenu(event: MouseEvent): void {
	menuAt.value = { x: event.clientX, y: event.clientY };
}
</script>

<style scoped>
.group-header {
	display: flex;
	align-items: center;
	gap: 5px;
	padding: 4px 8px;
	margin: 8px 4px 0;
	cursor: pointer;
	user-select: none;
	font-size: 12px;
	font-weight: 600;
	border-radius: 6px;
	transition: color 0.1s, background 0.1s;
}

/* Chevron: points right when collapsed, down when expanded */
.group-header__chevron {
	font-size: 9px;
	display: inline-block;
	transition: transform 0.15s ease;
	/* Default (not collapsed): rotate to point down */
	transform: rotate(90deg);
}

.group-header--collapsed .group-header__chevron {
	transform: rotate(0deg);
}

.group-header__name {
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.group-header__input {
	flex: 1;
	min-width: 0;
	background: transparent;
	border: 1px solid var(--s-mark);
	border-radius: 4px;
	color: var(--s-text);
	font: inherit;
	padding: 1px 4px;
	outline: none;
}

.group-header__count {
	font-size: 11px;
	font-weight: 400;
	min-width: 12px;
	text-align: right;
}
</style>
