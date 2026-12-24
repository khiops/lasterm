
<template>
	<div
		class="font-card surface-row"
		:class="{ 'font-card--selected': selected, 'surface-row--selected': selected }"
	>
		<!-- Choosing the font: a button the size of the card, under its delete control, which a
		     click anywhere else on the card reaches and the keyboard too (#637). -->
		<button
			type="button"
			class="font-card-select"
			:aria-label="family.family"
			:aria-pressed="selected"
			@click="emit('select')"
		></button>
		<div ref="header" class="font-card-header">
			<span class="font-card-name" :style="{ fontFamily: `'${family.family}'` }">
				{{ family.family }}
			</span>
			<AppButton
				v-if="!confirmDelete"
				kind="quiet"
				size="small"
				icon
				class="font-card-delete"
				:title="text(copy.deleteFont)"
				:label="text(copy.deleteFamily, { name: family.family })"
				@click.stop="askDelete"
			>
				<AppIcon name="trash" />
			</AppButton>
			<!-- "Cancel" stands under the pointer, so that a double click on the bin deletes nothing. -->
			<div v-else class="font-card-confirm">
				<span class="font-card-confirm-label">{{ text(copy.deleteQuestion) }}</span>
				<AppButton
					kind="danger"
					size="small"
					class="font-card-confirm-btn font-card-confirm-btn--danger"
					@click.stop="emit('delete')"
				>
					{{ text(copy.delete) }}
				</AppButton>
				<AppButton size="small" class="font-card-confirm-btn font-card-confirm-cancel" @click.stop="cancelDelete">
					{{ text(copy.cancel) }}
				</AppButton>
			</div>
		</div>
		<div class="font-card-preview" :style="{ fontFamily: `'${family.family}'` }">
			{{ previewText ?? DEFAULT_PREVIEW }}
		</div>
	</div>
</template>

<script setup lang="ts">
import { nextTick, ref } from "vue";
import type { FontFamily } from "@lasterm/shared";
import { giveLostKeyboardBack } from "../../composables/useModalFocus.js";
import { fontPickerMessages as copy } from "../../i18n/font-picker-messages.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";

const DEFAULT_PREVIEW = "$ ls -la ~/.config 0123456789";

const props = defineProps<{
	family: FontFamily;
	selected: boolean;
	previewText?: string;
}>();

const emit = defineEmits<{
	select: [];
	delete: [];
}>();

const confirmDelete = ref(false);
const header = ref<HTMLElement | null>(null);

// The bin and its question replace each other: the question opens on "Cancel", which gives the
// keyboard back to the bin (#1441).
function askDelete(): void {
	confirmDelete.value = true;
	keyboardTo(".font-card-confirm-cancel");
}

function cancelDelete(): void {
	confirmDelete.value = false;
	keyboardTo(".font-card-delete");
}

function keyboardTo(button: string): void {
	void nextTick(() => giveLostKeyboardBack(header.value?.querySelector(button) ?? null));
}

const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}
</script>

<style scoped>
.font-card {
	position: relative;
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 10px 12px;
	border: 1px solid var(--s-line);
	border-radius: 8px;
	cursor: pointer;
}

.font-card--selected {
	border-color: var(--s-mark);
}

.font-card-select {
	position: absolute;
	inset: 0;
	width: 100%;
	height: 100%;
	margin: 0;
	padding: 0;
	border: none;
	border-radius: inherit;
	background: transparent;
	cursor: pointer;
}

.font-card-select:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 2px;
}

/* The name and the preview let clicks through to the card's button; the delete control does not. */
.font-card-header,
.font-card-preview {
	pointer-events: none;
}

.font-card-delete,
.font-card-confirm {
	position: relative;
	z-index: 1;
	pointer-events: auto;
}

.font-card-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	min-height: 24px;
}

.font-card-name {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	color: var(--s-text);
	font-size: 13px;
	font-weight: 600;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.font-card-delete {
	opacity: 0;
	transition: opacity 0.15s ease;
}

/* Shown with the card under the mouse, and whenever the keyboard is on the card or on it. */
.font-card:hover .font-card-delete,
.font-card:focus-within .font-card-delete {
	opacity: 1;
}

/* On the ground itself: over the card's wash, the buttons' own would add up to it. */
.font-card-confirm {
	display: flex;
	flex-shrink: 0;
	align-items: center;
	gap: 6px;
	padding-left: 8px;
	border-radius: 6px;
	background: var(--s-ground);
}

.font-card-confirm-label {
	color: var(--s-text);
	font-size: 12px;
}

.font-card-preview {
	overflow: hidden;
	font-size: 12px;
	line-height: 1.5;
	text-overflow: ellipsis;
	white-space: nowrap;
}
</style>
