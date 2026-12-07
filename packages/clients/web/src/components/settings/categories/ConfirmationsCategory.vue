<template>
	<div class="confirmations-category">
		<section class="settings-section settings-section--first">
			<h3 class="section-title">{{ message(language.locale, settingsCategoryMessages.confirmations) }}</h3>

			<p class="confirmations-help">
				{{ message(language.locale, confirmationSettingsMessages.intro) }}
			</p>
			<p class="confirmations-help">
				{{ message(language.locale, confirmationSettingsMessages.terminal) }}
			</p>

			<label v-for="entry in CONFIRMATIONS" :key="entry.key" class="confirmation-row">
				<input
					type="checkbox"
					:checked="asked[entry.key]"
					@change="onToggle(entry.key, ($event.target as HTMLInputElement).checked)"
				/>
				<span class="confirmation-text">
					<span class="confirmation-label">{{ message(language.locale, confirmationSettingLabels[entry.key]) }}</span>
					<span class="confirmation-description">{{ message(language.locale, confirmationSettingDescriptions[entry.key]) }}</span>
				</span>
			</label>
		</section>
	</div>
</template>

<script setup lang="ts">
import { reactive } from "vue";
import { message } from "../../../i18n/messages.js";
import { confirmationSettingDescriptions, confirmationSettingLabels, confirmationSettingsMessages } from "../../../i18n/settings-category-messages.js";
import { settingsCategoryMessages } from "../../../i18n/settings-navigation-messages.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import {
	CONFIRMATIONS,
	type ConfirmationKey,
	confirmationIsAsked,
	setConfirmationAsked,
} from "../../../utils/confirmations.js";

const language = useDisplayLanguageStore();

/** Read once on open: nothing else in this session changes these. */
const asked = reactive(
	Object.fromEntries(CONFIRMATIONS.map((entry) => [entry.key, confirmationIsAsked(entry.key)])) as
		Record<ConfirmationKey, boolean>,
);

function onToggle(key: ConfirmationKey, wanted: boolean): void {
	setConfirmationAsked(key, wanted);
	asked[key] = confirmationIsAsked(key);
}
</script>

<style scoped>
.confirmations-help {
	margin: 0 0 16px;
	font-size: 12px;
	color: var(--nt-text-secondary);
	max-width: 62ch;
}

.confirmation-row {
	display: flex;
	gap: 10px;
	align-items: flex-start;
	padding: 8px 0;
	cursor: pointer;
}

.confirmation-text {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.confirmation-label {
	font-size: 13px;
	color: var(--nt-fg);
}

.confirmation-description {
	font-size: 12px;
	color: var(--nt-text-secondary);
	max-width: 62ch;
}
</style>
