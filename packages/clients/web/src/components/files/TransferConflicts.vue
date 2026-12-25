<template>
	<!-- The conflict step (#837), of an upload or a download (#840): a card in the upload's group, not a modal dialog, so that it
	     never takes the keyboard from the terminal when it arrives later. A folder that exists is
	     summed up first; a folder is never replaced as a whole. -->
	<div v-if="folders.length > 0 || files.length > 0" class="app-float surface-float transfer-conflicts" role="group" :aria-label="t(copy.conflicts, { upload: upload.label })">
		<div v-for="folder in folders" :key="folder.item.itemId" class="transfer-conflicts__block">
			<p class="transfer-conflicts__text">{{ folderConflictText(folder, upload.dir, language) }}</p>
			<div v-if="mayControl" class="transfer-conflicts__actions">
				<AppButton kind="quiet" size="small" :aria-expanded="shownFolder === folder.item.itemId" @click="toggleShow(folder.item.itemId)">
					{{ t(one(folder.waiting.length) ? copy.showConflict : copy.showConflicts, { count: number(folder.waiting.length) }) }}
				</AppButton>
				<AppButton
					v-for="action in actionsFor(folder.waiting)"
					:key="action"
					:kind="action === 'skip' ? 'main' : 'ordinary'"
					size="small"
					@click="answer(applyToAll ? 'upload' : folder.item.itemId, action)"
				>
					{{ action === "replace" && !applyToAll ? t(one(folder.waiting.length) ? copy.replaceThat : copy.replaceThose, { count: number(folder.waiting.length) }) : t(ACTION_LABELS[action]) }}
				</AppButton>
			</div>
			<ul v-if="shownFolder === folder.item.itemId" class="transfer-conflicts__files">
				<li v-for="item in folder.waiting.slice(0, shownInFolder)" :key="item.itemId" class="transfer-conflicts__file">
					<span :id="`${uid}-${item.itemId}`" class="transfer-conflicts__name">{{ item.relPath }}</span>
					<span class="transfer-conflicts__detail">{{ conflictDetail(item, now, language) }}</span>
					<span v-if="mayControl" class="transfer-conflicts__actions">
						<AppButton
							v-for="action in actionsFor([item])"
							:id="`${uid}-${item.itemId}-${action}`"
							:key="action"
							size="small"
							:aria-labelledby="`${uid}-${item.itemId}-${action} ${uid}-${item.itemId}`"
							@click="answer(item.itemId, action)"
						>
							{{ t(ACTION_LABELS[action]) }}
						</AppButton>
					</span>
				</li>
				<li v-if="folder.waiting.length > shownInFolder" class="transfer-conflicts__more">
					<AppButton kind="quiet" size="small" @click="shownInFolder += ROWS_SHOWN">
						{{ t(uploadPreflightMessages.more, { count: number(folder.waiting.length - shownInFolder) }) }}
					</AppButton>
				</li>
			</ul>
		</div>
		<div v-if="files.length > 0" class="transfer-conflicts__block">
			<p class="transfer-conflicts__text">
				{{ files.length === 1 ? t(copy.existsOne) : t(copy.existsMany, { count: number(files.length) }) }}
			</p>
			<ul class="transfer-conflicts__files">
				<li v-for="item in files.slice(0, shownFiles)" :key="item.itemId" class="transfer-conflicts__file">
					<span :id="`${uid}-${item.itemId}`" class="transfer-conflicts__name">{{ item.relPath }}</span>
					<span class="transfer-conflicts__detail">{{ conflictDetail(item, now, language) }}</span>
					<span v-if="mayControl" class="transfer-conflicts__actions">
						<AppButton
							v-for="action in actionsFor([item])"
							:id="`${uid}-${item.itemId}-${action}`"
							:key="action"
							size="small"
							:aria-labelledby="`${uid}-${item.itemId}-${action} ${uid}-${item.itemId}`"
							:kind="files.length === 1 && action === 'skip' ? 'main' : 'ordinary'"
							@click="answer(applyToAll ? 'upload' : item.itemId, action)"
						>
							{{ t(ACTION_LABELS[action]) }}
						</AppButton>
					</span>
				</li>
				<li v-if="files.length > shownFiles" class="transfer-conflicts__more">
					<AppButton kind="quiet" size="small" @click="shownFiles += ROWS_SHOWN">
						{{ t(uploadPreflightMessages.more, { count: number(files.length - shownFiles) }) }}
					</AppButton>
				</li>
			</ul>
		</div>
		<div v-if="mayControl && (!give || waitingTotal > 1)" class="transfer-conflicts__options">
			<label class="app-check">
				<input v-model="applyToAll" type="checkbox" />
				{{ applyLabel }}
			</label>
			<label v-if="!give" class="app-check">
				<input v-model="always" type="checkbox" />
				{{ t(copy.always) }}
			</label>
			<div
				v-if="!give"
				class="transfer-conflicts__scope"
				role="radiogroup"
				:aria-label="t(copy.alwaysWhere)"
			>
				<label class="app-check">
					<input v-model="where" type="radio" value="host" :name="scopeName" @click="always = true" />
					{{ hostLabel }}
				</label>
				<label class="app-check">
					<input v-model="where" type="radio" value="global" :name="scopeName" @click="always = true" />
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
import { formatCount, isSingular, type LocalizedMessage, message } from "../../i18n/messages.js";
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
import AppButton from "../AppButton.vue";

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
const one = (count: number) => isSingular(language.locale, count);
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

/** Skip last: it is the main one of a question. */
function actionsFor(items: readonly UploadItemView[]): TransferConflictAction[] {
	const offered = conflictActions(items);
	return (["replace", "keep_both", "skip"] as const).filter((action) => offered.includes(action));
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
.transfer-conflicts {
	margin: 6px 0 2px;
	padding: 10px 12px;
}

.transfer-conflicts__text {
	margin: 0 0 8px;
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.transfer-conflicts__actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 6px;
}

.transfer-conflicts__block + .transfer-conflicts__block {
	margin-top: 12px;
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
	/* The focus ring of its buttons, which the list would cut. */
	padding: 4px 2px;
	font-size: 11px;
}

.transfer-conflicts__more {
	padding: 2px;
}

.transfer-conflicts__name {
	font-weight: 600;
	overflow-wrap: anywhere;
}

.transfer-conflicts__detail {
	color: var(--s-soft);
}

.transfer-conflicts__options {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px 14px;
	margin-top: 10px;
}

.transfer-conflicts__scope {
	display: inline-flex;
	flex-wrap: wrap;
	gap: 6px 14px;
}

.transfer-conflicts__file .transfer-conflicts__actions {
	margin-left: auto;
}
</style>
