<template>
	<AppButton :label="copied ? undefined : label" @click="copy">
		<AppIcon v-if="copied" name="check" class="text-success" />
		{{ message(language.locale, copied ? pairingMessages.copied : pairingMessages.copy) }}
	</AppButton>
</template>

<script setup lang="ts">
/** Copies `text`, and says so for 2 s. `label` names what it copies. */
import { onUnmounted, ref, watch } from "vue";
import { message } from "../i18n/messages.js";
import { pairingMessages } from "../i18n/pairing-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";

const props = defineProps<{ text: string; label: string }>();
const language = useDisplayLanguageStore();
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
onUnmounted(() => clearTimeout(timer));
// Another text is not the one copied.
watch(
	() => props.text,
	() => {
		copied.value = false;
	},
);

async function copy(): Promise<void> {
	const { text } = props;
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// No clipboard: the text stays on screen, to be selected.
		return;
	}
	if (text !== props.text) return;
	copied.value = true;
	clearTimeout(timer);
	timer = setTimeout(() => {
		copied.value = false;
	}, 2_000);
}
</script>
