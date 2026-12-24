<template>
	<AppMenu
		class="ctx-menu"
		:open="visible"
		:x="x"
		:y="y"
		:label="t(terminalNavigationMessages.openTerminals)"
		@close="emit('close')"
	>
		<AppMenuItem @choose="emit('add-group')">{{ t(terminalNavigationMessages.addNewGroup) }}</AppMenuItem>
	</AppMenu>
</template>

<script setup lang="ts">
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
	(e: "add-group"): void;
}>();
</script>
