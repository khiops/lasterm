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
		:folders-there="foldersThere"
		:items="() => upload.items"
		:retry="mayControl ? (item) => transfers.retry(upload.id, item) : undefined"
		:cancel="mayControl ? (item) => transfers.cancel(upload.id, item) : undefined"
		data-upload-row
		@dismiss="transfers.dismiss(upload.id)"
	>
		<p v-if="upload.notResumable && !settled" class="transfer-row__note">
			{{ t(copy.notResumable) }}
		</p>
		<p v-if="held" class="transfer-row__note" role="status" data-upload-held>
			{{ t(transferErrorMessages.waitsForAccess) }}
		</p>
		<p v-if="leftOut !== null" class="transfer-row__note" data-upload-left-out>{{ leftOut }}</p>
		<div v-if="mayControl && (failedCount > 0 || cancellableCount > 0)" class="transfer-row__actions">
			<AppButton v-if="failedCount > 0" kind="quiet" size="small" @click="transfers.retry(upload.id, 'upload')">
				{{ t(copy.retryAll, { count: number(failedCount) }) }}
			</AppButton>
			<AppButton
				v-if="cancellableCount > 0 && !settled"
				kind="quiet"
				size="small"
				@click="transfers.cancel(upload.id, 'upload')"
			>
				{{ t(copy.cancelRest) }}
			</AppButton>
		</div>
		<TransferConflicts :upload="upload" :host-label="hostLabel" :may-control="mayControl" />
	</TransferRow>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { formatCount, type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferErrorMessages } from "../../i18n/transfer-error-messages.js";
import { transferListMessages as copy } from "../../i18n/transfer-list-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useTransfersStore } from "../../stores/transfers.js";
import {
	cancellable,
	isHeld,
	isOver,
	leftOutText,
	retriable,
	stateText,
	type UploadView,
} from "../../utils/transfers-view.js";
import AppButton from "../AppButton.vue";
import TransferConflicts from "./TransferConflicts.vue";
import TransferRow from "./TransferRow.vue";

const props = defineProps<{
	upload: UploadView;
	hostLabel: string;
	/** Retry, Cancel and the answers: not for a reader. */
	mayControl: boolean;
}>();

const transfers = useTransfersStore();
const hostsStore = useHostsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);

const settled = computed(() => isOver(props.upload));
// What its resume left out of it, gone or unreadable on this device (#837).
const leftOut = computed(() =>
	props.upload.leftOut ? leftOutText(props.upload.leftOut.gone, props.upload.leftOut.unreadable, language) : null,
);
// Without its host, it waits for that first.
const held = computed(
	() => !props.mayControl && isHeld(props.upload) && hostsStore.isHostConnected(props.upload.hostId),
);
const failedCount = computed(() => retriable(props.upload.totals));
const cancellableCount = computed(() => cancellable(props.upload.totals));

/** An upload of folders alone has no file in its totals: it is there with them. */
function foldersThere(): boolean {
	const { items, totals } = props.upload;
	if (totals.files === 0 && items.length === 0) return false;
	return items.every((item) => item.kind === "file" || item.state === "placed");
}
</script>
