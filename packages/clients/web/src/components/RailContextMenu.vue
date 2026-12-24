<template>
	<AppMenu
		class="ctx-menu"
		:open="visible"
		:x="x"
		:y="y"
		:label="t(hostPickerMessages.hosts)"
		@close="emit('close')"
	>
		<AppMenuItem @choose="emit('add-host')">{{ t(hostRailMessages.addNewHost) }}</AppMenuItem>
		<AppMenuItem @choose="emit('add-group')">{{ t(terminalNavigationMessages.addNewGroup) }}</AppMenuItem>
		<AppMenuItem @choose="emit('open-recordings')">{{ t(terminalNavigationMessages.openRecordings) }}</AppMenuItem>
	</AppMenu>
</template>

<script setup lang="ts">
import { hostPickerMessages } from "../i18n/host-picker-messages.js";
import { hostRailMessages } from "../i18n/host-rail-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { terminalNavigationMessages } from "../i18n/terminal-navigation-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => message(language.locale, key);

defineProps<{
	visible: boolean;
	x: number;
	y: number;
}>();

const emit = defineEmits<{
	(e: "close"): void;
	(e: "add-host"): void;
	(e: "add-group"): void;
	(e: "open-recordings"): void;
}>();
</script>
