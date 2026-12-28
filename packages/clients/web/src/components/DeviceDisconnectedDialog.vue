<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="device-disconnected-dialog"
			role="alertdialog"
			aria-modal="true"
			aria-describedby="device-disconnected-message"
			:title="t(copy.cutTitle)"
			:layer="10001"
			@keydown.stop="onKeydown"
		>
			<p id="device-disconnected-message" class="device-disconnected-message">{{ t(copy.cutHelp) }}</p>
			<template #buttons>
				<AppButton size="large" kind="main" @click="reconnect">{{ t(copy.reconnect) }}</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
/**
 * Someone disconnected this device from the list of devices (#96). It covers the window, which
 * reaches nothing any more, until the person asks to come back: Esc does not close it, and nothing
 * but the button connects again.
 */
import { computed, ref } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { devicesMessages as copy } from "../i18n/devices-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

const props = defineProps<{ visible: boolean }>();

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => message(language.locale, key);
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	open: () => props.visible,
	root,
	raiseOnOpen: true,
	inertRoot: () => root.value?.parentElement ?? null,
});

/** A new page, as after any reload: it takes up the hub's port, the token and the terminals anew. */
function reconnect(): void {
	window.location.reload();
}
</script>

<style scoped>
.device-disconnected-message {
	margin: 0;
	color: var(--s-soft);
}
</style>
