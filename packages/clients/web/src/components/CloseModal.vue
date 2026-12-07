<template>
	<Teleport to="body">
		<div v-if="visible" class="close-overlay" @click.self="onCancel">
			<div
				ref="root"
				class="close-dialog"
				role="dialog"
				aria-modal="true"
				:aria-label="title"
				:aria-describedby="storeUpdate ? 'store-update-close-description' : undefined"
				:data-store-update-confirmation="storeUpdate ? '' : undefined"
				@keydown.stop="onKeydown"
			>
				<div class="close-header">
					<h3 class="close-title">{{ title }}</h3>
					<button
						class="close-x"
						type="button"
						:aria-label="t(dialogActions.cancel)"
						:disabled="busy"
						@click="onCancel"
					>
						&times;
					</button>
				</div>

				<p v-if="storeUpdate" id="store-update-close-description" class="close-message">
					{{ t(closeDialogMessages.updateBody) }}
				</p>
				<p v-else class="close-message">
					{{ t(closeDialogMessages.body) }}
				</p>

				<label v-if="!storeUpdate" class="remember-row">
					<input v-model="remember" type="checkbox" :disabled="busy" />
					<span>{{ t(closeDialogMessages.remember) }}</span>
				</label>

				<div class="close-actions">
					<button ref="cancelButton" class="btn btn-secondary" type="button" :disabled="busy" @click="onCancel">
						{{ t(dialogActions.cancel) }}
					</button>
					<button v-if="!storeUpdate" class="btn btn-secondary" type="button" :disabled="busy" @click="select('tray')">
						{{ t(closeDialogMessages.minimize) }}
					</button>
					<button class="btn btn-danger" type="button" :disabled="busy" @click="select('quit')">
						{{ t(storeUpdate ? (busy ? closeDialogMessages.openingStore : closeDialogMessages.openStoreAndQuit) : closeDialogMessages.quit) }}
					</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { closeDialogMessages, dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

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
const root = ref<HTMLElement | null>(null);
const cancelButton = ref<HTMLButtonElement | null>(null);
const language = useDisplayLanguageStore();
function t(value: LocalizedMessage): string {
	return message(language.locale, value);
}
const title = computed(() => t(props.storeUpdate ? closeDialogMessages.updateTitle : closeDialogMessages.title));
const { onKeydown } = useModalFocus({
	open: () => props.visible,
	root,
	raiseOnOpen: true,
	initial: () => (props.storeUpdate ? cancelButton.value : null),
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
.close-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay-heavy);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 10000;
}

.close-dialog {
	width: 420px;
	max-width: calc(100vw - 48px);
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	box-shadow: var(--nt-shadow);
	padding: 0;
}

.close-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 16px 20px;
	border-bottom: 1px solid var(--nt-border);
}

.close-title {
	margin: 0;
	color: var(--nt-fg);
	font-size: 14px;
	font-weight: 600;
}

.close-x {
	background: transparent;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 18px;
	line-height: 1;
	cursor: pointer;
	padding: 2px 6px;
	border-radius: 4px;
}

.close-x:hover:not(:disabled) {
	color: var(--nt-fg);
	background: var(--nt-border);
}

.close-message {
	margin: 0;
	padding: 18px 20px 12px;
	color: var(--nt-text-secondary);
	font-size: 12px;
	line-height: 1.45;
}

.remember-row {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	margin: 0 20px 18px;
	color: var(--nt-fg);
	font-size: 12px;
	cursor: pointer;
}

.close-actions {
	display: flex;
	justify-content: flex-end;
	gap: 8px;
	padding: 16px 20px;
	border-top: 1px solid var(--nt-border);
}

.btn {
	padding: 6px 12px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	border: none;
	border-radius: 4px;
	cursor: pointer;
	transition:
		background 0.12s,
		opacity 0.12s;
}

.btn:disabled {
	cursor: default;
	opacity: 0.65;
}

.btn-secondary {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.btn-danger {
	background: var(--nt-danger);
	color: var(--nt-danger-fg);
}
</style>
