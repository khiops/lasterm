<template>
	<div class="confirmations-category">
		<section>
			<h3 class="section-title">{{ message(language.locale, settingsCategoryMessages.confirmations) }}</h3>

			<p class="confirmations-help">
				{{ message(language.locale, confirmationSettingsMessages.intro) }}
			</p>
			<p class="confirmations-help">
				{{ message(language.locale, confirmationSettingsMessages.terminal) }}
			</p>

			<label v-for="entry in CONFIRMATIONS" :key="entry.key" class="confirmation-row">
				<span class="confirmation-text">
					<span class="confirmation-label">{{ message(language.locale, confirmationSettingLabels[entry.key]) }}</span>
					<span class="confirmation-description">{{ message(language.locale, confirmationSettingDescriptions[entry.key]) }}</span>
				</span>
				<span class="app-switch">
					<input
						type="checkbox"
						role="switch"
						:checked="asked[entry.key]"
						@change="onToggle(entry.key, ($event.target as HTMLInputElement).checked)"
					/>
					<span class="app-switch__track" />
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
.section-title {
	margin: 8px 0 4px;
	color: var(--s-text);
	font-size: 14px;
	font-weight: 600;
}

.confirmations-help {
	margin: 0 0 10px;
	max-width: 62ch;
	color: var(--s-soft);
	font-size: 12px;
}

.confirmation-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 20px;
	min-height: 50px;
	box-sizing: border-box;
	padding: 10px 0;
	cursor: pointer;
}

.confirmation-row + .confirmation-row {
	border-top: 1px solid var(--s-line);
}

.confirmation-text {
	display: flex;
	flex: 1;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
}

.confirmation-label {
	color: var(--s-text);
	font-size: 13px;
	font-weight: 500;
}

.confirmation-description {
	max-width: 58ch;
	color: var(--s-soft);
	font-size: 12px;
}
</style>
