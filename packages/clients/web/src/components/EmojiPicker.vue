<template>
	<div class="emoji-picker app-float surface-float" @mousedown.prevent>
		<input
			v-model="search"
			type="text"
			class="emoji-search app-field"
			:placeholder="message(language.locale, hostPickerMessages.searchEmoji)"
			:aria-label="message(language.locale, hostPickerMessages.searchEmoji)"
			autocomplete="off"
		/>
		<div class="emoji-grid">
			<button
				v-for="[shortcode, emoji] in filteredEmojis"
				:key="shortcode"
				type="button"
				class="emoji-cell surface-row"
				:title="':' + shortcode + ':'"
				@click="onSelect(emoji)"
			>
				{{ emoji }}
			</button>
			<span v-if="filteredEmojis.length === 0" class="emoji-empty text-soft">
				{{ message(language.locale, hostPickerMessages.noResults) }}
			</span>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { hostPickerMessages } from "../i18n/host-picker-messages.js";
import { message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { EMOJI_SHORTCODES } from "../utils/emoji-shortcodes.js";

const props = defineProps<{
	modelValue: string;
}>();

const emit = defineEmits<{
	"update:modelValue": [value: string];
	close: [];
}>();

const search = ref("");
const language = useDisplayLanguageStore();

const filteredEmojis = computed(() => {
	const q = search.value.trim().toLowerCase();
	if (!q) return Array.from(EMOJI_SHORTCODES.entries());
	return Array.from(EMOJI_SHORTCODES.entries()).filter(([shortcode]) =>
		shortcode.includes(q),
	);
});

function onSelect(emoji: string): void {
	emit("update:modelValue", emoji);
	emit("close");
}

// Reset search when picker is opened externally
function reset(): void {
	search.value = "";
}

defineExpose({ reset });
</script>

<style scoped>
.emoji-picker {
	position: absolute;
	z-index: 200;
	top: calc(100% + 4px);
	left: 0;
	width: 280px;
	max-width: 100%;
	display: flex;
	flex-direction: column;
	overflow: hidden;
}

.emoji-search {
	margin: 8px 8px 2px;
}

.emoji-grid {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(30px, 1fr));
	gap: 2px;
	padding: 6px;
	max-height: 220px;
	overflow-y: auto;
	scrollbar-width: thin;
}

.emoji-cell {
	display: flex;
	align-items: center;
	justify-content: center;
	height: 30px;
	padding: 0;
	border: none;
	border-radius: 6px;
	font-size: 1.1rem;
	line-height: 1;
	cursor: pointer;
}

.emoji-empty {
	grid-column: 1 / -1;
	padding: 12px 0;
	font-size: 12px;
	text-align: center;
}
</style>
