<template>
	<!-- A file or a folder of an upload (#837) or a download (#840): its state in words; a folder sums what it holds,
	     expands into it, and collapses to one line once everything in it is there. -->
	<li class="node">
		<div class="node__row" :class="{ 'node__row--warn': warn }">
			<button
				v-if="isFolder && !placedFolder"
				type="button"
				class="node__expand"
				:aria-expanded="open"
				:aria-label="t(open ? copy.collapseFolder : copy.expandFolder, { name: node.name })"
				@click="open = !open"
			>
				<FilesIcon :name="open ? 'chevron-down' : 'chevron-right'" />
			</button>
			<span v-else class="node__space" aria-hidden="true" />
			<FilesIcon :name="isFolder ? 'folder' : 'file'" />
			<span :id="nameId" class="node__name" :title="node.item.relPath">{{ node.name }}</span>
			<span class="node__state">{{ text }}</span>
			<button
				v-if="retry && retryCount > 0"
				:id="retryId"
				type="button"
				class="node__btn"
				:aria-labelledby="`${retryId} ${nameId}`"
				@click="retry(node.item.itemId)">
				{{ isFolder ? t(copy.retryFolder, { count: number(retryCount) }) : t(filesBrowserMessages.retry) }}
			</button>
			<button
				v-if="cancel && cancelCount > 0"
				:id="cancelId"
				type="button"
				class="node__btn"
				:aria-labelledby="`${cancelId} ${nameId}`"
				@click="cancel(node.item.itemId)">
				{{ t(dialogActions.cancel) }}
			</button>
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
				<button type="button" class="node__more-button" @click="shown += ROWS_SHOWN">
					{{ t(uploadPreflightMessages.more, { count: number(node.children.length - shownChildren.length) }) }}
				</button>
			</li>
		</ul>
	</li>
</template>

<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { filesBrowserMessages } from "../../i18n/files-browser-messages.js";
import { formatCount, type LocalizedMessage, message } from "../../i18n/messages.js";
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
/** A folder that holds no file is fetched, retried and cancelled as itself in a download. */
const counted = computed<UploadCounts>(() =>
	props.direction === "download" && isFolder.value && props.node.counts.files === 0
		? { files: 1, bytes: 0, acked: 0, states: { [props.node.item.state]: 1 } }
		: props.node.counts,
);
const retryCount = computed(() => retriable(counted.value));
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
	align-items: center;
	gap: 4px;
	min-width: 0;
	padding: 1px 0;
}

.node__row--warn .node__state {
	color: var(--nt-badge-warning, var(--nt-badge));
	font-weight: 600;
}

.node__expand {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	width: 16px;
	height: 16px;
	padding: 0;
	border: none;
	background: transparent;
	color: inherit;
	cursor: pointer;
}

.node__space {
	width: 16px;
	flex-shrink: 0;
}

.node__name {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.node__state {
	flex-shrink: 0;
	margin-left: auto;
	color: var(--nt-text-secondary);
}

.node__btn {
	flex-shrink: 0;
	padding: 0 6px;
	border: 1px solid var(--nt-border);
	border-radius: 3px;
	background: transparent;
	color: inherit;
	font: inherit;
	font-size: 11px;
	cursor: pointer;
}

.node__expand:focus-visible,
.node__more-button:focus-visible,
.node__btn:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 1px;
}

.node__bar {
	height: 2px;
	margin: 0 0 2px 36px;
	background: var(--nt-border);
}

.node__fill {
	height: 100%;
	background: var(--nt-accent);
}

.node__children {
	margin: 0 0 0 14px;
	padding: 0;
	list-style: none;
}

.node__more {
	padding: 1px 0 1px 20px;
}

.node__more-button {
	padding: 0;
	border: none;
	background: none;
	color: var(--nt-accent);
	font: inherit;
	font-weight: 600;
	cursor: pointer;
}
</style>
