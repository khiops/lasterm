<template>
	<!-- While files are dragged over a terminal (#837): over the terminal area, below its header
	     and banner, where they would go, the host first, in its colour; or why they cannot. Once a
	     refused drop is let go here, "Request write" is offered for a moment. -->
	<div v-if="hover" class="upload-drop surface-float" :class="{ 'upload-drop--refused': hover.decision.kind === 'refuse' }" :style="accent" aria-hidden="true">
		<div class="upload-drop__card app-float">
			<p class="upload-drop__title">
				<HostBadge v-if="host" :host="host" :size="20" />
				<span>{{ text }}</span>
			</p>
			<p v-for="warning in warnings" :key="warning" class="upload-drop__warn text-warning">{{ warning }}</p>
		</div>
	</div>
	<div v-else-if="refused" class="upload-drop upload-drop--note surface-float" :style="accent" role="status">
		<div class="upload-drop__card app-float">
			<p class="upload-drop__title">{{ refusedText }}</p>
			<div class="upload-drop__actions">
				<AppButton @click="transfers.clearRefusal()">{{ t(copy.dismiss) }}</AppButton>
				<AppButton v-if="refused.reason === 'reader'" kind="main" @click="requestWrite">
					{{ t(filesBrowserMessages.requestWrite) }}
				</AppButton>
			</div>
		</div>
	</div>
</template>

<script setup lang="ts">
import type { Host } from "@lasterm/shared";
import { computed } from "vue";
import { filesBrowserMessages } from "../../i18n/files-browser-messages.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { uploadPreflightMessages as copy } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import { overlayText, refusalText } from "../../utils/upload-drop.js";
import AppButton from "../AppButton.vue";
import HostBadge from "../HostBadge.vue";

const props = defineProps<{
	paneId: string | null;
	channelId: string | null;
	host: Host | undefined;
	hostLabel: string;
	/** The host's badge colour, which the overlay's edge takes. */
	color: string | null;
}>();

const transfers = useTransfersStore();
const filesPanel = useFilesPanelStore();
const writeLockStore = useWriteLockStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);

const hover = computed(() => {
	const h = transfers.dropHover;
	if (h === null || h.place !== "pane" || h.paneId !== props.paneId) return null;
	return h;
});

const refused = computed(() => {
	const r = transfers.refusal;
	return r !== null && r.paneId === props.paneId ? r : null;
});

const text = computed(() => {
	const h = hover.value;
	if (h === null) return "";
	if (h.decision.kind === "refuse") return refusalText(h.decision.reason, props.hostLabel, language.locale);
	return overlayText({ count: h.count, hostLabel: props.hostLabel, dir: h.dir, origin: h.origin }, language);
});

const refusedText = computed(() => (refused.value === null ? "" : refusalText(refused.value.reason, props.hostLabel, language.locale)));

/** A program in the foreground, or a terminal that shows another host (#834): said before the drop. */
const warnings = computed(() => {
	if (hover.value?.decision.kind !== "take" || props.channelId === null) return [];
	const live = filesPanel.liveCwdFor(props.channelId);
	const out: string[] = [];
	if (live?.otherHost !== undefined) {
		out.push(t(copy.otherHost, { shown: live.otherHost, target: props.hostLabel }));
	} else if (live?.atPrompt === false && live.foreground !== undefined) {
		out.push(t(copy.foreground, { program: live.foreground }));
	}
	return out;
});

const accent = computed(() => (props.color === null ? {} : { "--upload-drop-accent": props.color }));

function requestWrite(): void {
	if (props.channelId !== null) writeLockStore.claim(props.channelId);
	transfers.clearRefusal();
}
</script>

<style scoped>
.upload-drop {
	/* Set from script on this element: the terminal's top by the pane, the
	   host's colour here. Declared, unset, for the linter (#936). */
	--upload-drop-top: initial;
	--upload-drop-accent: initial;
	position: absolute;
	left: 0;
	right: 0;
	bottom: 0;
	top: var(--upload-drop-top, 0);
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 16px;
	z-index: 35;
	pointer-events: none;
	border: 2px dashed var(--upload-drop-accent, var(--s-mark));
	background: rgba(var(--nt-accent-rgb, 100, 149, 237), 0.12);
}

.upload-drop--refused {
	border-color: var(--s-line);
	background: rgba(var(--nt-bg-rgb), 0.5);
}

.upload-drop--note {
	border: none;
	background: transparent;
	align-items: flex-end;
}

.upload-drop--note .upload-drop__card {
	pointer-events: all;
}

.upload-drop__card {
	max-width: min(460px, 100%);
	max-height: 100%;
	overflow-y: auto;
	padding: 12px 16px;
	border-color: var(--upload-drop-accent, var(--s-mark));
	font-size: 13px;
}

.upload-drop__title {
	display: flex;
	align-items: center;
	gap: 8px;
	margin: 0;
	overflow-wrap: anywhere;
}

.upload-drop__warn {
	margin: 6px 0 0;
	font-size: 12px;
	font-weight: 600;
}

.upload-drop__actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 6px;
	margin-top: 10px;
}
</style>
