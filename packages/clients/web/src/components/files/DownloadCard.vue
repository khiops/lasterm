<template>
	<!-- Before anything is written (#840): what will be saved, where, and what will be missing.
	     Esc and Cancel write nothing, while the folders are read too. -->
	<FilesQuestion
		v-if="request"
		ref="frame"
		class="download-card"
		place="panel"
		:aria-labelledby="titleId"
		@keydown.esc.stop.prevent="cancel"
	>
		<template #title>
			<span :id="titleId">{{ t(copy.title, { what, host: request.hostLabel, folder: request.dir }) }}</span>
		</template>

		<p v-if="store.phase === 'reading'" role="status">{{ t(copy.reading) }}</p>
		<p v-else-if="store.phase === 'lost'" class="text-error" role="alert">
			{{ t(copy.notRead, { reason: store.failure?.message ?? "" }) }}
		</p>
		<p v-else-if="plan?.tooMany" class="text-error" role="alert">
			{{ t(copy.tooMany, { files: number(TRANSFER_MAX_FILES), entries: number(DOWNLOAD_MAX_ENTRIES) }) }}
		</p>
		<template v-else-if="plan">
			<div v-if="store.archive === null" class="files-question__to">
				<span class="download-card__to">{{ t(copy.to) }} <code>{{ store.folder?.path ?? "…" }}</code></span>
				<AppButton size="small" :disabled="starting" @click="store.changeFolder()">{{ t(copy.change) }}</AppButton>
			</div>
			<p>{{ summary }}</p>
			<p v-if="store.archive !== null">
				{{ t(copy.archiveFile, { name: store.archive }) }}<br />
				{{ t(copy.archiveHow) }}
			</p>
			<p v-if="store.large" class="text-warning">
				{{ t(copy.large, { files: files(store.written.files), size: size(store.written.bytes) }) }}
			</p>
			<p v-if="request.cutShort" class="text-warning">{{ t(copy.cutShort) }}</p>
			<p v-if="store.longPaths">{{ t(copy.longPaths) }}</p>

			<fieldset v-if="store.taken.length > 0" class="download-card__question" :disabled="starting">
				<legend class="download-card__legend">{{ t(copy.existingQuestion) }}</legend>
				<p v-if="existingFiles > 0" class="text-warning">
					{{ counted(existingFiles, copy.existsOne, copy.existsMany) }}
				</p>
				<div v-if="otherKind.length > 0" class="download-card__missing">
					<span class="text-warning">{{ counted(otherKind.length, copy.otherKindOne, copy.otherKindMany) }}</span>
					<DownloadCardNames :names="otherKind" />
					<template v-if="store.existing === 'replace' || store.existing === 'ask'">{{ t(copy.askedLater) }}</template>
				</div>
				<div class="download-card__answers">
					<label v-for="[answer, text] in ANSWERS" :key="answer" class="app-check">
						<input v-model="store.existing" type="radio" :value="answer" :name="existingName" />
						{{ t(text) }}
					</label>
				</div>
			</fieldset>

			<fieldset v-if="plan.renamed.length > 0" class="download-card__question" :disabled="starting">
				<legend class="download-card__legend">{{ namesText }}</legend>
				<DownloadCardNames :names="plan.renamed.map((name) => `${name.path} → ${name.name}`)" />
				<div class="download-card__answers">
					<label v-for="[answer, text] in NAME_ANSWERS" :key="answer" class="app-check">
						<input
							type="radio"
							:value="answer"
							:name="namesName"
							:checked="store.names === answer"
							@change="store.answerNames(answer)"
						/>
						{{ t(text) }}
					</label>
				</div>
			</fieldset>

			<div v-for="missing in left" :key="missing.text" class="download-card__missing">
				{{ missing.text }}
				<DownloadCardNames :names="missing.names" />
			</div>
		</template>

		<template #foot>
			<p v-if="store.problem !== null && plan && !plan.tooMany" class="text-error" role="alert">
				{{ store.refusal?.message ?? t(store.problem === "folder" ? copy.folderProblem : copy.startProblem) }}
				{{ store.problemReason }}
			</p>
			<p v-if="reason !== null" :id="reasonId" class="text-soft" role="status">{{ reason }}</p>
		</template>
		<template #buttons>
			<AppButton :disabled="starting" @click="cancel">
				{{ t(plan?.tooMany ? appMessages.close : dialogActions.cancel) }}
			</AppButton>
			<AppButton v-if="store.phase === 'lost'" kind="main" @click="store.readAgain()">{{ t(copy.readAgain) }}</AppButton>
			<AppButton
				v-else-if="plan && !plan.tooMany"
				kind="main"
				data-download-start
				:disabled="store.blocked !== null || starting"
				:aria-describedby="reason !== null ? reasonId : undefined"
				@click="start"
			>
				{{ t(store.archive === null ? copy.download : copy.downloadArchive, { what: written }) }}
			</AppButton>
		</template>
	</FilesQuestion>
</template>

<script setup lang="ts">
import { TRANSFER_MAX_FILES } from "@lasterm/shared";
import { computed, nextTick, ref, useId, watch } from "vue";
import { useKeptFocus } from "../../composables/useKeptFocus.js";
import { appMessages } from "../../i18n/app-messages.js";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { downloadCardMessages as copy } from "../../i18n/download-card-messages.js";
import { interruptedUploadMessages } from "../../i18n/interrupted-upload-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferCodeText } from "../../i18n/transfer-error-messages.js";
import { transferListMessages } from "../../i18n/transfer-list-messages.js";
import { uploadPreflightMessages } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useDownloadCardStore } from "../../stores/download-card.js";
import { DOWNLOAD_MAX_ENTRIES, type ExistingAnswer } from "../../utils/download-plan.js";
import { formatSize } from "../../utils/files-panel.js";
import AppButton from "../AppButton.vue";
import DownloadCardNames from "./DownloadCardNames.vue";
import FilesQuestion from "./FilesQuestion.vue";

