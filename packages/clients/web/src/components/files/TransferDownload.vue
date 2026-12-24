<template>
	<!-- One download to this computer (#840): its name, where it goes, a bar, bytes and rate, its
	     state in words, the button that pauses or resumes it, and its tree on demand. -->
	<TransferRow
		direction="download"
		:label="row.label"
		:destination="`${t(copy.thisComputer)} › ${folderName(row.download.folder)}`"
		:folder="row.download.folder"
		:progress-label="t(copy.progress, { download: row.label })"
		:totals="row.totals"
		:rate="row.rate"
		:state="downloadStateText(row, hostLabel, language)"
		:dismissible="ended && !row.download.holdsPartial"
		:folders-there="() => row.items.every((item) => item.kind === 'file' || item.state === 'saved')"
		:items="() => downloadItems(row)"
		:retry="(item) => downloads.order(row.id, { order: 'retry', items: [item] })"
		:cancel="(item) => downloads.order(row.id, { order: 'cancel', items: [item] })"
		data-download-row
		@dismiss="downloads.order(row.id, { order: 'dismiss' })"
	>
		<p v-if="until !== null" class="transfer-row__note" data-download-until>
			{{ t(copy.keptUntil, { date: dayText(until, language.formatLocale) }) }}
		</p>
		<div v-if="hasActions" class="transfer-row__actions">
			<!-- One button, whatever it says: the focus stays on it when Pause becomes Pause now. -->
			<ButtonHint v-if="main !== null" v-slot="{ describedby }" :text="hint">
				<AppButton
					kind="quiet"
					size="small"
					:aria-describedby="describedby"
					data-download-main
					@keydown="onMainKey"
					@click="onMain"
				>
					{{ t(copy[main]) }}
				</AppButton>
			</ButtonHint>
			<AppButton
				v-if="canConnect"
				kind="quiet"
				size="small"
				data-download-connect
				@click="downloads.connect(row.hostId)"
			>
				{{ t(filesBrowserMessages.connect) }}
			</AppButton>
			<AppButton
				v-if="failed > 0"
				kind="quiet"
				size="small"
				data-download-retry
				@click="downloads.retryFailed(row.id)"
			>
				{{ t(isSingular(language.locale, failed) ? copy.retryOne : copy.retryOther, { count: number(failed) }) }}
			</AppButton>
			<AppButton
				v-if="!ended"
				kind="quiet"
				size="small"
				data-download-cancel
				@click="downloads.order(row.id, { order: 'cancel', items: null })"
			>
				{{ t(list.cancelRest) }}
			</AppButton>
			<AppButton
				v-if="ended && row.download.counts.saved > 0"
				kind="quiet"
				size="small"
				data-download-reveal
				@click="downloads.reveal(row.id)"
			>
				{{ t(downloadErrorMessages.reveal) }}
			</AppButton>
			<!-- What dismissing it would do: a file fetched whole goes with it. -->
			<ButtonHint
				v-if="ended && row.download.holdsPartial"
				v-slot="{ describedby }"
				:text="t(copy.discardHint)"
			>
				<AppButton
					kind="quiet"
					size="small"
					:aria-describedby="describedby"
					data-download-discard
					@click="downloads.order(row.id, { order: 'discard' })"
				>
					{{ t(interruptedUploadMessages.discard) }}
				</AppButton>
			</ButtonHint>
		</div>
		<!-- Said once each: progress is not. -->
		<p class="visually-hidden" role="status" data-download-said>{{ said }}</p>
		<TransferConflicts
			v-if="row.download.counts.asking > 0"
			:upload="asked"
			:host-label="hostLabel"
			may-control
			:give="(items, action) => downloads.answer(row.id, items, action)"
		/>
	</TransferRow>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { downloadErrorMessages } from "../../i18n/download-error-messages.js";
import { downloadListMessages as copy } from "../../i18n/download-list-messages.js";
import { filesBrowserMessages } from "../../i18n/files-browser-messages.js";
import { interruptedUploadMessages } from "../../i18n/interrupted-upload-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferListMessages as list } from "../../i18n/transfer-list-messages.js";
import { transferMessages } from "../../i18n/transfer-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadsStore } from "../../stores/downloads.js";
import {
	downloadItems,
	downloadKeptUntil,
	type DownloadRow,
	downloadStateText,
	folderName,
	mainButton,
} from "../../utils/downloads-view.js";
import { dayText } from "../../utils/transfers-view.js";
import AppButton from "../AppButton.vue";
import ButtonHint from "../ButtonHint.vue";
import TransferConflicts from "./TransferConflicts.vue";
import TransferRow from "./TransferRow.vue";

const props = defineProps<{ row: DownloadRow; hostLabel: string }>();

const downloads = useDownloadsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);

const ended = computed(() => props.row.download.status === "ended");
const failed = computed(() => props.row.download.counts.failed);
const until = computed(() => downloadKeptUntil(props.row.download, downloads.keepDays));
const connected = computed(() => downloads.hostConnected(props.row.hostId));
const main = computed(() => mainButton(props.row.download, connected.value));
const canConnect = computed(
	() =>
		props.row.download.status === "waiting" &&
		props.row.download.waitsFor === "host" &&
		!connected.value,
);
const hasActions = computed(
	() => !ended.value || failed.value > 0 || props.row.download.counts.saved > 0,
);
const hint = computed(() =>
	main.value === "pause" ? t(copy.pauseHint) : main.value === "pause_now" ? t(copy.pauseNowHint) : null,
);
/** What the person has to know, or asked for, without looking: it paused, or it waits for them. */
const said = computed(() => {
	const { status, counts } = props.row.download;
	const what = [
		...(status === "paused" ? [t(copy.paused)] : []),
		...(counts.asking > 0 ? [t(transferMessages.conflict, { count: number(counts.asking) })] : []),
	];
	return what.length > 0 ? `${props.row.label}: ${what.join(", ")}` : "";
});
/** What its questions show: the names that are taken. */
const asked = computed(() => ({
	id: props.row.id,
	label: props.row.label,
	dir: props.row.download.folder,
	items: downloadItems(props.row, (item) => item.state === "asking"),
	folderConflicts: [],
}));

/** A held key presses once: what follows would reach the button that takes this one's place. */
function onMainKey(event: KeyboardEvent): void {
	if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
}

function onMain(event: MouseEvent): void {
	// The second click of a double click, for the same reason.
	if (event.detail > 1) return;
	switch (main.value) {
		case "pause":
		case "pause_now":
			void downloads.order(props.row.id, { order: main.value });
			break;
		case "resume":
		case "connect_and_resume":
			void downloads.resume(props.row.id);
			break;
	}
}
</script>

<style scoped>
.visually-hidden {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0 0 0 0);
	white-space: nowrap;
	border: 0;
}
</style>
