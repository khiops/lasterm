<template>
	<template v-for="(part, index) in parts" :key="index">
		<slot v-if="part.slot" :name="part.slot" />
		<template v-else>{{ part.text }}</template>
	</template>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

const props = defineProps<{ value: LocalizedMessage }>();
const language = useDisplayLanguageStore();

// Only catalogue templates are parsed. Values arrive as Vue slots and stay text.
const parts = computed(() =>
	message(language.locale, props.value)
		.split(/\{([a-z][a-zA-Z0-9]*)\}/g)
		.map((part, index) => (index % 2 === 0 ? { text: part } : { slot: part })),
);
</script>