const emit = defineEmits<{
	/** The card went: the keyboard goes back where it was. */
	(e: "done"): void;
}>();

const ANSWERS: readonly (readonly [ExistingAnswer, LocalizedMessage])[] = [
	["replace", appMessages.replace],
	["keep-both", transferListMessages.keepBoth],
	["skip", interruptedUploadMessages.skip],
	["ask", copy.askEach],
];
const NAME_ANSWERS = [
	["rename", copy.renameShown],
	["skip", copy.skipThem],
] as const;

const store = useDownloadCardStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);
const counted = (count: number, one: LocalizedMessage, other: LocalizedMessage) =>
	t(isSingular(language.locale, count) ? one : other, { count: number(count) });
const files = (count: number) =>
	counted(count, uploadPreflightMessages.fileOne, uploadPreflightMessages.fileOther);
const folders = (count: number) =>
	counted(count, uploadPreflightMessages.folderOne, uploadPreflightMessages.folderOther);
const size = (bytes: number) => formatSize(bytes, language.formatLocale);

const titleId = useId();
const reasonId = useId();
const existingName = useId();
const namesName = useId();

const request = computed(() => store.request);
const plan = computed(() => store.plan);
const starting = computed(() => store.phase === "starting");

/** The entry's own name, or how many there are. */
const what = computed(() => {
	const wanted = (request.value?.entries ?? []).filter(
		(entry) => entry.kind === "file" || entry.kind === "directory",
	);
	return wanted.length === 1 && wanted[0] !== undefined
		? wanted[0].name
		: counted(wanted.length, uploadPreflightMessages.itemOne, uploadPreflightMessages.itemOther);
});
const summary = computed(() => {
	const counts = store.written;
	const held = [
		files(counts.files),
		...(counts.folders > 0 ? [folders(counts.folders)] : []),
		size(counts.bytes),
	].join(", ");
	if (counts.hidden === 0) return held;
	return t(isSingular(language.locale, counts.hidden) ? copy.hiddenOne : copy.hiddenMany, {
		summary: held,
		count: number(counts.hidden),
	});
});
/** Whose rules the names break: the archive's own on a system that would hold them. */
const namesText = computed(() => {
	const count = plan.value?.renamed.length ?? 0;
	return request.value?.windows === true
		? counted(count, copy.namesOne, copy.namesMany)
		: counted(count, copy.archiveNamesOne, copy.archiveNamesMany);
});
/** What the button starts: the files, or the folders when there is no file. */
const written = computed(() =>
	store.written.files > 0 || store.written.folders === 0
		? files(store.written.files)
		: folders(store.written.folders),
);
const existingFiles = computed(() => store.taken.filter((name) => name.by === "file").length);
const otherKind = computed(() =>
	store.taken.flatMap((name) => {
		const item = name.by === "other-kind" ? plan.value?.items[name.index] : undefined;
		return item === undefined ? [] : [item.path];
	}),
);
/** What the download leaves out, whatever is answered. */
const left = computed(() => {
	const found = plan.value;
	if (found === null) return [];
	const unreadable = found.unreadable.map(({ path, code }) => {
		const why = transferCodeText(language.locale, code);
		return why === null ? path : `${path} — ${why}`;
	});
	return [
		{
			text: `${counted(found.links.length, copy.linksOne, copy.linksMany)}. ${t(copy.linksWhy)}`,
			names: found.links,
		},
		{ text: counted(unreadable.length, copy.unreadOne, copy.unreadMany), names: unreadable },
		{ text: counted(found.others.length, copy.othersOne, copy.othersMany), names: found.others },
	].filter((missing) => missing.names.length > 0);
});
/** Why the button cannot be pressed; a folder that cannot be used is said beside it. */
const reason = computed(() => {
	const blocked = store.blocked;
	if (store.phase !== "ready" || plan.value?.tooMany || blocked === null) return null;
	return blocked === "counting" && store.problem !== null ? null : t(copy[blocked]);
});

const frame = ref<InstanceType<typeof FilesQuestion> | null>(null);
const card = computed(() => frame.value?.card ?? null);

// The card takes the keyboard when it opens. Later it only takes back a focus that a control of
// its own lost by going: the person may be typing elsewhere while large folders are read.
useKeptFocus(card);
watch(
	request,
	(asked) => {
		if (asked !== null) void nextTick(() => card.value?.focus());
	},
	{ immediate: true },
);

function cancel(): void {
	if (starting.value) return;
	store.close();
	emit("done");
}

async function start(): Promise<void> {
	if (await store.start(what.value)) emit("done");
}
</script>

<style scoped>
.download-card__to {
	flex: 1;
	min-width: 0;
	margin-block: 4px;
}

.download-card__question {
	min-width: 0;
	margin: 0 0 8px;
	padding: 6px 8px;
	border: 1px solid var(--s-line);
	border-radius: 8px;
}

.download-card__question > p {
	margin: 0 0 6px;
}

.download-card__legend {
	padding: 0 4px;
	font-weight: 600;
}

.download-card__answers {
	display: flex;
	flex-wrap: wrap;
	gap: 6px 14px;
	margin-top: 6px;
}

.download-card__missing {
	margin: 0 0 8px;
}
</style>
