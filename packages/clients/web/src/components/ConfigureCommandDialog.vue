<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="configure-command"
			role="dialog"
			aria-modal="true"
			:title="t(copy.title)"
			:layer="10000"
			:width="480"
			@backdrop="$emit('close')"
			@keydown="onKeydown"
		>
			<div class="fields">
				<div class="field">
					<label for="command-program">{{ t(copy.program) }}</label>
					<input
						id="command-program"
						v-model="form.shell"
						:readonly="loading"
						class="field-input app-field"
						aria-describedby="command-program-hint"
					/>
					<p id="command-program-hint" class="field-hint text-soft">{{ t(copy.programHint) }}</p>
				</div>

				<div class="field">
					<label for="command-args">{{ t(copy.args) }}</label>
					<input
						id="command-args"
						v-model="argsString"
						:readonly="loading"
						class="field-input app-field"
						placeholder="--flag value"
					/>
				</div>

				<div class="field">
					<label for="command-cwd">{{ t(copy.cwd) }}</label>
					<input
						id="command-cwd"
						v-model="form.cwd"
						:readonly="loading"
						class="field-input app-field"
						placeholder="~/"
					/>
				</div>

				<div class="field">
					<label for="command-icon">{{ t(copy.icon) }}</label>
					<select id="command-icon" v-model="form.icon" class="app-field" :disabled="loading">
						<option value="">{{ t(copy.none) }}</option>
						<option value="terminal">{{ t(copy.terminal) }}</option>
						<option value="cpu">{{ t(copy.cpu) }}</option>
						<option value="database">{{ t(copy.database) }}</option>
						<option value="code">{{ t(copy.code) }}</option>
						<option value="log">{{ t(copy.log) }}</option>
					</select>
				</div>

				<label class="app-check">
					<input type="checkbox" v-model="form.directProcess" :disabled="loading" />
					{{ t(copy.directProcess) }}
				</label>
			</div>

			<template #buttons>
				<div v-if="restartError" class="field-error text-error" role="alert">{{ typeof restartError === 'string' ? restartError : t(restartError) }}</div>
				<AppButton size="large" class="btn-cancel" @click="$emit('close')">
					{{ t(dialogActions.cancel) }}
				</AppButton>
				<AppButton
					size="large"
					class="btn-restart"
					:disabled="loading"
					@click="onApplyRestart"
				>
					{{ t(copy.applyRestart) }}
				</AppButton>
				<AppButton
					size="large"
					kind="main"
					class="btn-primary"
					:disabled="loading"
					@click="onApply"
				>
					{{ t(copy.apply) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { configureCommandMessages as copy } from "../i18n/configure-command-messages.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useChannelsStore } from "../stores/channels.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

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

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown } = useModalFocus({
	open: () => props.visible,
	root: computed(() => frame.value?.card ?? null),
	close: () => emit("close"),
});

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

/** What the fields hold is not yet, or could not be, the terminal's own: nothing applies it. */
const loading = ref(false);
let opening = 0;
/** Whether the terminal ran when the dialog opened. */
let running = false;

// Load the channel's config when the dialog opens. A terminal of a host that is not in view is
// asked of the hub: until it answers, the fields are empty and applying them would lose its own.
watch(
	() => props.visible,
	async (visible) => {
		const mine = ++opening;
		if (!visible || !props.channelId) return;
		restartError.value = null;
		loading.value = true;
		form.value = { shell: "", args: [], cwd: "", icon: "", directProcess: false };
		const { channelId } = props;
		const ch =
			channelsStore.channels.find((c) => c.id === channelId) ??
			(await channelsStore.fetchChannel(channelId));
		if (mine !== opening) return;
		if (ch === null) {
			restartError.value = copy.loadFailed;
			return;
		}
		form.value = {
			shell: ch.shell || "",
			args: ch.args ? [...ch.args] : [],
			cwd: ch.cwd || "",
			icon: ch.icon || "",
			directProcess: ch.directProcess || false,
		};
		running = ch.status !== "dead";
		loading.value = false;
	},
);

/** The program to save, or null for the agent's default shell: an empty field, or spaces alone. */
function program(): string | null {
	return form.value.shell.trim() === "" ? null : form.value.shell;
}

async function onApply(): Promise<void> {
	const { channelId } = props;
	const mine = opening;
	if (!channelId) return;
	await channelsStore.updateChannelConfig(channelId, {
		icon: form.value.icon || null,
		shell: program(),
		args: form.value.args,
		cwd: form.value.cwd || null,
		direct_process: form.value.directProcess,
	});
	if (mine !== opening) return;
	emit("applied");
	emit("close");
}

async function onApplyRestart(): Promise<void> {
	// The dialog can be closed, and opened on another terminal, before the hub answers.
	const { channelId } = props;
	const mine = opening;
	const wasRunning = running;
	if (!channelId) return;
	restartError.value = null;
	const configOk = await channelsStore.updateChannelConfig(channelId, {
		icon: form.value.icon || null,
		shell: program(),
		args: form.value.args,
		cwd: form.value.cwd || null,
		direct_process: form.value.directProcess,
	});
	if (!configOk) {
		if (mine === opening) restartError.value = copy.saveFailed;
		return;
	}
	const restartOk = await channelsStore.restartChannel(
		channelId,
		channelsStore.channelHostMap.get(channelId),
		{ running: wasRunning },
	);
	if (mine !== opening) return;
	if (!restartOk) {
		// Why, as the store kept it for the pane. None when nothing failed: the
		// person cancelled the password or passphrase its host asked for, and
		// the dialog stays as it was (#815).
		restartError.value = channelsStore.restartFailures.get(channelId)?.reason ?? null;
		return;
	}
	emit("applied");
	emit("close");
}
</script>

<style scoped>
.fields {
	display: grid;
	gap: 14px;
}

.field {
	display: grid;
	gap: 5px;
	font-size: 12px;
}

.field-hint {
	margin: 0;
}

/* Why the restart failed, above the buttons that retry it, on a line of its own. */
.field-error {
	flex: 1 0 100%;
	max-height: 9em;
	overflow: auto;
	font-size: 12px;
	overflow-wrap: anywhere;
}
</style>
