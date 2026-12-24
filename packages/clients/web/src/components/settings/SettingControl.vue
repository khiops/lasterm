<template>
	<div class="setting-control">
		<input
			v-if="type === 'text'"
			type="text"
			class="control-text app-field"
			:aria-labelledby="labelledBy"
			:aria-describedby="describedBy"
			:value="modelValue"
			:disabled="disabled"
			:placeholder="placeholder"
			@input="onInput"
		/>

		<input
			v-else-if="type === 'number'"
			type="number"
			class="control-number app-field"
			:aria-labelledby="labelledBy"
			:aria-describedby="describedBy"
			:value="modelValue"
			:min="min"
			:max="max"
			:step="step"
			:disabled="disabled"
			@input="commitOnChange || onInput($event)"
			@change="commitOnChange && onNumberCommitted($event)"
		/>

		<select
			v-else-if="type === 'select'"
			:id="controlId"
			class="control-select app-field"
			:aria-labelledby="labelledBy"
			:aria-describedby="describedBy"
			:value="modelValue"
			:disabled="disabled"
			@change="onSelectChange"
		>
			<option
				v-for="opt in options"
				:key="String(opt.value)"
				:disabled="opt.disabled"
				:lang="opt.lang"
				:value="opt.value"
			>
				{{ opt.label }}
			</option>
		</select>

		<!-- A switch (#637): the checkbox covers the track, so it has a box, takes the click, and
		     is what the keyboard reaches; Space turns it, as a checkbox's own key. -->
		<label v-else-if="type === 'toggle'" class="control-toggle app-switch">
			<input
				type="checkbox"
				role="switch"
				:checked="Boolean(modelValue)"
				:disabled="disabled"
				:aria-labelledby="labelledBy"
				:aria-describedby="describedBy"
				@change="onToggleChange"
			/>
			<span class="app-switch__track" />
		</label>

		<div v-else-if="type === 'range'" class="control-range-wrapper">
			<input
				type="range"
				class="control-range app-range"
				:aria-labelledby="labelledBy"
				:aria-describedby="describedBy"
				:value="modelValue"
				:min="min"
				:max="max"
				:step="step"
				:disabled="disabled"
				@input="onInput"
			/>
			<span class="range-value">{{ modelValue }}</span>
		</div>

		<input
			v-else-if="type === 'color'"
			type="color"
			class="control-color app-field"
			:aria-labelledby="labelledBy"
			:aria-describedby="describedBy"
			:value="modelValue"
			:disabled="disabled"
			@input="onInput"
		/>

		<div v-else-if="type === 'font'" class="control-font">
			<AppButton
				:id="fontTriggerId"
				class="control-font-trigger"
				:disabled="disabled"
				:aria-labelledby="labelledBy === undefined ? undefined : `${labelledBy} ${fontTriggerId}`"
				:aria-describedby="describedBy"
				aria-haspopup="dialog"
				@click="showFontPicker = true"
			>
				{{ modelValue || message(language.locale, settingsMessages.defaultFont) }}
			</AppButton>
			<FontPicker
				:show="showFontPicker"
				:model-value="modelValue as string | undefined"
				@update:model-value="onFontSelect"
				@close="showFontPicker = false"
			/>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, inject, ref, useId } from "vue";
import { message } from "../../i18n/messages.js";
import { settingsMessages } from "../../i18n/settings-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import AppButton from "../AppButton.vue";
import FontPicker from "./FontPicker.vue";
import { SETTING_ROW_LABEL_ID, SETTING_ROW_STATE_ID } from "./settingRowLabel.js";

const props = defineProps<{
	modelValue: unknown;
	type: "text" | "number" | "select" | "toggle" | "range" | "color" | "font";
	options?: { disabled?: boolean; label: string; value: string | number; lang?: string }[];
	controlId?: string;
	confirmSelection?: boolean;
	min?: number;
	max?: number;
	step?: number;
	/** The value shown is another scope's: this one has none of its own. */
	inherited?: boolean;
	disabled?: boolean;
	/** A number is given once the field is left or Enter pressed, never while it is typed. */
	commitOnChange?: boolean;
	placeholder?: string;
	/** What names the control outside a setting row, and what describes it: ids. */
	labelIds?: string;
	descriptionIds?: string;
}>();

const emit = defineEmits<{
	"update:modelValue": [value: unknown];
}>();

const language = useDisplayLanguageStore();

/** The label of the row the control is in, which names it (#637); outside a row, its `labelIds`. */
const rowLabelId = inject(SETTING_ROW_LABEL_ID, undefined);
const labelledBy = computed(() => props.labelIds ?? rowLabelId);
const rowStateId = inject(SETTING_ROW_STATE_ID, undefined);
const describedBy = computed(
	() => [props.descriptionIds, rowStateId?.value].filter(Boolean).join(" ") || undefined,
);
const fontTriggerId = `font-trigger-${useId()}`;

function onInput(event: Event): void {
	const target = event.target as HTMLInputElement;
	const inputType = target.type;
	if (inputType === "number" || inputType === "range") {
		const parsed = Number.parseFloat(target.value);
		emit("update:modelValue", Number.isNaN(parsed) ? target.value : parsed);
	} else {
		emit("update:modelValue", target.value);
	}
}

/** What is not a whole number of the range changes nothing: the field shows the value kept. */
function onNumberCommitted(event: Event): void {
	const target = event.target as HTMLInputElement;
	if (target.value === "" || !target.checkValidity()) target.value = String(props.modelValue ?? "");
	else emit("update:modelValue", Number(target.value));
}

function onSelectChange(event: Event): void {
	const target = event.target as HTMLSelectElement;
	const choice = target.value;
	if (props.confirmSelection) target.value = String(props.modelValue ?? "");
	emit("update:modelValue", choice);
}

function onToggleChange(event: Event): void {
	const target = event.target as HTMLInputElement;
	const checked = target.checked;
	if (props.confirmSelection) target.checked = Boolean(props.modelValue);
	emit("update:modelValue", checked);
}

const showFontPicker = ref(false);

function onFontSelect(value: string | undefined): void {
	// The font shown was deleted: only a scope that chose it has a choice to take back.
	if (value === undefined && props.inherited) return;
	emit("update:modelValue", value ?? "");
	showFontPicker.value = false;
}
</script>

<style scoped>
.setting-control {
	display: inline-flex;
	align-items: center;
	max-width: 100%;
}

.control-text {
	width: 210px;
	max-width: 100%;
}

.control-number {
	width: 96px;
}

.control-select {
	width: 210px;
	max-width: 100%;
}

.control-range-wrapper {
	display: flex;
	align-items: center;
	gap: 10px;
}

.control-range {
	flex: 1;
	min-width: 0;
	max-width: 170px;
}

.range-value {
	min-width: 30px;
	color: var(--s-soft);
	font-size: 12px;
	font-variant-numeric: tabular-nums;
	text-align: right;
}

.control-font {
	min-width: 0;
}

/* A font's name can be longer than its row. */
.control-font .control-font-trigger {
	max-width: 210px;
	height: auto;
	min-height: 30px;
	padding-block: 5px;
	line-height: 1.3;
	overflow-wrap: anywhere;
	white-space: normal;
}
</style>
