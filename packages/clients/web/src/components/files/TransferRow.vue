<template>
	<!-- What an upload's row and a download's share: a name, where it goes, a bar, bytes and rate, the
	     state in words, and the tree on demand. -->
	<div class="transfer-row" :class="{ 'transfer-row--warn': warn }">
		<div class="transfer-row__head">
			<button
				type="button"
				class="transfer-row__expand"
				:aria-expanded="open"
				:aria-label="t(open ? copy.hideFiles : copy.showFiles, { upload: label })"
				@click="open = !open"
			>
				<FilesIcon :name="open ? 'chevron-down' : 'chevron-right'" />
			</button>
			<slot name="icon" />
			<span class="transfer-row__name" :title="`${label} → ${destination}`">{{ label }}</span>
			<span class="transfer-row__dest" :title="folder">→ {{ destination }}</span>
			<button
				v-if="dismissible"
				type="button"
				class="transfer-row__dismiss"
				:aria-label="t(copy.dismissUpload, { upload: label })"
				:title="t(uploadPreflightMessages.dismiss)"
				@click="emit('dismiss')"
			>
				<FilesIcon name="close" />
			</button>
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
				<button type="button" class="transfer-row__more-button" @click="shown += ROWS_SHOWN">
					{{ t(uploadPreflightMessages.more, { count: number(tree.length - shownRoots.length) }) }}
				</button>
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
/** Empty files and folders have no bytes to count: the bar is full once they are all there. */
const percent = computed(() =>
	props.totals.bytes === 0 && isFullyPlaced(props.totals) ? 100 : percentOf(props.totals),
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
	color: var(--nt-sidebar-text, var(--nt-fg));
}

.transfer-row + .transfer-row {
	border-top: 1px dashed var(--nt-border);
}

.transfer-row__head {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
}

.transfer-row__expand,
.transfer-row__dismiss {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	width: 18px;
	height: 18px;
	padding: 0;
	border: none;
	border-radius: 3px;
	background: transparent;
	color: inherit;
	cursor: pointer;
}

.transfer-row__dismiss {
	margin-left: auto;
	color: var(--nt-text-secondary);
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
	color: var(--nt-text-secondary);
}

.transfer-row__bar {
	height: 4px;
	margin: 4px 0 2px 24px;
	border-radius: 2px;
	background: var(--nt-border);
	overflow: hidden;
}

.transfer-row__fill {
	height: 100%;
	background: var(--nt-accent);
}

.transfer-row--warn .transfer-row__fill {
	background: var(--nt-badge-warning, var(--nt-badge));
}

.transfer-row__line {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 8px;
	margin: 0 0 0 24px;
	font-size: 11px;
	color: var(--nt-text-secondary);
}

.transfer-row__state {
	color: var(--nt-sidebar-text, var(--nt-fg));
}

.transfer-row--warn .transfer-row__state {
	color: var(--nt-badge-warning, var(--nt-badge));
	font-weight: 600;
}

:slotted(.transfer-row__note) {
	margin: 2px 0 0 24px;
	font-size: 11px;
	color: var(--nt-text-secondary);
}

:slotted(.transfer-row__actions) {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin: 4px 0 0 24px;
}

:slotted(.transfer-row__actions) button {
	padding: 1px 8px;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	background: transparent;
	color: inherit;
	font: inherit;
	font-size: 11px;
	cursor: pointer;
}

.transfer-row__expand:focus-visible,
.transfer-row__dismiss:focus-visible,
.transfer-row__more-button:focus-visible,
:slotted(.transfer-row__actions) button:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 1px;
}

.transfer-row__tree {
	margin: 4px 0 0 18px;
	padding: 0;
	list-style: none;
}

.transfer-row__more {
	padding: 2px 0 2px 22px;
	font-size: 11px;
}

.transfer-row__more-button {
	padding: 0;
	border: none;
	background: none;
	color: var(--nt-accent);
	font: inherit;
	font-weight: 600;
	cursor: pointer;
}
</style>
