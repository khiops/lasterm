<template>
	<AppMenu class="ctx-menu" :open="visible" :x="x" :y="y" :label="groupName" @close="emit('close')">
		<AppMenuItem v-if="!isGeneral" @choose="emit('rename', groupId)">
			{{ t(appMessages.renameGroup) }}
		</AppMenuItem>
		<AppMenuItem v-if="hasDeadChannels" danger @choose="emit('purge-dead', groupId)">
			{{ t(terminalNavigationMessages.purgeGroup) }}
		</AppMenuItem>
		<template v-if="!isGeneral">
			<hr />
			<AppMenuItem danger @choose="emit('delete-group', groupId)">
				{{ t(appMessages.deleteGroup) }}
			</AppMenuItem>
		</template>
	</AppMenu>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { appMessages } from "../i18n/app-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { terminalNavigationMessages } from "../i18n/terminal-navigation-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => message(language.locale, key);

const props = defineProps<{
	visible: boolean;
	groupId: string;
	groupName: string;
	x: number;
	y: number;
	hasDeadChannels?: boolean;
}>();

const emit = defineEmits<{
	(e: "close"): void;
	(e: "rename", groupId: string): void;
	(e: "delete-group", groupId: string): void;
	(e: "purge-dead", groupId: string): void;
}>();

const isGeneral = computed(() => props.groupId === "__general__");
</script>
