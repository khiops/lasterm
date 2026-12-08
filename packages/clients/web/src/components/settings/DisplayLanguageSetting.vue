<template>
	<SettingRow :label="copy(settingsMessages.language)" scope="global" :is-overridden="false">
		<SettingControl
			v-if="language.preference !== null"
			control-id="display-language"
			type="select"
			:options="options"
			:model-value="language.preference"
			:disabled="language.pending"
			confirm-selection
			@update:model-value="choose"
		/>
	</SettingRow>
	<p v-if="language.preference === null || language.feedback" class="language-feedback" role="status">
		{{ copy(settingsMessages[language.feedback ?? 'connectionLost']) }}
	</p>
</template>

<script setup lang="ts">
import { DISPLAY_LANGUAGES } from "@lasterm/shared";
import { computed } from "vue";
import { message, type LocalizedMessage } from "../../i18n/messages.js";
import { settingsMessages } from "../../i18n/settings-messages.js";
import { SYSTEM_LANGUAGE, useDisplayLanguageStore } from "../../stores/display-language.js";
import SettingControl from "./SettingControl.vue";
import SettingRow from "./SettingRow.vue";

const language = useDisplayLanguageStore();
const copy = (key: LocalizedMessage) => message(language.locale, key);
const options = computed(() => [
	{ value: SYSTEM_LANGUAGE, label: copy(settingsMessages.automatic), lang: language.locale },
	...DISPLAY_LANGUAGES.map(({ locale, name }) => ({ value: locale, label: name, lang: locale })),
]);

function choose(value: unknown): void {
	if (typeof value === "string") void language.choose(value);
}
</script>

<style scoped>
.language-feedback {
	margin: 6px 0 0;
	color: var(--nt-text-secondary);
	font-size: 13px;
}
</style>
