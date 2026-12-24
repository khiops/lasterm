<template>
	<Teleport to="body">
		<Transition name="hub-update">
			<div
				v-if="hubUpdate.bannerVisible.value"
				class="hub-update-banner app-float surface-float"
				role="status"
			>
				<span class="hub-update-text">{{ message(language.locale, copy.hubUpdated) }}</span>
				<AppButton kind="main" class="hub-update-reload" @click="hubUpdate.applyUpdate()">
					{{ message(language.locale, copy.reload) }}
				</AppButton>
			</div>
		</Transition>
	</Teleport>
</template>

<script setup lang="ts">
import { useHubUpdate } from '../composables/useHubUpdate.js';
import { bannerMessages as copy } from "../i18n/banner-messages.js";
import { message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";

/** Offered, never forced: a visible tab reloads when its user says so (#560). */
const hubUpdate = useHubUpdate();
const language = useDisplayLanguageStore();
</script>

<style scoped>
.hub-update-banner {
	position: fixed;
	top: 8px;
	left: 50%;
	transform: translateX(-50%);
	z-index: 9999;
	display: flex;
	align-items: center;
	gap: 12px;
	width: max-content;
	max-width: calc(100vw - 40px);
	padding: 8px 8px 8px 14px;
	font-size: 13px;
	line-height: 1.4;
}

.hub-update-text {
	min-width: 0;
}

.hub-update-enter-active,
.hub-update-leave-active {
	transition: opacity 0.2s ease;
}

.hub-update-enter-from,
.hub-update-leave-to {
	opacity: 0;
}
</style>
