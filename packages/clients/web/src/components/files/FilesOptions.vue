<template>
	<!-- Options (#836): the file transfer settings of the attached host, as they hold for its
	     terminal, each with where its value comes from. A change asks its scope first. -->
	<section class="files-options">
		<button
			type="button"
			class="files-options__toggle surface-row"
			:aria-expanded="expanded"
			:aria-controls="bodyId"
			@click="filesPanel.setOptionsExpanded(!expanded)"
		>
			<FilesIcon :name="expanded ? 'chevron-down' : 'chevron-right'" />
			<span v-if="expanded">
				<InlineMessage :value="filesOptionsMessages.optionsFor">
					<template #host><span class="files-options__for">{{ hostLabel }}</span></template>
				</InlineMessage>
			</span>
			<span v-else>{{ summary }}</span>
		</button>
		<div v-if="expanded" :id="bodyId" class="files-options__body">
			<div
				v-for="row in scopedRows"
				:key="row.key"
				class="files-option"
				:class="{ 'files-option--dim': row.dim !== null }"
			>
				<div class="files-option__line">
					<div class="files-option__text">
						<label :id="`${bodyId}-${row.key}`" :for="`${bodyId}-${row.key}-control`" class="files-option__label">
							{{ row.label }}
						</label>
						<span class="files-option__source">
							{{ pending?.key === row.key ? t('unsaved') : row.source }}
							<template v-if="row.dim !== null"> · {{ row.dim }}</template>
						</span>
					</div>
					<select
						v-if="row.key === 'transferOnConflict'"
						:id="`${bodyId}-${row.key}-control`"
						:ref="(el) => setControl(row.key, el)"
						class="files-option__select app-field"
						:value="shownValue(row.key)"
						@change="ask(row.key, ($event.target as HTMLSelectElement).value)"
					>
						<option v-for="(label, value) in transferConflictLabels" :key="value" :value="value">{{ message(language.locale, label) }}</option>
					</select>
					<label v-else class="app-switch">
						<input
							:id="`${bodyId}-${row.key}-control`"
							:ref="(el) => setControl(row.key, el)"
							type="checkbox"
							role="switch"
							:aria-labelledby="`${bodyId}-${row.key}`"
							:checked="shownValue(row.key) === true"
							@change="ask(row.key, ($event.target as HTMLInputElement).checked)"
						/>
						<span class="app-switch__track" />
					</label>
				</div>
				<!-- "Keep this for": nothing is written before a scope is chosen. Esc puts the control
				     back; the window leaves this Esc to it. -->
				<div
					v-if="pending?.key === row.key"
					ref="question"
					class="files-scope app-float surface-float"
					role="group"
					:aria-label="t('keepNamed', { option: row.label, value: optionValueText(pending.value, language.locale) })"
					data-own-escape
					@keydown.esc.prevent.stop="cancel"
				>
					<p class="files-scope__ask">{{ t('keep', { value: optionValueText(pending.value, language.locale) }) }}</p>
					<p v-for="choice in choicesThatDrop" :key="choice.scope" class="files-scope__drops">
						{{ choice.drops }}
					</p>
					<div class="files-scope__choices">
						<AppButton size="small" :disabled="saving" @click="cancel">{{ message(language.locale, dialogActions.cancel) }}</AppButton>
						<AppButton
							v-for="choice in choices"
							:key="choice.scope"
							size="small"
							:kind="choice.scope === 'host' ? 'main' : 'ordinary'"
							class="files-scope__choice"
							:disabled="saving"
							@click="choose(choice.scope)"
						>
							<span class="files-scope__name">{{ choice.label }}</span>
						</AppButton>
					</div>
				</div>
			</div>
			<div v-for="row in windowRows" :key="row.key" class="files-option">
				<div class="files-option__line">
					<div class="files-option__text">
						<label :id="`${bodyId}-${row.key}`" :for="`${bodyId}-${row.key}-control`" class="files-option__label">{{ row.label }}</label>
						<span class="files-option__source">{{ t('everywhereOnly') }}</span>
					</div>
					<label class="app-switch">
						<input
							:id="`${bodyId}-${row.key}-control`"
							type="checkbox"
							role="switch"
							:aria-labelledby="`${bodyId}-${row.key}`"
							:checked="row.value"
							@change="saveWindowOption(row.key, ($event.target as HTMLInputElement).checked)"
						/>
						<span class="app-switch__track" />
					</label>
				</div>
			</div>
			<AppButton kind="quiet" size="small" class="files-options__all" @click="openSettings">
				{{ t('all') }}
			</AppButton>
		</div>
	</section>
</template>

<script setup lang="ts">
import {
	type CascadeResponse,
	DEFAULT_PROFILE,
	DEFAULT_TRANSFER_CONFIG,
	planProfileWrite,
	type ProfileWriteScope,
	type TransferOnConflict,
} from "@lasterm/shared";
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from "vue";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { filesOptionsMessages, scopedOptionMessages, transferConflictLabels } from "../../i18n/files-options-messages.js";
import { message } from "../../i18n/messages.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useSettingsStore } from "../../stores/settings.js";
import { useToastStore } from "../../stores/toast.js";
import {
	optionSource,
	optionSourceDescription,
	optionsSummary,
	optionValueText,
	SCOPED_OPTION_KEYS,
	type ScopedOptionKey,
	scopeChoices,
} from "../../utils/files-panel.js";
import AppButton from "../AppButton.vue";
import InlineMessage from "../InlineMessage.vue";
import FilesIcon from "./FilesIcon.vue";

const props = defineProps<{
	hostId: string | null;
	channelId: string | null;
	hostLabel: string;
	/** Verify applies to this host: it is reached over SSH commands, offering no SFTP. */
	verifyApplies: boolean;
	/** Why it does not, when it does not. */
	verifyReason: string;
}>();

const configStore = useConfigStore();
const language = useDisplayLanguageStore();
const filesPanel = useFilesPanelStore();
const settingsStore = useSettingsStore();
const bodyId = useId();

const expanded = computed(() => filesPanel.optionsExpanded);

function t(key: keyof typeof filesOptionsMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, filesOptionsMessages[key], parameters);
}

