<template>
	<Teleport to="body">
		<DialogFrame
			ref="frame"
			class="rec-dialog"
			role="dialog"
			aria-modal="true"
			:title="copyLanguage(recordingsMessages.title)"
			:layer="9000"
			:width="640"
			@backdrop="emit('close')"
			@keydown="onKeydown"
		>
			<p class="rec-usage" :class="full ? 'rec-usage--full text-error' : 'text-soft'">{{ usageText }}</p>
			<p class="rec-note">{{ copyLanguage(recordingsMessages.privacy) }}</p>

			<ul v-if="recordings.rows.length > 0" class="rec-list">
				<li v-for="row in recordings.rows" :key="row.id" class="rec-row" :data-recording="row.id">
					<div class="rec-row__main">
						<span class="rec-row__title">
							<span v-if="row.ended_at === null" class="rec-row__live" role="img" :aria-label="copyLanguage(recordingsMessages.live)" />
							{{ row.title || copyLanguage(recordingsMessages.terminal) }}
						</span>
						<span class="rec-row__meta">
							{{ row.host_label }} · {{ started(row.started_at) }} · {{ duration(row.duration_ms) }} · {{ size(row.bytes) }}
						</span>
					</div>
					<div v-if="discarding === row.id" class="rec-row__actions rec-row__confirm" role="group" :aria-label="message(language.locale, recordingsMessages.discardTitle, { name: row.title || copyLanguage(recordingsMessages.terminal) })">
						<span class="rec-row__ask">{{ copyLanguage(recordingsMessages.discardWarning) }}</span>
						<AppButton size="large" class="rec-keep" @click="keep(row)">{{ copyLanguage(recordingsMessages.keep) }}</AppButton>
						<AppButton size="large" kind="danger" class="btn-danger" @click="confirmDiscard(row)">{{ copyLanguage(recordingsMessages.discard) }}</AppButton>
					</div>
					<div v-else class="rec-row__actions">
						<AppButton @click="replay(row)">{{ copyLanguage(recordingsMessages.replay) }}</AppButton>
						<AppButton @click="save(row)">{{ copyLanguage(recordingsMessages.save) }}</AppButton>
						<AppButton class="rec-discard" @click="askDiscard(row)">{{ copyLanguage(recordingsMessages.discard) }}</AppButton>
					</div>
				</li>
			</ul>
			<p v-else class="rec-empty">{{ copyLanguage(recordingsMessages.empty) }}</p>
			<p
				v-if="fileError"
				:key="fileError"
				class="rec-file-error text-error"
				role="alert"
				@vue:mounted="showError"
			>{{ fileError }}</p>

			<template #buttons>
				<AppButton size="large" class="rec-close" @click="emit('close')">{{ copyLanguage(recordingsMessages.close) }}</AppButton>
				<AppButton size="large" class="rec-open" @click="fileInput?.click()">{{ copyLanguage(recordingsMessages.open) }}</AppButton>
				<input ref="fileInput" type="file" accept=".cast" class="rec-file" @change="onFile" />
			</template>
		</DialogFrame>

		<CastPlayer v-if="playing" :chunks="playing.chunks" :title="playing.title" @close="playing = null" />
	</Teleport>
</template>

<script setup lang="ts">
import { formatCount, message, type LocalizedMessage } from "../i18n/messages.js";
import { recordingsMessages } from "../i18n/recordings-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { CAST_FILE_MAX_BYTES } from "@lasterm/shared";
import { computed, nextTick, onMounted, onUnmounted, ref, type VNode } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { type RecordingRow, useRecordingsStore } from "../stores/recordings.js";
import { useToastStore } from "../stores/toast.js";
import { formatSize } from "../utils/files-panel.js";
import { fileChunks } from "../utils/cast-parse.js";
import { topModalDialog } from "../utils/focusable.js";
import AppButton from "./AppButton.vue";
import CastPlayer from "./CastPlayer.vue";
import DialogFrame from "./DialogFrame.vue";

const usageText = computed(() => {
	const usage = message(language.locale, recordingsMessages.usage, { used: size(recordings.usedBytes), total: size(recordings.capBytes) });
	return full.value ? message(language.locale, recordingsMessages.full, { usage }) : usage;
});

const language = useDisplayLanguageStore();
const copyLanguage = (key: LocalizedMessage) => message(language.locale, key);
const dateFormat = computed(() => new Intl.DateTimeFormat(language.formatLocale, {
	dateStyle: "medium",
	timeStyle: "short",
}));

const emit = defineEmits<{ close: [] }>();

