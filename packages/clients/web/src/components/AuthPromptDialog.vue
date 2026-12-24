<template>
	<Teleport to="body">
		<DialogFrame
			v-if="prompt"
			ref="frame"
			class="apd-card"
			role="dialog"
			aria-modal="true"
			aria-describedby="apd-message"
			:title="dialogTitle"
			:layer="10100"
			:width="400"
			@keydown.stop="onKeydown"
		>
			<p id="apd-message" class="apd-message">{{ promptMessage }}</p>

			<input
				ref="inputRef"
				v-model="inputValue"
				type="password"
				class="apd-input app-field"
				:placeholder="inputPlaceholder"
				:data-prompt-id="prompt.promptId"
				autocomplete="off"
				@keydown.enter="handleSubmit"
			/>

			<label v-if="prompt.promptType === 'passphrase'" class="apd-remember app-check">
				<input v-model="prompt.rememberSession" type="checkbox" />
				<span>{{ t(authDialogMessages.remember) }}</span>
			</label>

			<template #buttons>
				<AppButton
					size="large"
					class="apd-cancel"
					:data-prompt-id="prompt.promptId"
					@click="handleCancel"
				>{{ t(dialogActions.cancel) }}</AppButton>
				<AppButton
					size="large"
					kind="main"
					class="apd-submit"
					:data-prompt-id="prompt.promptId"
					@click="handleSubmit"
				>{{ t(dialogActions.submit) }}</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { authDialogMessages, dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { type AuthPromptRequest, useAuthPromptStore } from "../stores/auth-prompt.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { topModalDialog } from "../utils/focusable.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

const props = defineProps<{ fallbackFocus?: () => HTMLElement | null }>();
const authPromptStore = useAuthPromptStore();
const language = useDisplayLanguageStore();
const prompt = computed(() => authPromptStore.currentPrompt);

function t(value: LocalizedMessage): string {
	return message(language.locale, value);
}

const inputValue = ref("");
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
const inputRef = ref<HTMLInputElement | null>(null);

const dialogTitle = computed(() => {
	switch (prompt.value?.promptType) {
		case "passphrase":
			return t(authDialogMessages.passphraseTitle);
		case "elevation":
			return t(authDialogMessages.elevationTitle);
		default:
			return t(authDialogMessages.passwordTitle);
	}
});

const inputPlaceholder = computed(() => {
	switch (prompt.value?.promptType) {
		case "passphrase":
			return t(authDialogMessages.passphrasePlaceholder);
		case "elevation":
			return t(authDialogMessages.elevationPlaceholder);
		default:
			return t(authDialogMessages.passwordPlaceholder);
	}
});

// Current hubs send an application message and its target in a single string.
// Only known messages for the given prompt type are translated.
const promptTemplates = {
	passphrase: [authDialogMessages.passphraseFor, authDialogMessages.wrongPassphrase],
	password: [authDialogMessages.passwordFor, authDialogMessages.wrongPassword],
	elevation: [authDialogMessages.elevationFor],
} satisfies Record<AuthPromptRequest["promptType"], readonly LocalizedMessage[]>;

const promptMessage = computed(() => {
	const current = prompt.value;
	if (!current) return "";
	for (const template of promptTemplates[current.promptType]) {
		const [prefix = "", suffix = ""] = template[0].split("{target}");
		if (!current.message.startsWith(prefix) || !current.message.endsWith(suffix)) continue;
		const target = current.message.slice(prefix.length, current.message.length - suffix.length);
		if (target) return message(language.locale, template, { target });
	}
	return current.message;
});

watch(prompt, () => {
	inputValue.value = "";
});

const { onKeydown } = useModalFocus({
	open: () => prompt.value ?? false,
	root,
	initial: () => inputRef.value,
	inertRoot: () => root.value?.parentElement ?? null,
	close: () => handleCancel(),
	fallback: () => props.fallbackFocus?.() ?? null,
	raiseOnOpen: true,
});

function promptIdFromEvent(event?: Event): string | undefined {
	return (event?.currentTarget as HTMLElement | null)?.dataset.promptId;
}

function handleSubmit(event: Event): void {
	if (!prompt.value || topModalDialog() !== root.value) return;
	authPromptStore.respond(inputValue.value, promptIdFromEvent(event));
	inputValue.value = "";
}

function handleCancel(event?: Event): void {
	if (!prompt.value || topModalDialog() !== root.value) return;
	authPromptStore.dismiss(promptIdFromEvent(event));
	inputValue.value = "";
}
</script>

<style scoped>
.apd-message {
	margin: 0 0 12px;
	color: var(--s-soft);
}

.apd-input {
	width: 100%;
	height: 36px;
	font-size: 13px;
}

.apd-remember {
	margin-top: 12px;
}
</style>
