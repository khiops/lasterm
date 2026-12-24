<template>
	<!-- The conflict step (#837), of an upload or a download (#840): a card in the upload's group, not a modal dialog, so that it
	     never takes the keyboard from the terminal when it arrives later. A folder that exists is
	     summed up first; a folder is never replaced as a whole. -->
	<div v-if="folders.length > 0 || files.length > 0" class="files-card transfer-conflicts" role="group" :aria-label="t(copy.conflicts, { upload: upload.label })">
		<div v-for="folder in folders" :key="folder.item.itemId" class="transfer-conflicts__block">
			<p class="files-card__text">{{ folderConflictText(folder, upload.dir, language) }}</p>
			<div v-if="mayControl" class="files-card__actions">
				<button
					v-for="action in actionsFor(folder.waiting)"
					:key="action"
					type="button"
					class="files-btn"
					:class="{ 'files-btn--primary': action === 'skip' }"
					@click="answer(applyToAll ? 'upload' : folder.item.itemId, action)"
				>
					{{ action === "replace" ? t(copy.replaceThose, { count: number(folder.waiting.length) }) : t(ACTION_LABELS[action]) }}
				</button>
				<button type="button" class="files-link" :aria-expanded="shownFolder === folder.item.itemId" @click="toggleShow(folder.item.itemId)">
					{{ t(copy.showConflicts, { count: number(folder.waiting.length) }) }}
				</button>
			</div>
			<ul v-if="shownFolder === folder.item.itemId" class="transfer-conflicts__files">
				<li v-for="item in folder.waiting.slice(0, shownInFolder)" :key="item.itemId" class="transfer-conflicts__file">
					<span :id="`${uid}-${item.itemId}`" class="transfer-conflicts__name">{{ item.relPath }}</span>
					<span class="transfer-conflicts__detail">{{ conflictDetail(item, now, language) }}</span>
					<span v-if="mayControl" class="transfer-conflicts__file-actions">
						<button
							v-for="action in actionsFor([item])"
							:id="`${uid}-${item.itemId}-${action}`"
							:key="action"
							type="button"
							:aria-labelledby="`${uid}-${item.itemId}-${action} ${uid}-${item.itemId}`"
							class="files-btn"
							@click="answer(item.itemId, action)"
						>
							{{ t(ACTION_LABELS[action]) }}
						</button>
					</span>
				</li>
				<li v-if="folder.waiting.length > shownInFolder" class="transfer-conflicts__more">
					<button type="button" class="files-link" @click="shownInFolder += ROWS_SHOWN">
						{{ t(uploadPreflightMessages.more, { count: number(folder.waiting.length - shownInFolder) }) }}
					</button>
				</li>
			</ul>
		</div>
		<div v-if="files.length > 0" class="transfer-conflicts__block">
			<p class="files-card__text">
				{{ files.length === 1 ? t(copy.existsOne) : t(copy.existsMany, { count: number(files.length) }) }}
			</p>
			<ul class="transfer-conflicts__files">
				<li v-for="item in files.slice(0, shownFiles)" :key="item.itemId" class="transfer-conflicts__file">
					<span :id="`${uid}-${item.itemId}`" class="transfer-conflicts__name">{{ item.relPath }}</span>
					<span class="transfer-conflicts__detail">{{ conflictDetail(item, now, language) }}</span>
					<span v-if="mayControl" class="transfer-conflicts__file-actions">
						<button
							v-for="action in actionsFor([item])"
							:id="`${uid}-${item.itemId}-${action}`"
							:key="action"
							type="button"
							:aria-labelledby="`${uid}-${item.itemId}-${action} ${uid}-${item.itemId}`"
							class="files-btn"
							:class="{ 'files-btn--primary': action === 'skip' }"
							@click="answer(applyToAll ? 'upload' : item.itemId, action)"
						>
							{{ t(ACTION_LABELS[action]) }}
						</button>
					</span>
				</li>
				<li v-if="files.length > shownFiles" class="transfer-conflicts__more">
					<button type="button" class="files-link" @click="shownFiles += ROWS_SHOWN">
						{{ t(uploadPreflightMessages.more, { count: number(files.length - shownFiles) }) }}
					</button>
				</li>
			</ul>
		</div>
		<div v-if="mayControl && (!give || waitingTotal > 1)" class="transfer-conflicts__options">
			<label class="transfer-conflicts__option">
				<input v-model="applyToAll" type="checkbox" />
				{{ applyLabel }}
			</label>
			<label v-if="!give" class="transfer-conflicts__option">
				<input v-model="always" type="checkbox" />
				{{ t(copy.always) }}
			</label>
			<div
				v-if="!give"
				class="transfer-conflicts__scope"
				:class="{ 'transfer-conflicts__scope--off': !always }"
				role="radiogroup"
				:aria-label="t(copy.alwaysWhere)"
			>
				<label class="transfer-conflicts__option">
					<input v-model="where" type="radio" value="host" :name="scopeName" @change="always = true" />
					{{ hostLabel }}
				</label>
				<label class="transfer-conflicts__option">
					<input v-model="where" type="radio" value="global" :name="scopeName" @change="always = true" />
					{{ t(pasteConfirmMessages.everywhere) }}
				</label>
			</div>
		</div>
	</div>
</template>

<script setup lang="ts">
import type { TransferConflictAction, TransferScope } from "@lasterm/shared";
import { computed, ref, useId } from "vue";
import { appMessages } from "../../i18n/app-messages.js";
import { downloadListMessages } from "../../i18n/download-list-messages.js";
import { interruptedUploadMessages } from "../../i18n/interrupted-upload-messages.js";
import { formatCount, type LocalizedMessage, message } from "../../i18n/messages.js";
import { pasteConfirmMessages } from "../../i18n/terminal-dialog-messages.js";
import { transferListMessages as copy } from "../../i18n/transfer-list-messages.js";
import { uploadPreflightMessages } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useTransfersStore } from "../../stores/transfers.js";
import {
	conflictActions,
	conflictDetail,
	fileConflicts,
	folderConflicts,
	folderConflictText,
	type UploadItemView,
	type UploadView,
} from "../../utils/transfers-view.js";

