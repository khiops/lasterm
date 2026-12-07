<template>
	<Teleport to="body">
		<div v-if="visible" class="dialog-overlay" @click.self="$emit('close')">
			<div class="dialog-content">
				<h3 class="dialog-title">{{ t(copy.title) }}</h3>

				<div class="field">
					<label class="field-label">{{ t(copy.program) }}</label>
					<input
						v-model="form.shell"
						class="field-input"
						placeholder="/bin/bash"
					/>
				</div>

				<div class="field">
					<label class="field-label">{{ t(copy.args) }}</label>
					<input
						v-model="argsString"
						class="field-input"
						placeholder="--flag value"
					/>
				</div>

				<div class="field">
					<label class="field-label">{{ t(copy.cwd) }}</label>
					<input
						v-model="form.cwd"
						class="field-input"
						placeholder="~/"
					/>
				</div>

				<div class="field">
					<label class="field-label">{{ t(copy.icon) }}</label>
					<select v-model="form.icon" class="field-select">
						<option value="">{{ t(copy.none) }}</option>
						<option value="terminal">{{ t(copy.terminal) }}</option>
						<option value="cpu">{{ t(copy.cpu) }}</option>
						<option value="database">{{ t(copy.database) }}</option>
						<option value="code">{{ t(copy.code) }}</option>
						<option value="log">{{ t(copy.log) }}</option>
					</select>
				</div>

				<div class="field field--checkbox">
					<label class="field-label">
						<input type="checkbox" v-model="form.directProcess" />
						{{ t(copy.directProcess) }}
					</label>
				</div>

				<div v-if="restartError" class="field-error">{{ typeof restartError === 'string' ? restartError : t(restartError) }}</div>

				<div class="dialog-actions">
					<button class="btn btn-secondary" @click="$emit('close')">
						{{ t(dialogActions.cancel) }}
					</button>
					<button class="btn btn-primary" :disabled="!form.shell?.trim()" @click="onApply">
						{{ t(copy.apply) }}
					</button>
					<button class="btn btn-accent" :disabled="!form.shell?.trim()" @click="onApplyRestart">
						{{ t(copy.applyRestart) }}
					</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { configureCommandMessages as copy } from "../i18n/configure-command-messages.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useChannelsStore } from "../stores/channels.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

const props = defineProps<{
	visible: boolean;
	channelId: string | null;
}>();

const emit = defineEmits<{
	(e: "close"): void;
	(e: "applied"): void;
}>();

const channelsStore = useChannelsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => message(language.locale, key);

const restartError = ref<string | LocalizedMessage | null>(null);

const form = ref({
	shell: "",
	args: [] as string[],
	cwd: "",
	icon: "",
	directProcess: false,
});

const argsString = computed({
	get: () => form.value.args.join(" "),
	set: (val: string) => {
		form.value.args = val.split(/\s+/).filter(Boolean);
	},
});

// Load current channel config when dialog opens
watch(
	() => props.visible,
	(visible) => {
		if (visible && props.channelId) {
			restartError.value = null;
			const ch = channelsStore.channels.find((c) => c.id === props.channelId);
			if (ch) {
				form.value = {
					shell: ch.shell || "",
					args: ch.args ? [...ch.args] : [],
					cwd: ch.cwd || "",
					icon: ch.icon || "",
					directProcess: ch.directProcess || false,
				};
			}
		}
	},
);

async function onApply(): Promise<void> {
	if (!props.channelId) return;
	await channelsStore.updateChannelConfig(props.channelId, {
		icon: form.value.icon || null,
		shell: form.value.shell || null,
		args: form.value.args,
		cwd: form.value.cwd || null,
		direct_process: form.value.directProcess,
	});
	emit("applied");
	emit("close");
}

async function onApplyRestart(): Promise<void> {
	if (!props.channelId) return;
	restartError.value = null;
	const configOk = await channelsStore.updateChannelConfig(props.channelId, {
		icon: form.value.icon || null,
		shell: form.value.shell || null,
		args: form.value.args,
		cwd: form.value.cwd || null,
		direct_process: form.value.directProcess,
	});
	if (!configOk) {
		restartError.value = copy.saveFailed;
		return;
	}
	const restartOk = await channelsStore.restartChannel(props.channelId);
	if (!restartOk) {
		// Why, as the store kept it for the pane. None when nothing failed: the
		// person cancelled the password or passphrase its host asked for, and
		// the dialog stays as it was (#815).
		restartError.value = channelsStore.restartFailures.get(props.channelId)?.reason ?? null;
		return;
	}
	emit("applied");
	emit("close");
}
</script>

<style scoped>
.dialog-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay-heavy);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 10000;
}

.dialog-content {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	padding: 20px;
	min-width: 380px;
	max-width: 480px;
	box-shadow: var(--nt-shadow);
}

.dialog-title {
	margin: 0 0 16px;
	font-size: 14px;
	font-weight: 600;
	color: var(--nt-fg);
}

.field {
	margin-bottom: 12px;
}

.field--checkbox {
	margin-top: 4px;
}

.field-label {
	display: block;
	font-size: 11px;
	font-weight: 600;
	color: var(--nt-text-secondary);
	text-transform: uppercase;
	letter-spacing: 0.06em;
	margin-bottom: 4px;
}

.field--checkbox .field-label {
	display: flex;
	align-items: center;
	gap: 8px;
	text-transform: none;
	font-weight: 400;
	font-size: 12px;
	color: var(--nt-fg);
	cursor: pointer;
}

.field-input,
.field-select {
	width: 100%;
	padding: 6px 8px;
	font-size: 12px;
	font-family: inherit;
	background: var(--nt-tab-bar);
	color: var(--nt-fg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	outline: none;
	transition: border-color 0.15s;
}

.field-input:focus,
.field-select:focus {
	border-color: var(--nt-accent);
}

.field-error {
	font-size: 12px;
	color: var(--nt-badge);
	margin-top: 8px;
	padding: 6px 8px;
	background: rgba(255, 80, 80, 0.1);
	border-radius: 4px;
}

.dialog-actions {
	display: flex;
	gap: 8px;
	justify-content: flex-end;
	margin-top: 16px;
}

.btn {
	padding: 6px 14px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	border: none;
	border-radius: 4px;
	cursor: pointer;
	transition: box-shadow 0.12s;
}

.btn:hover {
	box-shadow: inset 0 0 0 1px currentColor;
}

.btn-secondary {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.btn-primary {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.btn-accent {
	background: var(--nt-green);
	color: var(--nt-green-fg, #11111b);
}
</style>
