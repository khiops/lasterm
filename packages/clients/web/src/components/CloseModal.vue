<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="close-dialog"
			role="dialog"
			aria-modal="true"
			aria-describedby="close-dialog-message"
			:data-store-update-confirmation="storeUpdate ? '' : undefined"
			:title="title"
			:layer="10000"
			:width="460"
			@backdrop="onCancel"
			@keydown.stop="onKeydown"
		>
			<p id="close-dialog-message" class="close-message">
				{{ t(storeUpdate ? closeDialogMessages.updateBody : closeDialogMessages.body) }}
			</p>

			<label v-if="!storeUpdate" class="remember-row app-check">
				<input v-model="remember" type="checkbox" :disabled="busy" />
				<span>{{ t(closeDialogMessages.remember) }}</span>
			</label>

			<template #buttons>
				<AppButton size="large" class="close-cancel" :disabled="busy" @click="onCancel">
					{{ t(dialogActions.cancel) }}
				</AppButton>
				<AppButton v-if="!storeUpdate" size="large" :disabled="busy" @click="select('tray')">
					{{ t(closeDialogMessages.minimize) }}
				</AppButton>
				<AppButton size="large" kind="danger" class="btn-danger" :disabled="busy" @click="select('quit')">
					{{ t(storeUpdate ? (busy ? closeDialogMessages.openingStore : closeDialogMessages.openStoreAndQuit) : closeDialogMessages.quit) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { closeDialogMessages, dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

export type CloseModalAction = "quit" | "tray";

const props = defineProps<{
	visible: boolean;
	busy?: boolean;
	storeUpdate?: boolean;
	fallbackFocus?: () => HTMLElement | null;
}>();

const emit = defineEmits<{
	select: [decision: { action: CloseModalAction; remember: boolean }];
	cancel: [];
}>();

const remember = defineModel<boolean>("remember", { default: false });
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
const language = useDisplayLanguageStore();
function t(value: LocalizedMessage): string {
	return message(language.locale, value);
}
const title = computed(() => t(props.storeUpdate ? closeDialogMessages.updateTitle : closeDialogMessages.title));
const { onKeydown } = useModalFocus({
	open: () => props.visible,
	root,
	raiseOnOpen: true,
	initial: () => root.value?.querySelector<HTMLElement>(".close-cancel") ?? null,
	close: onCancel,
	fallback: () => props.fallbackFocus?.() ?? null,
});

function select(action: CloseModalAction): void {
	emit("select", { action, remember: remember.value });
}

function onCancel(): void {
	if (props.busy) return;
	emit("cancel");
}
</script>

<style scoped>
.close-message {
	margin: 0;
	color: var(--s-soft);
}

.remember-row {
	margin-top: 16px;
}
</style>
