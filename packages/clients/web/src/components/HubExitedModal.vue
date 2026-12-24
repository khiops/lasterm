<template>
	<Teleport to="body">
		<DialogFrame
			v-if="code !== undefined"
			ref="frame"
			class="hub-exit-dialog"
			role="alertdialog"
			aria-modal="true"
			aria-describedby="hub-exit-message"
			:title="t(copy.title)"
			:layer="10001"
			:width="440"
			@keydown.stop="onKeydown"
		>
			<p id="hub-exit-message" class="hub-exit-message">{{ hubExitMessage(code, language.locale) }}</p>
			<p v-if="error" class="hub-exit-error text-error" role="alert">{{ t(copy[error.key], { detail: error.detail }) }}</p>
			<template #buttons>
				<AppButton size="large" :disabled="busy" @click="quit">{{ t(copy.quit) }}</AppButton>
				<AppButton size="large" kind="main" class="btn-primary" :disabled="busy" @click="restart">
					{{ t(restarting ? copy.restarting : copy.restart) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { hubExitMessages as copy } from "../i18n/hub-exit-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { hubExitMessage } from "../utils/hub-exit.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

/** `undefined` while the hub runs; its exit code (or null) once it has died. */
const props = defineProps<{ code: number | null | undefined }>();

const busy = ref(false);
const restarting = ref(false);
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const error = ref<{ key: "restartError" | "quitError"; detail: string } | null>(null);
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	open: () => props.code !== undefined,
	root,
	initial: () => root.value?.querySelector<HTMLElement>(".btn-primary") ?? null,
	inertRoot: () => root.value?.parentElement ?? null,
});

/**
 * Launch a new hub (#143). The page then reloads: the new hub has another port,
 * and a reload takes it up exactly as a fresh launch would.
 */
async function restart(): Promise<void> {
	busy.value = true;
	restarting.value = true;
	error.value = null;
	try {
		const { invoke } = await import("@tauri-apps/api/core");
		await invoke("restart_hub_after_exit");
		window.location.reload();
	} catch (err) {
		error.value = { key: "restartError", detail: err instanceof Error ? err.message : String(err) };
		busy.value = false;
		restarting.value = false;
	}
}

async function quit(): Promise<void> {
	busy.value = true;
	error.value = null;
	try {
		const { invoke } = await import("@tauri-apps/api/core");
		await invoke("quit_after_hub_exit");
	} catch (err) {
		error.value = { key: "quitError", detail: err instanceof Error ? err.message : String(err) };
		busy.value = false;
	}
}
</script>

<style scoped>
.hub-exit-message {
	margin: 0;
	color: var(--s-soft);
}

.hub-exit-error {
	margin: 12px 0 0;
}
</style>
