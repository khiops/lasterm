<template>
	<Teleport to="body">
		<TransitionGroup name="toast" tag="div" class="toast-container" aria-live="polite" aria-atomic="false">
			<div
				v-for="msg in toastStore.messages"
				:key="msg.id"
				class="toast-item app-float surface-float"
				:class="`toast-item--${msg.level}`"
				role="alert"
			>
				<AppIcon :name="msg.level" class="toast-icon" />
				<span class="toast-text">{{ msg.text }}</span>
				<AppButton v-if="msg.action" size="small" class="toast-action" @click="toastStore.act(msg.id)">
					{{ msg.action.label }}
				</AppButton>
				<AppButton
					kind="quiet"
					size="small"
					icon
					class="toast-close"
					:label="message(language.locale, windowMessages.dismissNotice)"
					@click="toastStore.close(msg.id)"
				>
					<AppIcon name="close" />
				</AppButton>
			</div>
		</TransitionGroup>
	</Teleport>
</template>

<script setup lang="ts">
import { message } from '../i18n/messages.js';
import { windowMessages } from '../i18n/window-messages.js';
import { useDisplayLanguageStore } from '../stores/display-language.js';
import { useToastStore } from '../stores/toast.js';
import AppButton from './AppButton.vue';
import AppIcon from './AppIcon.vue';

const language = useDisplayLanguageStore();
const toastStore = useToastStore();
</script>

<style scoped>
.toast-container {
	position: fixed;
	bottom: 20px;
	right: 20px;
	z-index: 9999;
	display: flex;
	flex-direction: column;
	gap: 8px;
	max-width: min(420px, calc(100vw - 40px));
	pointer-events: none;
}

/* On the floating surface, opaque once in, so that neither a wallpaper nor the window's material shows
   through (#830). Its level is its icon: a drawing of its own, in the level's colour. */
.toast-item {
	display: flex;
	align-items: flex-start;
	gap: 10px;
	padding: 9px 8px 9px 14px;
	font-size: 13px;
	line-height: 1.4;
	pointer-events: all;
	overflow-wrap: anywhere;
}

.toast-icon {
	width: 16px;
	height: 16px;
	margin-top: 4px;
}

.toast-item--error .toast-icon {
	color: var(--s-danger);
}

.toast-item--warning .toast-icon {
	color: var(--s-warning);
}

.toast-item--info .toast-icon {
	color: var(--s-mark);
}

.toast-text {
	flex: 1;
	min-width: 0;
	padding: 3px 0;
}

/* TransitionGroup animations */
.toast-enter-active {
	transition: opacity 0.2s ease, transform 0.2s ease;
}

.toast-leave-active {
	transition: opacity 0.15s ease, transform 0.15s ease;
}

.toast-enter-from {
	opacity: 0;
	transform: translateX(20px);
}

.toast-leave-to {
	opacity: 0;
	transform: translateX(20px);
}

.toast-move {
	transition: transform 0.2s ease;
}
</style>
