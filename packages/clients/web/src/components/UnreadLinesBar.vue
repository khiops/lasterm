<template>
	<div v-if="show" class="unread-lines-bar">
		<span class="unread-lines-text">{{ displayCount }}</span>
		<button class="unread-lines-btn" @click="emit('mark-read')">{{ message(language.locale, copy.markRead) }}</button>
		<button class="unread-lines-btn unread-lines-btn--jump" :aria-label="message(language.locale, copy.jumpToBottom)" @click="emit('jump-to-bottom')">
			{{ message(language.locale, copy.jump) }}
		</button>
	</div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { bannerMessages as copy } from "../i18n/banner-messages.js";
import { formatCount, isSingular, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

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
	background: rgba(0, 0, 0, 0.7);
	backdrop-filter: blur(4px);
	font-size: 12px;
	color: var(--nt-fg, #e0e0e0);
}

.unread-lines-text {
	font-weight: 500;
}

.unread-lines-btn {
	padding: 2px 10px;
	font-size: 11px;
	font-family: inherit;
	font-weight: 500;
	background: var(--nt-tab-hover, #333);
	color: var(--nt-fg, #e0e0e0);
	border: 1px solid var(--nt-border, #444);
	border-radius: 3px;
	cursor: pointer;
	transition: background 0.12s;
}

.unread-lines-btn:hover {
	background: var(--nt-border, #555);
}

.unread-lines-btn--jump {
	background: var(--nt-accent, #6495ed);
	border-color: var(--nt-accent, #6495ed);
	color: var(--nt-accent-fg, #11111b);
}

.unread-lines-btn--jump:hover {
	background: var(--nt-accent, #6495ed);
	box-shadow: inset 0 0 0 1px currentColor;
}
</style>
