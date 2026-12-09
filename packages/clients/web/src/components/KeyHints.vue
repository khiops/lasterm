<template>
	<!-- Keys and what they do, as the host picker's footer names them: "↑↓ move", "Enter open". -->
	<span class="key-hints">
		<span v-for="hint in hints" :key="keyHintText([hint])" class="key-hint">
			<template v-for="(cap, index) in hint.keys" :key="cap">
				<template v-if="index > 0">{{ ` ${message(locale, shortcutMessages.or)} ` }}</template>
				<kbd>{{ cap }}</kbd>
			</template>
			{{ localizedHintDescription(locale, hint.does) }}
		</span>
	</span>
</template>

<script setup lang="ts">
import { message } from "../i18n/messages.js";
import { shortcutMessages } from "../i18n/shortcut-messages.js";
import { type KeyHint, keyHintText, localizedHintDescription } from "../utils/key-hints.js";

withDefaults(defineProps<{
	hints: readonly KeyHint[];
	locale?: string;
}>(), { locale: "en-US" });
</script>

<style scoped>
.key-hints {
	display: inline-flex;
	flex-wrap: wrap;
	column-gap: 14px;
	row-gap: 2px;
}

.key-hint {
	white-space: nowrap;
}

.key-hint kbd {
	font-family: ui-monospace, monospace;
	font-size: 11px;
	color: var(--nt-text-secondary);
}
</style>
