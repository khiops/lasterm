<template>
	<div class="setting-row" :class="{ overridden: isNonGlobal && isOverridden, inherited: isNonGlobal && !isOverridden }">
		<div class="setting-info">
			<div class="setting-name">
				<span v-if="isNonGlobal && isOverridden" class="override-dot" aria-hidden="true" />
				<label :id="labelId" class="setting-label">{{ label }}</label>
				<span v-if="isNonGlobal && isOverridden" :id="stateId" class="visually-hidden">
					{{ message(language.locale, settingRowMessages.overridden) }}
				</span>
			</div>
			<p v-if="description" class="setting-description">{{ description }}</p>
			<p v-if="isNonGlobal && !isOverridden && inheritedFrom" class="setting-inherited">
				{{ inheritedText }}
			</p>
		</div>
		<div class="setting-actions">
			<slot />
		</div>
		<!-- After the control, which the keyboard comes to first. -->
		<div v-if="isNonGlobal && isOverridden" ref="resetEl" class="setting-reset">
			<AppButton kind="quiet" size="small" class="reset-button" @click="emit('reset')">
				{{ resetLabel }}
			</AppButton>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, provide, ref, useId } from "vue";
import { useKeyboardAfter } from "../../composables/useModalFocus.js";
import { formatCount, message } from "../../i18n/messages.js";
import { settingRowMessages } from "../../i18n/shared-settings-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import type { Scope } from "../../stores/settings.js";
import { firstTabbable } from "../../utils/focusable.js";
import AppButton from "../AppButton.vue";
import { SETTING_ROW_LABEL_ID, SETTING_ROW_STATE_ID } from "./settingRowLabel.js";

const props = defineProps<{
	label: string;
	description?: string;
	scope: Scope;
	isOverridden: boolean;
	inheritedFrom?: { value: unknown; source: string } | null;
	hostName?: string;
}>();

const emit = defineEmits<{
	reset: [];
}>();

/** The control in the row is named by the row's label (#637). */
const labelId = `setting-label-${useId()}`;
provide(SETTING_ROW_LABEL_ID, labelId);

const isNonGlobal = computed(() => props.scope !== "global");

// Reset, its button goes: the keyboard is on the row's own control, or on the row when that one is
// disabled.
const resetEl = ref<HTMLElement | null>(null);
useKeyboardAfter(() => isNonGlobal.value && props.isOverridden, resetEl, (row) => {
	const control = firstTabbable(row);
	if (control === null) row.tabIndex = -1;
	return control ?? row;
});

/** And described by "Set here", when it is. */
const stateId = `setting-state-${useId()}`;
provide(
	SETTING_ROW_STATE_ID,
	computed(() => (isNonGlobal.value && props.isOverridden ? stateId : undefined)),
);
const language = useDisplayLanguageStore();

const resetLabel = computed(() =>
	message(language.locale, props.scope === "channel" && props.inheritedFrom?.source === "host"
		? settingRowMessages.resetHost
		: settingRowMessages.resetGlobal),
);

function formatInheritedValue(value: unknown): string {
	if (value === null || value === undefined) return message(language.locale, settingRowMessages.none);
	if (typeof value === "boolean") {
		return message(language.locale, value ? settingRowMessages.on : settingRowMessages.off);
	}
	if (typeof value === "number") return formatCount(language.formatLocale, value);
	return String(value);
}

const inheritedText = computed(() => {
	const from = props.inheritedFrom;
	if (!from) return "";
	const value = formatInheritedValue(from.value);
	if (from.source === "host" && props.hostName) {
		return message(language.locale, settingRowMessages.fromHost, { value, host: props.hostName });
	}
	if (from.source === "global") return message(language.locale, settingRowMessages.fromGlobal, { value });
	if (from.source === "defaults") return message(language.locale, settingRowMessages.fromDefaults, { value });
	return message(language.locale, settingRowMessages.inherited, { value });
});
</script>

<style scoped>
.setting-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 20px;
	min-height: 50px;
	box-sizing: border-box;
	padding: 10px 0;
}

.setting-row + .setting-row {
	border-top: 1px solid var(--s-line);
}

/* The control goes under the name where the two do not fit. */
.setting-info {
	flex: 1 1 160px;
	min-width: 0;
}

.setting-name {
	position: relative;
	display: flex;
	align-items: baseline;
	gap: 8px;
}

.override-dot {
	flex-shrink: 0;
	align-self: center;
	width: 7px;
	height: 7px;
	border-radius: 50%;
	background: var(--s-mark);
	/* Forced colours drop the fill, not this. */
	outline: 1px solid transparent;
	outline-offset: -1px;
}

.setting-label {
	min-width: 0;
	color: var(--s-text);
	font-size: 13px;
	font-weight: 500;
	overflow-wrap: anywhere;
}

.setting-description,
.setting-inherited {
	max-width: 58ch;
	margin: 2px 0 0;
	color: var(--s-soft);
	font-size: 12px;
	overflow-wrap: anywhere;
}

.setting-reset {
	flex: 0 0 100%;
	margin: -6px 0 -3px -8px;
}

.reset-button.app-button {
	max-width: 100%;
	height: auto;
	min-height: 24px;
	line-height: 1.3;
	text-align: left;
	white-space: normal;
}

.setting-actions {
	display: flex;
	align-items: center;
	max-width: 100%;
}

.visually-hidden {
	position: absolute;
	width: 1px;
	height: 1px;
	overflow: hidden;
	clip-path: inset(50%);
	white-space: nowrap;
}
</style>
