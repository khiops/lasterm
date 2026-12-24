<template>
	<!-- A pane's uploads (#837) and downloads (#840): its own terminal's only, whether or not the panel shows them;
	     it opens the panel on this pane, its group expanded. -->
	<AppButton
		v-if="chip"
		size="small"
		class="transfer-chip"
		:class="{ 'transfer-chip--warn': chip.warn }"
		:aria-label="chip.label"
		:title="chip.label"
		@click="onClick"
	>
		<span class="transfer-chip__text">{{ chip.text }}</span>
	</AppButton>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { chipFor } from "../../utils/transfers-view.js";
import AppButton from "../AppButton.vue";

const props = defineProps<{ channelId: string | null }>();

const transfers = useTransfersStore();
const downloads = useDownloadsStore();
const language = useDisplayLanguageStore();

const chip = computed(() =>
	props.channelId === null
		? null
		: chipFor([...transfers.uploads, ...downloads.rows], props.channelId, language),
);

function onClick(): void {
	transfers.showTransfers(props.channelId);
}
</script>

<style scoped>
/* Whole: neither the pane's title nor the lock takes its room. */
.transfer-chip {
	font-variant-numeric: tabular-nums;
}

.transfer-chip--warn {
	font-weight: 600;
}

/* The last thing a header short of room gives up: all but the sign the text starts with. */
.pane-header[data-drops~="chip"] .transfer-chip__text {
	width: 1.2em;
	overflow: hidden;
	text-align: left;
}
</style>
