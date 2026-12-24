<template>
	<!-- What an upload's row and a download's share: its direction, a name, where it goes, a bar, bytes
	     and rate, the state in words, and the tree on demand. -->
	<div class="transfer-row" :class="{ 'transfer-row--warn': warn, 'transfer-row--done': done }">
		<div class="transfer-row__head">
			<AppButton
				kind="quiet"
				size="small"
				icon
				class="transfer-row__expand"
				:aria-expanded="open"
				:label="t(open ? copy.hideFiles : copy.showFiles, { upload: label })"
				@click="open = !open"
			>
				<FilesIcon :name="open ? 'chevron-down' : 'chevron-right'" />
			</AppButton>
			<span class="transfer-row__direction" role="img" :aria-label="t(copy[direction])">
				<FilesIcon :name="direction" />
			</span>
			<span class="transfer-row__name" :title="`${label} → ${destination}`">{{ label }}</span>
			<span class="transfer-row__dest" :title="folder">→ {{ destination }}</span>
			<AppButton
				v-if="dismissible"
				kind="quiet"
				size="small"
				icon
				class="transfer-row__dismiss"
				:label="t(copy.dismissUpload, { upload: label })"
				@click="emit('dismiss')"
			>
				<FilesIcon name="close" />
			</AppButton>
		</div>
		<div
			class="transfer-row__bar"
			role="progressbar"
			:aria-label="progressLabel"
			aria-valuemin="0"
			aria-valuemax="100"
			:aria-valuenow="percent"
			:aria-valuetext="t(copy.progressValue, { percent: number(percent), state })"
		>
			<div class="transfer-row__fill" :style="{ width: `${percent}%` }" />
		</div>
		<p class="transfer-row__line">
			<span>{{ bytes }}</span>
			<span class="transfer-row__state">{{ state }}</span>
		</p>
		<slot />
		<ul v-if="open" class="transfer-row__tree" :aria-label="t(copy.files, { upload: label })">
			<TransferNode
				v-for="node in shownRoots"
				:key="node.item.itemId"
				:node="node"
				:direction="direction"
				:retry="retry"
				:cancel="cancel"
			/>
			<li v-if="tree.length > shownRoots.length" class="transfer-row__more">
				<AppButton kind="quiet" size="small" @click="shown += ROWS_SHOWN">
					{{ t(uploadPreflightMessages.more, { count: number(tree.length - shownRoots.length) }) }}
				</AppButton>
			</li>
		</ul>
	</div>
</template>

<script setup lang="ts">
import { computed, effect, onBeforeUnmount, ref, shallowRef, stop } from "vue";
import { formatCount, type LocalizedMessage, message } from "../../i18n/messages.js";
import { transferListMessages as copy } from "../../i18n/transfer-list-messages.js";
import { uploadPreflightMessages } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import {
	buildTree,
	bytesText,
	isFullyPlaced,
	needsAttention,
	percentOf,
	type TreeNode,
	type UploadCounts,
	type UploadItemView,
} from "../../utils/transfers-view.js";
import AppButton from "../AppButton.vue";
import FilesIcon from "./FilesIcon.vue";
import TransferNode from "./TransferNode.vue";

const props = defineProps<{
	direction: "upload" | "download";
	label: string;
	/** Where it goes, as the row says it, and that folder's whole path. */
	destination: string;
	folder: string;
	progressLabel: string;
	totals: UploadCounts;
	rate: number;
	state: string;
	dismissible: boolean;
	/** Whether every folder of it is there, which the totals do not tell: asked once they show nothing left. */
	foldersThere: () => boolean;
	/** Its items, read once the tree is open. */
	items: () => readonly UploadItemView[];
	/** Send or fetch an item again, and stop one: absent for a reader. */
	retry?: ((itemId: number) => void) | undefined;
	cancel?: ((itemId: number) => void) | undefined;
}>();
const emit = defineEmits<{ dismiss: [] }>();

