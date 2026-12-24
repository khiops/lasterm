<template>
	<AppMenu
		:open="at !== null"
		:x="at?.x ?? 0"
		:y="at?.y ?? 0"
		:label="message(language.locale, filesBrowserMessages.columns)"
		:return-to="() => at?.header ?? null"
		@keydown="onKeydown"
		@close="onClose"
	>
		<AppMenuItem
			v-for="column in FILES_COLUMNS"
			:key="column"
			:checked="chosen.includes(column)"
			keep-open
			@click="($event.currentTarget as HTMLElement).focus()"
			@choose="emit('toggle', column)"
		>
			{{ message(language.locale, filesColumnMessages[column]) }}
		</AppMenuItem>
		<hr />
		<AppMenuItem @choose="emit('reset')">
			{{ message(language.locale, filesBrowserMessages.resetColumns) }}
		</AppMenuItem>
		<p class="files-columns-note">{{ message(language.locale, filesBrowserMessages.narrowPanel) }}</p>
	</AppMenu>
</template>

<script setup lang="ts">
import { FILES_COLUMNS, type FilesColumn } from "@lasterm/shared";
import { filesBrowserMessages, filesColumnMessages } from "../../i18n/files-browser-messages.js";
import { message } from "../../i18n/messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import AppMenu from "../AppMenu.vue";
import AppMenuItem from "../AppMenuItem.vue";

/**
 * The columns the files list shows (#1209): one checkbox per column after Name, which leaves the
 * menu open with the keyboard on it, and Reset. It opens at the pointer or on the header that asked.
 */
defineProps<{
	/** Where it is open, in the window's pixels, and the header that asked; null while closed. */
	at: { x: number; y: number; header: HTMLElement | null } | null;
	chosen: readonly FilesColumn[];
}>();

const emit = defineEmits<{
	toggle: [column: FilesColumn];
	reset: [];
	/** `byKeyboard`: Escape or Tab closed it, which gives the keyboard back to the header. */
	close: [byKeyboard: boolean];
}>();

const language = useDisplayLanguageStore();

let leaving = false;

/** Heard just before the menu's own listener, which closes it on these keys. */
function onKeydown(event: KeyboardEvent): void {
	leaving = event.key === "Escape" || event.key === "Tab";
	queueMicrotask(() => {
		leaving = false;
	});
}

function onClose(): void {
	emit("close", leaving);
}
</script>

<style scoped>
.files-columns-note {
	margin: 0;
	padding: 4px 10px 5px;
	color: var(--s-soft);
	font-size: 11px;
}
</style>
