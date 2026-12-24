<template>
	<ul class="download-names">
		<li v-for="line in names.slice(0, shown)" :key="line">{{ line }}</li>
		<li v-if="names.length > shown">
			<button type="button" class="files-link" @click="shown += MORE">
				{{ message(language.locale, uploadPreflightMessages.more, { count: formatCount(language.formatLocale, names.length - shown) }) }}
			</button>
		</li>
	</ul>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { formatCount, message } from "../../i18n/messages.js";
import { uploadPreflightMessages } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";

/** Names the download card lists: the first ones, then as many more as are asked for (#840). */
defineProps<{ names: readonly string[] }>();

const MORE = 500;
const shown = ref(20);
const language = useDisplayLanguageStore();
</script>

<style scoped>
.download-names {
	margin: 2px 0 0;
	padding-left: 16px;
	max-height: 120px;
	overflow-y: auto;
	font-size: 11px;
	overflow-wrap: anywhere;
}

.files-link {
	padding: 0;
	border: none;
	background: none;
	color: var(--nt-accent);
	font: inherit;
	font-weight: 600;
	cursor: pointer;
}

.files-link:hover {
	text-decoration: underline;
}

.files-link:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 1px;
}
</style>
