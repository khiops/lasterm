<template>
	<!-- One upload (#837). Its Retry, Cancel and conflict answers are for its own host and folder. -->
	<TransferRow
		direction="upload"
		:label="upload.label"
		:destination="`${hostLabel} › ${upload.dir}`"
		:folder="upload.dir"
		:progress-label="t(copy.progress, { upload: upload.label, host: hostLabel })"
		:totals="upload.totals"
		:rate="upload.rate"
		:state="stateText(upload.totals, language)"
		:dismissible="settled"
		:items="() => upload.items"
		:retry="mayControl ? (item) => transfers.retry(upload.id, item) : undefined"
		:cancel="mayControl ? (item) => transfers.cancel(upload.id, item) : undefined"
		data-upload-row
		@dismiss="transfers.dismiss(upload.id)"
	>
		<template #icon>
			<HostBadge v-if="host" :host="host" :size="14" />
		</template>
		<p v-if="upload.notResumable && !settled" class="transfer-row__note">
			{{ t(copy.notResumable) }}
		</p>
		<p v-if="leftOut !== null" class="transfer-row__note" data-upload-left-out>{{ leftOut }}</p>
		<div v-if="mayControl && (failedCount > 0 || cancellableCount > 0)" class="transfer-row__actions">
			<button v-if="failedCount > 0" type="button" @click="transfers.retry(upload.id, 'upload')">
				{{ t(copy.retryAll, { count: number(failedCount) }) }}
			</button>
			<button v-if="cancellableCount > 0 && !settled" type="button" @click="transfers.cancel(upload.id, 'upload')">
				{{ t(copy.cancelRest) }}
			</button>
		</div>
		<TransferConflicts :upload="upload" :host-label="hostLabel" :may-control="mayControl" />
	</TransferRow>
</template>

<script setup lang="ts">
import type { Host } from "@lasterm/shared";
import { computed } from "vue";
import { formatCount, type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferListMessages as copy } from "../../i18n/transfer-list-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useTransfersStore } from "../../stores/transfers.js";
import {
	cancellable,
	isOver,
	leftOutText,
	retriable,
	stateText,
	type UploadView,
} from "../../utils/transfers-view.js";
import HostBadge from "../HostBadge.vue";
import TransferConflicts from "./TransferConflicts.vue";
import TransferRow from "./TransferRow.vue";

const props = defineProps<{
	upload: UploadView;
	host: Host | undefined;
	hostLabel: string;
	/** Retry, Cancel and the answers: not for a reader. */
	mayControl: boolean;
}>();

const transfers = useTransfersStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);

const settled = computed(() => isOver(props.upload));
// What its resume left out of it, gone or unreadable on this device (#837).
const leftOut = computed(() =>
	props.upload.leftOut ? leftOutText(props.upload.leftOut.gone, props.upload.leftOut.unreadable, language) : null,
);
const failedCount = computed(() => retriable(props.upload.totals));
const cancellableCount = computed(() => cancellable(props.upload.totals));
</script>
