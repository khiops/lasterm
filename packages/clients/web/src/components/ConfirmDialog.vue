<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="confirm-dialog"
			role="alertdialog"
			aria-modal="true"
			aria-describedby="confirm-dialog-message"
			:title="title"
			:layer="10000"
			@backdrop="$emit('cancel')"
			@keydown="onKeydown"
		>
			<p id="confirm-dialog-message" class="confirm-message">{{ message }}</p>

			<div v-if="showRemember" class="confirm-remember">
				<label class="app-check">
					<input type="checkbox" v-model="rememberHost" />
					{{ t(copy.rememberHost) }}
				</label>
				<label class="app-check">
					<input type="checkbox" v-model="rememberGlobal" />
					{{ t(copy.rememberGlobal) }}
				</label>
			</div>

			<template #buttons>
				<AppButton size="large" class="confirm-cancel" @click="$emit('cancel')">
					{{ cancelLabel ?? t(dialogActions.cancel) }}
				</AppButton>
				<AppButton
					size="large"
					:kind="primary ? 'main' : 'danger'"
					:class="primary ? 'btn-primary' : 'btn-danger'"
					@click="onConfirm"
				>
					{{ confirmLabel ?? t(copy.confirm) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { confirmationMessages as copy } from "../i18n/confirmation-messages.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message as localize } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

const props = withDefaults(
	defineProps<{
		visible: boolean;
		title: string;
		message: string;
		confirmLabel?: string;
		cancelLabel?: string;
		showRemember?: boolean;
		primary?: boolean;
		/** Where the keyboard goes on close when what had it before is gone. */
		fallbackFocus?: () => HTMLElement | null;
	}>(),
	{
		showRemember: false,
	},
);

const emit = defineEmits<{
	confirm: [remember: { host: boolean; global: boolean }];
	cancel: [];
}>();

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => localize(language.locale, key);

// A modal alertdialog (#1189): the keyboard goes onto Cancel, the harmless answer; Esc cancels;
// Tab stays inside; and the keyboard goes back to where it was, or to `fallbackFocus` when that is
// gone (a menu entry that opened the question). The window's shortcuts wait behind a modal dialog
// (#637, #1220).
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => props.visible,
	root: dialogEl,
	close: () => emit("cancel"),
	fallback: () => props.fallbackFocus?.() ?? null,
	initial: () => dialogEl.value?.querySelector<HTMLElement>(".confirm-cancel") ?? null,
});

const rememberHost = ref(false);
const rememberGlobal = ref(false);

function onConfirm(): void {
	emit("confirm", { host: rememberHost.value, global: rememberGlobal.value });
	rememberHost.value = false;
	rememberGlobal.value = false;
}

// Reset when dialog opens
watch(
	() => props.visible,
	(v) => {
		if (v) {
			rememberHost.value = false;
			rememberGlobal.value = false;
		}
	},
);
</script>

<style scoped>
.confirm-message {
	margin: 0;
	color: var(--s-soft);
}

.confirm-remember {
	display: flex;
	flex-direction: column;
	gap: 8px;
	margin-top: 16px;
}
</style>
