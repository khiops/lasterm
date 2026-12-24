<template>
	<div v-if="show" class="unread-lines-bar surface-float">
		<span class="unread-lines-text">{{ displayCount }}</span>
		<AppButton size="small" class="unread-lines-btn" @click="emit('mark-read')">
			{{ message(language.locale, copy.markRead) }}
		</AppButton>
		<AppButton
			kind="main"
			size="small"
			class="unread-lines-btn unread-lines-btn--jump"
			:aria-label="message(language.locale, copy.jumpToBottom)"
			@click="emit('jump-to-bottom')"
		>
			{{ message(language.locale, copy.jump) }}
		</AppButton>
	</div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { bannerMessages as copy } from "../i18n/banner-messages.js";
import { formatCount, isSingular, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";

const props = defineProps<{
	lineCount: number;
	show: boolean;
}>();

const emit = defineEmits<{
	"mark-read": [];
	"jump-to-bottom": [];
}>();

const language = useDisplayLanguageStore();
const displayCount = computed(() => {
	const overLimit = props.lineCount > 999;
	const amount = formatCount(language.formatLocale, overLimit ? 999 : props.lineCount);
	const label = !overLimit && isSingular(language.locale, props.lineCount) ? copy.newLine : copy.newLines;
	return message(language.locale, label, { count: overLimit ? `${amount}+` : amount });
});
</script>

<style scoped>
.unread-lines-bar {
	position: absolute;
	top: 0;
	left: 0;
	right: 0;
	z-index: 5;
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 12px;
	padding: 4px 12px;
	background: var(--s-ground);
	border-bottom: 1px solid var(--s-line);
	font-size: 12px;
	color: var(--s-text);
}

.unread-lines-text {
	font-weight: 500;
}
</style>
