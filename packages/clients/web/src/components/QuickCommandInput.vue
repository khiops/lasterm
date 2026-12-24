<template>
	<div class="quick-command">
		<input
			ref="inputRef"
			v-model="commandText"
			class="app-field quick-command__input"
			type="text"
			:placeholder="message(language.locale, hostPickerMessages.typeCommand)"
			autocomplete="off"
			spellcheck="false"
			@keydown.enter="submit"
			@contextmenu.stop
		/>
	</div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import { hostPickerMessages } from "../i18n/host-picker-messages.js";
import { message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useProfilesStore } from "../stores/profiles.js";

const profilesStore = useProfilesStore();
const language = useDisplayLanguageStore();

const inputRef = ref<HTMLInputElement | null>(null);
const commandText = ref("");

const emit = defineEmits<{
	(e: "close"): void;
}>();

onMounted(async () => {
	await nextTick();
	inputRef.value?.focus();
});

function submit(event: KeyboardEvent): void {
	// Enter ends the composition of a word first, and held down goes on repeating after it.
	if (event.isComposing || event.repeat) return;
	event.preventDefault();
	const trimmed = commandText.value.trim();
	if (trimmed === "") return; // SC-29: no-op on empty
	profilesStore.spawnQuickCommand(trimmed);
	commandText.value = "";
	emit("close");
}
</script>

<style scoped>
.quick-command {
	padding: 4px 6px;
}

.quick-command__input {
	width: 100%;
}
</style>