/** The rows a level of the tree draws first, and as many more each time they are asked for. */
const ROWS_SHOWN = 200;

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);
const open = ref(false);
const shown = ref(ROWS_SHOWN);

const warn = computed(() => needsAttention(props.totals));
/** Everything arrived, folders included. */
const done = computed(
	() => (props.totals.files === 0 || isFullyPlaced(props.totals)) && props.foldersThere(),
);
/** Empty files and folders have no bytes to count: the bar is full once they are all there. */
const percent = computed(() =>
	props.totals.bytes === 0 && (done.value || isFullyPlaced(props.totals)) ? 100 : percentOf(props.totals),
);
const bytes = computed(() => bytesText(props.totals, props.rate, language));
/** Below this, the tree is rebuilt at each update. */
const QUICK_BUILD_MS = 10;
const tree = shallowRef<TreeNode[]>([]);
let took = 0;
let later: ReturnType<typeof setTimeout> | null = null;
// Updates come four times a second, and a tree of 100,000 files takes over 100 ms: a slow one is
// rebuilt a tenth of the time at most.
const build = effect(
	() => {
		const began = performance.now();
		tree.value = open.value ? buildTree(props.items(), props.direction) : [];
		took = performance.now() - began;
	},
	{
		scheduler: () => {
			if (later !== null) return;
			later = setTimeout(
				() => {
					later = null;
					build();
				},
				took < QUICK_BUILD_MS ? 0 : 10 * took,
			);
		},
	},
);
onBeforeUnmount(() => {
	stop(build);
	if (later !== null) clearTimeout(later);
});
const shownRoots = computed(() => tree.value.slice(0, shown.value));
</script>

<style scoped>
.transfer-row {
	padding: 6px 0;
	font-size: 12px;
	color: var(--s-text);
}

.transfer-row__head {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
}

.transfer-row__direction {
	display: inline-flex;
	flex-shrink: 0;
	color: var(--s-soft);
}

.transfer-row__dismiss {
	margin-left: auto;
}

.transfer-row__name {
	flex-shrink: 0;
	max-width: 50%;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-weight: 600;
}

.transfer-row__dest {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 11px;
	color: var(--s-soft);
}

.transfer-row__bar {
	height: 4px;
	margin: 4px 0 4px 30px;
	border-radius: 2px;
	background: var(--s-hover);
	overflow: hidden;
}

.transfer-row__fill {
	height: 100%;
	border-radius: 2px;
	background: var(--s-mark);
}

.transfer-row--done .transfer-row__fill {
	background: var(--s-success);
}

.transfer-row--warn .transfer-row__fill {
	background: var(--s-warning);
}

.transfer-row__line {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 8px;
	margin: 0 0 0 30px;
	font-size: 11px;
	color: var(--s-soft);
}

.transfer-row__state {
	color: var(--s-text);
}

.transfer-row--warn .transfer-row__state {
	color: var(--s-warning);
	font-weight: 600;
}

:slotted(.transfer-row__note) {
	margin: 2px 0 0 30px;
	font-size: 11px;
	color: var(--s-soft);
}

/* The first button's word starts where the lines above do. */
:slotted(.transfer-row__actions) {
	display: flex;
	flex-wrap: wrap;
	gap: 2px;
	margin: 4px 0 0 21px;
}

.transfer-row__tree {
	margin: 4px 0 0 24px;
	padding: 0;
	list-style: none;
}

.transfer-row__more {
	padding: 2px 0 2px 20px;
}

/* Forced colours drop the fills: the bar keeps an outline, its part done the system's mark. */
@media (forced-colors: active) {
	.transfer-row__bar {
		outline: 1px solid CanvasText;
	}

	.transfer-row__fill,
	.transfer-row--done .transfer-row__fill,
	.transfer-row--warn .transfer-row__fill {
		forced-color-adjust: none;
		background: Highlight;
	}
}
</style>