const props = defineProps<{
	upload: Pick<UploadView, "id" | "label" | "dir" | "items" | "folderConflicts">;
	/** The upload's own host, which the scope names: the panel may show another by now. */
	hostLabel: string;
	mayControl: boolean;
	/** Takes the answer for a download, which saves none for later: for the items it was shown. */
	give?: (items: readonly UploadItemView[], action: TransferConflictAction) => void;
}>();

const ACTION_LABELS: Readonly<Record<TransferConflictAction, LocalizedMessage>> = {
	skip: interruptedUploadMessages.skip,
	keep_both: copy.keepBoth,
	replace: appMessages.replace,
};

/** The names a list draws first, and as many more each time they are asked for. */
const ROWS_SHOWN = 200;

const transfers = useTransfersStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);
const scopeName = useId();
const uid = useId();
const now = new Date();

const folders = computed(() => folderConflicts(props.upload));
const files = computed(() => fileConflicts(props.upload));
const waiting = computed(() => props.upload.items.filter((item) => item.state === "conflict"));
const waitingTotal = computed(() => waiting.value.length);
const applyLabel = computed(() =>
	waitingTotal.value > 1
		? t(props.give ? downloadListMessages.applyCount : copy.applyCount, { count: number(waitingTotal.value) })
		: t(copy.applyAll),
);

const applyToAll = ref(false);
const always = ref(false);
const where = ref<"host" | "global">("host");
const shownFolder = ref<number | null>(null);
const shownInFolder = ref(ROWS_SHOWN);
const shownFiles = ref(ROWS_SHOWN);

function actionsFor(items: readonly UploadItemView[]): TransferConflictAction[] {
	return conflictActions(items);
}

function toggleShow(itemId: number): void {
	shownFolder.value = shownFolder.value === itemId ? null : itemId;
	shownInFolder.value = ROWS_SHOWN;
}

function answer(scope: TransferScope, action: TransferConflictAction): void {
	if (props.give) {
		props.give(
			waiting.value.filter((item) => scope === "upload" || item.itemId === scope),
			action,
		);
		// For those files only: a question that comes next is not answered by this tick.
		applyToAll.value = false;
		return;
	}
	void transfers.resolve(props.upload.id, scope, action, always.value ? where.value : "once");
}
</script>

<style scoped>
.files-card {
	margin: 6px 0 2px 24px;
	padding: 8px 10px;
	border-radius: 6px;
	background: rgb(var(--nt-bg-rgb));
	color: var(--nt-text-strong);
	border: 1px solid var(--nt-border);
	box-shadow: var(--nt-shadow);
}

.files-card__text {
	margin: 0 0 6px;
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.files-card__actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
}

.files-btn {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 2px 8px;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	background: transparent;
	color: inherit;
	font: inherit;
	font-size: 11px;
	cursor: pointer;
}

.files-btn--primary {
	background: var(--nt-accent);
	border-color: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.files-link {
	padding: 0;
	border: none;
	background: none;
	color: var(--nt-accent);
	font: inherit;
	font-size: 11px;
	font-weight: 600;
	cursor: pointer;
}

.files-btn:focus-visible,
.files-link:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 1px;
}

.transfer-conflicts__block + .transfer-conflicts__block {
	margin-top: 8px;
}

.transfer-conflicts__files {
	margin: 6px 0 0;
	padding: 0;
	list-style: none;
	max-height: 160px;
	overflow-y: auto;
}

.transfer-conflicts__file {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	gap: 2px 8px;
	padding: 2px 0;
	font-size: 11px;
}

.transfer-conflicts__more {
	padding: 2px 0;
	font-size: 11px;
}

.transfer-conflicts__name {
	font-weight: 600;
	overflow-wrap: anywhere;
}

.transfer-conflicts__detail {
	color: var(--nt-text-strong);
}

.transfer-conflicts__file-actions {
	display: inline-flex;
	gap: 4px;
	margin-left: auto;
}

.transfer-conflicts__options {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 4px 12px;
	margin-top: 8px;
	font-size: 11px;
}

.transfer-conflicts__option {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	cursor: pointer;
}

.transfer-conflicts__scope {
	display: inline-flex;
	gap: 10px;
}

.transfer-conflicts__scope--off {
	opacity: 0.6;
}
</style>
