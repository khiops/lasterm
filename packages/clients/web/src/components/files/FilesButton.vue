<template>
	<!-- A pane's way to its files (#836): left of the write-lock indicator, pressed while the
	     panel shows this pane's terminal. -->
	<AppButton
		v-if="shown"
		kind="quiet"
		size="small"
		icon
		class="files-button"
		:label="label"
		:aria-pressed="pressed"
		:aria-controls="FILES_PANEL_ID"
		@click="onClick"
	>
		<AppIcon name="folder" />
	</AppButton>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { filesPanelMessages } from "../../i18n/files-panel-messages.js";
import { message } from "../../i18n/messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { shortcutLabel } from "../../utils/app-shortcuts.js";
import { FILES_PANEL_ID } from "../../utils/files-panel.js";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";

const props = defineProps<{
	/** The pane's terminal; a pane still spawning has none, and shows no button. */
	channelId: string | null;
}>();

const filesPanel = useFilesPanelStore();
const language = useDisplayLanguageStore();

const shown = computed(() => props.channelId !== null);
const pressed = computed(() => filesPanel.isOpenOn(props.channelId));
const label = computed(() => {
	const shortcut = shortcutLabel("files.toggle");
	const files = message(language.locale, filesPanelMessages.files);
	return shortcut ? `${files} (${shortcut})` : files;
});

function onClick(): void {
	if (props.channelId !== null) filesPanel.toggleFor(props.channelId);
}
</script>
