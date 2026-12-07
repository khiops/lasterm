<template>
	<div class="setting-row" :class="{ overridden: isNonGlobal && isOverridden, inherited: isNonGlobal && !isOverridden }">
		<div v-if="isNonGlobal && isOverridden" class="override-bar" />
		<div class="setting-main">
			<div class="setting-info">
				<label :id="labelId" class="setting-label">{{ label }}</label>
				<p v-if="description" class="setting-description">{{ description }}</p>
				<p v-if="isNonGlobal && !isOverridden && inheritedFrom" class="setting-inherited">
					{{ inheritedText }}
				</p>
			</div>
			<div class="setting-actions">
				<slot />
				<button
					v-if="isNonGlobal && isOverridden"
					class="reset-button"
					type="button"
					:title="resetLabel"
					@click="emit('reset')"
				>
					{{ resetLabel }}
				</button>
			</div>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, provide, useId } from "vue";
import { formatCount, message } from "../../i18n/messages.js";
import { settingRowMessages } from "../../i18n/shared-settings-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import type { Scope } from "../../stores/settings.js";
import { SETTING_ROW_LABEL_ID } from "./settingRowLabel.js";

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
	position: relative;
	padding: 8px 0;
	border-bottom: 1px solid var(--nt-border);
}

.setting-row.inherited {
	opacity: 0.6;
}

.override-bar {
	position: absolute;
	left: -12px;
	top: 4px;
	bottom: 4px;
	width: 4px;
	background: var(--nt-accent);
	border-radius: 2px;
}

.setting-main {
	display: flex;
	align-items: center;
	gap: 12px;
}

.setting-info {
	flex: 1;
	min-width: 0;
}

.setting-label {
	font-size: 13px;
	font-weight: 500;
	color: var(--nt-fg);
	display: block;
}

.setting-description {
	margin: 2px 0 0;
	font-size: 11px;
	color: var(--nt-text-secondary);
}

.setting-inherited {
	margin: 2px 0 0;
	font-size: 11px;
	color: var(--nt-text-secondary);
	font-style: italic;
}

.setting-actions {
	display: flex;
	align-items: center;
	gap: 8px;
	flex-shrink: 0;
}

.reset-button {
	padding: 2px 8px;
	font-size: 11px;
	color: var(--nt-accent);
	background: transparent;
	border: 1px solid var(--nt-accent);
	border-radius: 3px;
	cursor: pointer;
	white-space: nowrap;
	transition:
		background 0.15s ease,
		color 0.15s ease;
}

.reset-button:hover {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}
</style>