/** A change made on a row, which waits for its scope. */
const pending = ref<{ key: ScopedOptionKey; value: unknown } | null>(null);
const saving = ref(false);

// ─── The cascade, read for the attached terminal ─────────────────────────────

const cascade = ref<CascadeResponse | null>(null);
let sequence = 0;

async function readLayers(): Promise<void> {
	const mine = ++sequence;
	const read = await configStore.readCascade({ hostId: props.hostId, channelId: props.channelId });
	if (mine === sequence) cascade.value = read;
}

watch(
	() => [props.hostId, props.channelId] as const,
	() => {
		pending.value = null;
		void readLayers();
	},
	{ immediate: true },
);

// A value changed in Settings, in another window or through the API arrives as CONFIG_CHANGED,
// which every window turns into this event; a write made here raises it too.
let unsubscribe: (() => void) | null = null;
onMounted(() => {
	unsubscribe = configStore.onProfileChange((event) => {
		if (
			event.scope === "global" ||
			(event.scope === "host" && event.hostId === props.hostId) ||
			(event.scope === "channel" && event.channelId === props.channelId)
		) {
			void readLayers();
		}
	});
});
onUnmounted(() => unsubscribe?.());

function effective(key: ScopedOptionKey): unknown {
	return cascade.value?.terminal.resolved[key] ?? DEFAULT_PROFILE[key];
}

// ─── The rows ────────────────────────────────────────────────────────────────

const scopedRows = computed(() => {
	const layers = {
		global: cascade.value?.terminal.global,
		host: cascade.value?.terminal.host,
		channel: cascade.value?.terminal.channel,
	};
	return SCOPED_OPTION_KEYS.map((key) => ({
		key,
		label: message(language.locale, scopedOptionMessages[key]),
		source: optionSourceDescription(optionSource(layers, key), props.hostLabel, language.locale),
		dim: key === "transferVerify" && !props.verifyApplies ? props.verifyReason : null,
	}));
});

const transfer = computed(() => ({ ...DEFAULT_TRANSFER_CONFIG, ...configStore.uiConfig.transfer }));

const windowRows = computed(() => [
	{ key: "showHidden" as const, label: t("showHidden"), value: transfer.value.showHidden },
	{
		key: "openOnDrag" as const,
		label: t("openOnDrag"),
		value: transfer.value.openOnDrag,
	},
]);

const summary = computed(() =>
	optionsSummary({
		onConflict: effective("transferOnConflict") as TransferOnConflict,
		followCwd: effective("transferFollowCwd") === true,
		verify: effective("transferVerify") === true,
		verifyApplies: props.verifyApplies,
	}, language.locale),
);

// ─── A change asks its scope ─────────────────────────────────────────────────

const question = ref<HTMLElement[] | HTMLElement | null>(null);
const controls = new Map<ScopedOptionKey, HTMLElement>();

function setControl(key: ScopedOptionKey, el: unknown): void {
	if (el instanceof HTMLElement) controls.set(key, el);
	else controls.delete(key);
}

function shownValue(key: ScopedOptionKey): unknown {
	return pending.value?.key === key ? pending.value.value : effective(key);
}

const target = computed(() => ({ hostId: props.hostId, channelId: props.channelId }));
const layers = computed(() => ({
	host: cascade.value?.terminal.host,
	channel: cascade.value?.terminal.channel,
}));

