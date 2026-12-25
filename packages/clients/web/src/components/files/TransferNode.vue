<template>
	<!-- A file or a folder of an upload (#837) or a download (#840): its state in words; a folder sums what it holds,
	     expands into it, and collapses to one line once everything in it is there. -->
	<li class="node">
		<div class="node__row" :class="{ 'node__row--warn': warn }">
			<AppButton
				v-if="isFolder && !placedFolder"
				kind="quiet"
				size="small"
				icon
				class="node__expand"
				:aria-expanded="open"
				:label="t(open ? copy.collapseFolder : copy.expandFolder, { name: node.name })"
				@click="open = !open"
			>
				<FilesIcon :name="open ? 'chevron-down' : 'chevron-right'" />
			</AppButton>
			<span v-else class="node__space" aria-hidden="true" />
			<FilesIcon :name="isFolder ? 'folder' : 'file'" />
			<span :id="nameId" class="node__name" :title="node.item.relPath">{{ node.name }}</span>
			<span class="node__state">{{ text }}</span>
			<AppButton
				v-if="retry && (retryCount > 0 || cancelledItself)"
				:id="retryId"
				kind="quiet"
				size="small"
				:aria-labelledby="`${retryId} ${nameId}`"
				data-node-retry
				@click="retry(node.item.itemId)"
			>
				{{ retryLabel }}
			</AppButton>
			<AppButton
				v-if="cancel && cancelCount > 0"
				:id="cancelId"
				kind="quiet"
				size="small"
				:aria-labelledby="`${cancelId} ${nameId}`"
				data-node-cancel
				@click="cancel(node.item.itemId)"
			>
				{{ t(dialogActions.cancel) }}
			</AppButton>
		</div>
		<div v-if="!isFolder && node.item.state === 'sending'" class="node__bar" aria-hidden="true">
			<div class="node__fill" :style="{ width: `${percent}%` }" />
		</div>
		<ul v-if="isFolder && open && !placedFolder" class="node__children">
			<TransferNode
				v-for="child in shownChildren"
				:key="child.item.itemId"
				:node="child"
				:direction="direction"
				:retry="retry"
				:cancel="cancel"
			/>
			<li v-if="node.children.length > shownChildren.length" class="node__more">
				<AppButton kind="quiet" size="small" @click="shown += ROWS_SHOWN">
					{{ t(uploadPreflightMessages.more, { count: number(node.children.length - shownChildren.length) }) }}
				</AppButton>
			</li>
		</ul>
	</li>
</template>

<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { downloadListMessages } from "../../i18n/download-list-messages.js";
import { filesBrowserMessages } from "../../i18n/files-browser-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferListMessages as copy } from "../../i18n/transfer-list-messages.js";
import { uploadPreflightMessages } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import {
	cancellable,
	folderText,
	isFullyPlaced,
	itemText,
	percentOf,
	retriable,
	type TreeNode,
	type UploadCounts,
} from "../../utils/transfers-view.js";
import AppButton from "../AppButton.vue";
import FilesIcon from "./FilesIcon.vue";

const props = defineProps<{
	node: TreeNode;
	direction: "upload" | "download";
	/** Send, or fetch, an item again, and stop one: absent for a reader. */
	retry?: ((itemId: number) => void) | undefined;
	cancel?: ((itemId: number) => void) | undefined;
}>();

/** The rows a folder draws first, and as many more each time they are asked for. */
const ROWS_SHOWN = 200;

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);
const open = ref(false);
const shown = ref(ROWS_SHOWN);
// A button's name ends with its item's: a list of them reads as more than "Retry, Retry".
const nameId = useId();
const retryId = useId();
const cancelId = useId();

const isFolder = computed(() => props.node.item.kind === "dir");
const placedFolder = computed(() => isFolder.value && isFullyPlaced(props.node.counts));
const text = computed(() =>
	isFolder.value
		? props.node.counts.files === 0
			? itemText(props.node.item, language, props.direction)
			: folderText(props.node.counts, language)
		: itemText(props.node.item, language, props.direction),
);
const warn = computed(() => {
	const states = props.node.counts.states;
	return (states.failed ?? 0) + (states.conflict ?? 0) > 0 || props.node.item.state === "failed";
});
/** A folder that holds no file is cancelled as itself in a download. */
const counted = computed<UploadCounts>(() =>
	props.direction === "download" && isFolder.value && props.node.counts.files === 0
		? { files: 1, bytes: 0, acked: 0, states: { [props.node.item.state]: 1 } }
		: props.node.counts,
);
const retryCount = computed(() => retriable(props.node.counts));
const retryLabel = computed(() => {
	const count = retryCount.value;
	if (!isFolder.value || count === 0) return t(filesBrowserMessages.retry);
	const { retryOne, retryOther } = downloadListMessages;
	return t(isSingular(language.locale, count) ? retryOne : retryOther, { count: number(count) });
});
/** A file, or a download's folder without files, that was cancelled: its own Retry takes it again. */
const cancelledItself = computed(
	() =>
		props.node.item.state === "cancelled" &&
		(!isFolder.value || (props.direction === "download" && props.node.counts.files === 0)),
);
const cancelCount = computed(() => cancellable(counted.value));
const percent = computed(() => percentOf({ bytes: props.node.item.size, acked: props.node.item.acked }));
const shownChildren = computed(() => props.node.children.slice(0, shown.value));
</script>

<style scoped>
.node {
	font-size: 11px;
}

.node__row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 0 4px;
	min-width: 0;
	min-height: 24px;
}

.node__space {
	width: 24px;
	flex-shrink: 0;
}

.node__name {
	flex: 1 1 60px;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.node__state {
	min-width: 0;
	margin-left: auto;
	overflow-wrap: anywhere;
	color: var(--s-soft);
}

.node__row--warn .node__state {
	color: var(--s-warning);
	font-weight: 600;
}

.node__bar {
	height: 2px;
	margin: 0 0 2px 46px;
	background: var(--s-hover);
}

.node__fill {
	height: 100%;
	background: var(--s-mark);
}

.node__children {
	margin: 0 0 0 14px;
	padding: 0;
	list-style: none;
}

.node__more {
	padding: 1px 0 1px 20px;
}

@media (forced-colors: active) {
	.node__bar {
		outline: 1px solid CanvasText;
	}

	.node__fill {
		forced-color-adjust: none;
		background: Highlight;
	}
}
</style>
