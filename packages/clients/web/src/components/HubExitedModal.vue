<template>
	<Teleport to="body">
		<div v-if="code !== undefined" class="hub-exit-overlay">
			<div ref="root" class="hub-exit-dialog" role="alertdialog" aria-modal="true"
				:aria-label="t(copy.title)" @keydown.stop="onKeydown">
				<h3 class="hub-exit-title">{{ t(copy.title) }}</h3>
				<p class="hub-exit-message">{{ hubExitMessage(code, language.locale) }}</p>
				<p v-if="error" class="hub-exit-error">{{ t(copy[error.key], { detail: error.detail }) }}</p>
				<div class="hub-exit-actions">
					<button class="btn btn-secondary" type="button" :disabled="busy" @click="quit">{{ t(copy.quit) }}</button>
					<button class="btn btn-primary" type="button" :disabled="busy" @click="restart">
						{{ t(restarting ? copy.restarting : copy.restart) }}
					</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { hubExitMessages as copy } from "../i18n/hub-exit-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { hubExitMessage } from "../utils/hub-exit.js";

/** `undefined` while the hub runs; its exit code (or null) once it has died. */
const props = defineProps<{ code: number | null | undefined }>();

const busy = ref(false);
const restarting = ref(false);
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const error = ref<{ key: "restartError" | "quitError"; detail: string } | null>(null);
const root = ref<HTMLElement | null>(null);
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
.hub-exit-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay-heavy);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 10001;
}

.hub-exit-dialog {
	width: 440px;
	max-width: calc(100vw - 48px);
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	box-shadow: var(--nt-shadow);
	padding: 16px 20px;
}

.hub-exit-title {
	margin: 0 0 12px;
	color: var(--nt-fg);
	font-size: 14px;
	font-weight: 600;
}

.hub-exit-message,
.hub-exit-error {
	margin: 0 0 12px;
	font-size: 12px;
	line-height: 1.45;
	color: var(--nt-text-secondary);
}

.hub-exit-error {
	color: var(--nt-red, #e06c75);
}

.hub-exit-actions {
	display: flex;
	justify-content: flex-end;
	gap: 8px;
}

.btn {
	padding: 6px 12px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	border: none;
	border-radius: 4px;
	cursor: pointer;
}

.btn:disabled {
	cursor: default;
	opacity: 0.65;
}

.btn-primary {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.btn-secondary {
	background: var(--nt-bg-surface);
	border: 1px solid var(--nt-border);
	color: var(--nt-fg);
}
</style>