/** Everywhere, then the host: the usual answer comes last. */
const choices = computed(() =>
	pending.value === null
		? []
		: scopeChoices(
				pending.value.key,
				pending.value.value,
				target.value,
				layers.value,
				props.hostLabel,
				language.locale,
			).reverse(),
);
const choicesThatDrop = computed(() => choices.value.filter((choice) => choice.drops !== null));

/** A control changed: the question comes right under its row, with the keyboard on its last button. */
function ask(key: ScopedOptionKey, value: unknown): void {
	if (value === effective(key) && pending.value?.key !== key) return;
	pending.value = value === effective(key) ? null : { key, value };
	if (pending.value !== null) void nextTick(enterQuestion);
}

function enterQuestion(): void {
	const group = Array.isArray(question.value) ? question.value[0] : question.value;
	[...(group?.querySelectorAll<HTMLElement>("button") ?? [])].at(-1)?.focus({ preventScroll: true });
	// Whole: the button alone in view would lie over the title.
	group?.scrollIntoView({ block: "nearest" });
}

/** Cancel, or Esc: nothing written, the control shows the value again, the keyboard on it. */
function cancel(): void {
	const key = pending.value?.key;
	pending.value = null;
	if (key !== undefined) void nextTick(() => controls.get(key)?.focus());
}

async function choose(scope: ProfileWriteScope): Promise<void> {
	const change = pending.value;
	if (change === null || saving.value) return;
	const plan = planProfileWrite(change.key, change.value, scope, target.value, layers.value);
	if (plan === null) return;
	saving.value = true;
	const ok = await configStore.saveProfileWrite(plan);
	if (!ok) useToastStore().show("error", t("saveFailed", { option: message(language.locale, scopedOptionMessages[change.key]) }));
	await readLayers();
	saving.value = false;
	const next = pending.value;
	if (next !== change) {
		// Another option changed meanwhile: its question stays, and its buttons take the keyboard
		// only now, unless it has gone on elsewhere.
		await nextTick();
		if (next !== null && document.activeElement === controls.get(next.key)) enterQuestion();
		return;
	}
	pending.value = null;
	void nextTick(() => controls.get(change.key)?.focus());
}

/** The window's own options are global only, and apply at once. */
function saveWindowOption(key: "showHidden" | "openOnDrag", value: boolean): void {
	void configStore.saveUiSettings("transfer", { [key]: value }).then((ok) => {
		if (!ok) useToastStore().show("error", t("saveWindowFailed"));
	});
}

function openSettings(): void {
	settingsStore.openAt({
		category: "transfer",
		scope: "host",
		hostId: props.hostId,
		channelId: props.channelId,
	});
}
</script>

<style scoped>
.files-options {
	border-top: 1px solid var(--s-line);
	min-height: 0;
	/* In a very low panel, the height a question's title and buttons need, or what there is. */
	max-height: max(45%, 120px);
	overflow-y: auto;
}

.files-options__toggle {
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
	height: 30px;
	padding: 0 12px;
	border: none;
	font: inherit;
	font-size: 12px;
	text-align: left;
	cursor: pointer;
}

.files-options__toggle > span {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.files-options__for {
	color: var(--s-text);
	font-weight: 600;
}

.files-options__body {
	padding: 0 12px 10px;
}

.files-option {
	padding: 6px 0;
}

.files-option__line {
	display: flex;
	align-items: center;
	gap: 12px;
}

.files-option__text {
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 1px;
	overflow-wrap: anywhere;
}

.files-option__label {
	font-size: 12px;
	color: var(--s-text);
}

/* Without effect on this host: still changeable, its reason beside where its value comes from. */
.files-option--dim .files-option__label {
	color: var(--s-soft);
}

.files-option__source {
	font-size: 11px;
	color: var(--s-soft);
}

.files-option__select {
	flex-shrink: 0;
	max-width: 130px;
}

.files-scope {
	display: grid;
	gap: 8px;
	margin: 6px 0 2px;
	padding: 12px;
	border-radius: 10px;
}

/* Between them the question scrolls: its title and its buttons stay in view. */
.files-scope__ask,
.files-scope__choices {
	position: sticky;
	border-radius: 10px;
	background: var(--s-ground);
}

.files-scope__ask {
	top: 0;
	margin: 0;
	padding: 4px 0;
	font-size: 12px;
	font-weight: 600;
	overflow-wrap: anywhere;
}

.files-scope__choices {
	bottom: 0;
	padding: 4px 0;
	display: flex;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 6px;
}

.files-scope .files-scope__choice {
	max-width: 100%;
}

/* A host's name can be long. */
.files-scope__name {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	line-height: 1.35;
}

.files-scope__drops {
	margin: 0;
	font-size: 11px;
	color: var(--s-soft);
	overflow-wrap: anywhere;
}

.files-options__all {
	margin: 6px 0 0 -8px;
}
</style>