const recordings = useRecordingsStore();
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
const fileInput = ref<HTMLInputElement | null>(null);
const fileError = ref<string | null>(null);
/** The row asking whether to discard it, inline: no dialog over the dialog. */
const discarding = ref<string | null>(null);
const playing = ref<{ chunks: () => AsyncIterable<string>; title: string } | null>(null);
const opened = ref(false);
let returnTo: Element | null = null;

const full = computed(() => recordings.capBytes > 0 && recordings.usedBytes >= recordings.capBytes);

const { onKeydown } = useModalFocus({
	open: () => opened.value,
	root,
	// With no recording, what there is to do is to open a file.
	initial: () =>
		recordings.rows.length === 0 ? (root.value?.querySelector<HTMLElement>(".rec-open") ?? null) : null,
	close: () => {
		if (playing.value === null) emit("close");
	},
});

onMounted(() => {
	returnTo = document.activeElement;
	opened.value = true;
	void recordings.refresh();
});

onUnmounted(() => {
	if (returnTo instanceof HTMLElement && returnTo.isConnected) returnTo.focus();
});

function size(bytes: number): string {
	return formatSize(bytes, language.formatLocale);
}

function duration(ms: number): string {
	const s = Math.round(ms / 1000);
	const count = (value: number) => formatCount(language.formatLocale, value);
	if (s < 60) return `${count(s)} s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${count(m)} min ${count(s % 60)} s` : `${count(Math.floor(m / 60))} h ${count(m % 60)} min`;
}

function started(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? "" : dateFormat.value.format(date);
}

/** The player reads the export part by part, with GETs only: replaying never stops a recording. */
function replay(row: RecordingRow): void {
	playing.value = { chunks: () => recordings.castParts(row.id), title: row.title || copyLanguage(recordingsMessages.terminal) };
}

/** The save dialog opens in this click, before any request. */
function save(row: RecordingRow): void {
	void recordings.save({ id: row.id, title: row.title, startedAt: row.started_at }, row.ended_at === null);
}

function askDiscard(row: RecordingRow): void {
	discarding.value = row.id;
	focusInRow(row, ".rec-keep");
}

function keep(row: RecordingRow): void {
	discarding.value = null;
	focusInRow(row, ".rec-discard");
}

/** The question takes the place of the row's buttons, then they take its own: the keyboard follows. */
function focusInRow(row: RecordingRow, selector: string): void {
	void nextTick(() => {
		root.value
			?.querySelector<HTMLElement>(`[data-recording="${CSS.escape(row.id)}"] ${selector}`)
			?.focus();
	});
}

/** A refusal comes under what scrolls: bring it into view. */
function showError({ el }: VNode): void {
	(el as HTMLElement).scrollIntoView({ block: "nearest" });
}

async function confirmDiscard(row: RecordingRow): Promise<void> {
	keep(row);
	if (!(await recordings.discard(row.id))) {
		useToastStore().show("error", copyLanguage(recordingsMessages.discardFailed));
	}
	await nextTick();
	// The row has gone with the keyboard: Escape and Tab go on working from Close.
	if (document.activeElement === document.body && topModalDialog() === root.value) {
		root.value?.querySelector<HTMLElement>(".rec-close")?.focus();
	}
}

async function onFile(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	input.value = "";
	fileError.value = null;
	if (!file) return;
	if (file.size > CAST_FILE_MAX_BYTES) {
		fileError.value = copyLanguage(recordingsMessages.tooLarge);
		return;
	}
	playing.value = { chunks: () => fileChunks(file), title: file.name };
}
</script>

<style scoped>
.rec-usage {
	margin: 0 0 6px;
	font-size: 12px;
	font-variant-numeric: tabular-nums;
}

.rec-usage--full {
	font-weight: 600;
}

.rec-note {
	margin: 0;
	color: var(--s-soft);
}

.rec-list {
	margin: 14px 0 0;
	padding: 0;
	list-style: none;
	border-top: 1px solid var(--s-line);
}

.rec-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px 12px;
	padding: 10px 0;
}

.rec-row + .rec-row {
	border-top: 1px solid var(--s-line);
}

.rec-row__main {
	display: flex;
	flex: 1 1 200px;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
}

.rec-row__live {
	display: inline-block;
	width: 7px;
	height: 7px;
	margin-right: 4px;
	border-radius: 50%;
	background: var(--s-danger);
	vertical-align: middle;
}

.rec-row__meta {
	color: var(--s-soft);
	font-size: 12px;
	font-variant-numeric: tabular-nums;
}

.rec-row__actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
}

.rec-row__ask {
	color: var(--s-soft);
}

.rec-empty {
	margin: 14px 0 0;
	color: var(--s-soft);
}

.rec-file {
	display: none;
}

.rec-file-error {
	margin: 12px 0 0;
}
</style>
