<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="group-action-dialog"
			:role="confirmDanger ? 'alertdialog' : 'dialog'"
			aria-modal="true"
			:aria-describedby="messageId"
			:title="title"
			:layer="10000"
			:width="400"
			@backdrop="$emit('close')"
			@keydown="onKeydown"
		>
			<p :id="messageId" class="confirm-message">{{ message }}</p>
			<label v-if="inputLabel" class="field">
				<span class="field-label">{{ inputLabel }}</span>
				<input
					ref="inputRef"
					v-model="inputVal"
					type="text"
					class="field-input app-field"
					:placeholder="inputPlaceholder"
					maxlength="32"
					@keydown.enter="onConfirm"
				/>
			</label>
			<p
				v-if="error"
				:key="`${attempts} ${error}`"
				class="action-error text-error"
				role="alert"
				@vue:mounted="showError"
			>{{ error }}</p>

			<template #buttons>
				<AppButton size="large" class="group-cancel" @click="$emit('close')">
					{{ localized(language.locale, dialogActions.cancel) }}
				</AppButton>
				<AppButton
					size="large"
					:kind="confirmDanger ? 'danger' : 'main'"
					:class="confirmDanger ? 'btn-danger' : 'btn-primary'"
					:disabled="inputLabel ? !inputVal.trim() : false"
					@click="onConfirm"
				>
					{{ confirmLabel }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, type VNode, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { message as localized } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

const language = useDisplayLanguageStore();

const props = withDefaults(
	defineProps<{
		visible: boolean;
		title: string;
		message: string;
		confirmLabel: string;
		confirmDanger?: boolean;
		inputLabel?: string;
		inputValue?: string;
		inputPlaceholder?: string;
		/**
		 * Why the last confirm did not go through, as the hub said it (#734).
		 * The parent keeps the dialog open while it is set.
		 */
		error?: string | null;
	}>(),
	{
		confirmDanger: false,
		error: null,
	},
);

const emit = defineEmits<{
	close: [];
	confirm: [value?: string];
}>();

const inputVal = ref(props.inputValue ?? "");
const inputRef = ref<HTMLInputElement | null>(null);
const messageId = useId();
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	open: () => props.visible,
	root: dialogEl,
	close: () => emit("close"),
	initial: () => inputRef.value ?? dialogEl.value?.querySelector<HTMLElement>(".group-cancel") ?? null,
	raiseOnOpen: true,
});

// Reset inputVal when inputValue prop changes (e.g. dialog reopens with new group)
watch(
	() => props.inputValue,
	(v) => {
		inputVal.value = v ?? "";
	},
);

// Select the existing name when focus enters the edit field.
watch(
	() => props.visible,
	async (v) => {
		if (v && props.inputLabel) {
			await nextTick();
			if (document.activeElement === inputRef.value) inputRef.value?.select();
		}
	},
	{ immediate: true },
);

/** Tells a second refusal in the same words from the first. */
const attempts = ref(0);

/** A refusal comes under what scrolls: bring it into view. */
function showError({ el }: VNode): void {
	(el as HTMLElement).scrollIntoView({ block: "nearest" });
}

function onConfirm(): void {
	if (props.inputLabel && !inputVal.value.trim()) return;
	attempts.value++;
	emit("confirm", props.inputLabel ? inputVal.value.trim() : undefined);
}
</script>

<style scoped>
.confirm-message {
	margin: 0;
	color: var(--s-soft);
}

.field {
	display: block;
	margin-top: 14px;
}

.field-label {
	display: block;
	margin-bottom: 5px;
	color: var(--s-soft);
	font-size: 12px;
}

.field-input {
	width: 100%;
	height: 36px;
	font-size: 13px;
}

.action-error {
	margin: 12px 0 0;
}
</style>
