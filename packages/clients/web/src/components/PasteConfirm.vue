<template>
	<!-- A paste of several lines, held before any of it is sent (#1015): how many lines, the first
	     ones, Cancel and Paste. The card takes the keyboard, not Paste, so that a key typed right
	     after the paste does not confirm it unread; Tab reaches the buttons, Esc cancels. It stays in
	     its pane and dims nothing: the other panes go on being used. -->
	<div
		ref="card"
		class="paste-confirm app-float surface-float"
		role="dialog"
		:aria-labelledby="titleId"
		:aria-describedby="textId"
		tabindex="-1"
		data-own-escape
		@keydown.esc.stop.prevent="emit('cancel')"
	>
		<p :id="titleId" class="paste-confirm__title">{{ t(copy.title, { lines: formatCount(language.formatLocale, pending.lines) }) }}</p>
		<div class="paste-confirm__content">
			<p :id="textId" class="paste-confirm__text">
				{{ t(pending.bracketed ? copy.bracketed : copy.unbracketed) }}
			</p>
			<ol class="paste-confirm__preview" :aria-label="t(copy.firstLines)">
				<li v-for="(line, index) in previewLines" :key="index">{{ line }}</li>
			</ol>
			<p v-if="moreLines > 0" class="paste-confirm__more">
				{{ t(isSingular(language.locale, moreLines) ? copy.moreOne : copy.moreOther, { lines: formatCount(language.formatLocale, moreLines) }) }}
			</p>
		</div>
		<div class="paste-confirm__actions">
			<AppButton size="large" @click="emit('cancel')">{{ t(dialogActions.cancel) }}</AppButton>
			<AppButton size="large" kind="main" @click="onPaste">{{ t(copy.paste) }}</AppButton>
		</div>
		<div class="paste-confirm__options">
			<label class="app-check">
				<input v-model="dontAsk" type="checkbox" />
				{{ t(copy.dontAsk) }}
			</label>
			<div
				class="paste-confirm__scope"
				:class="{ 'paste-confirm__scope--off': !dontAsk }"
				role="radiogroup"
				:aria-label="t(copy.scope)"
			>
				<label class="app-check">
					<input v-model="where" type="radio" value="host" :name="scopeName" @change="dontAsk = true" />
					{{ hostLabel }}
				</label>
				<label class="app-check">
					<input v-model="where" type="radio" value="global" :name="scopeName" @change="dontAsk = true" />
					{{ t(copy.everywhere) }}
				</label>
			</div>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from "vue";
import type { PendingPaste } from "../composables/useTerminal.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { pasteConfirmMessages as copy } from "../i18n/terminal-dialog-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);

/** How many lines the card shows, and how much of each, in code points. */
const PREVIEW_LINES = 3;
const PREVIEW_CODE_POINTS = 80;

const props = defineProps<{
	pending: PendingPaste;
	/** The pane's host, for "Don't ask again". */
	hostLabel: string;
}>();

const emit = defineEmits<{
	/** Paste clicked; where not to ask again, if the box is checked. */
	(e: "paste", dontAskAgain: "host" | "global" | null): void;
	(e: "cancel"): void;
}>();

const titleId = useId();
const textId = useId();
const scopeName = useId();
const card = ref<HTMLElement | null>(null);
const dontAsk = ref(false);
const where = ref<"host" | "global">("host");

/** A line cut whole characters at a time: an emoji is never split in two. */
function cut(line: string): string {
	const points = Array.from(line);
	return points.length > PREVIEW_CODE_POINTS ? `${points.slice(0, PREVIEW_CODE_POINTS).join("")}…` : line;
}

const previewLines = computed(() => props.pending.preview.slice(0, PREVIEW_LINES).map(cut));
const moreLines = computed(() => Math.max(0, props.pending.lines - PREVIEW_LINES));

function onPaste(): void {
	emit("paste", dontAsk.value ? where.value : null);
}

/** The card takes the keyboard when it appears, and again for each paste it is given. */
function takeKeyboard(): void {
	void nextTick(() => card.value?.focus());
}
onMounted(takeKeyboard);
watch(
	() => props.pending.id,
	() => {
		dontAsk.value = false;
		where.value = "host";
		takeKeyboard();
	},
);

defineExpose({ card });
</script>

<style scoped>
/* In a pane too short for all of it, what is said and what to remember scroll, and the title,
   Cancel and Paste stay in view; lower than those, the card scrolls. */
.paste-confirm {
	position: absolute;
	left: 50%;
	top: 50%;
	transform: translate(-50%, -50%);
	z-index: 40;
	display: flex;
	flex-direction: column;
	width: min(440px, calc(100% - 32px));
	max-height: calc(100% - 32px);
	overflow-y: auto;
	font-size: 13px;
	line-height: 1.45;
}

.paste-confirm:focus {
	outline: none;
}

.paste-confirm:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 1px;
}

.paste-confirm__title {
	flex-shrink: 0;
	margin: 0;
	padding: 14px 16px 0;
	font-size: 15px;
	font-weight: 600;
	line-height: 1.35;
}

.paste-confirm__content {
	flex: 0 1 auto;
	min-height: 0;
	padding: 8px 16px 0;
	overflow-y: auto;
	overflow-wrap: anywhere;
}

.paste-confirm__content > :last-child {
	margin-bottom: 14px;
}

.paste-confirm__text {
	margin: 0 0 10px;
	color: var(--s-soft);
}

.paste-confirm__preview {
	margin: 0;
	padding: 8px 10px;
	list-style: none;
	border: 1px solid var(--s-line);
	border-radius: 8px;
	font-family: monospace;
	font-size: 12px;
	line-height: 1.5;
	white-space: pre;
	overflow-x: auto;
}

.paste-confirm__more {
	margin: 4px 0 0;
	color: var(--s-soft);
	font-size: 12px;
}

.paste-confirm__options {
	display: flex;
	flex-shrink: 1;
	min-height: 0;
	overflow-y: auto;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 16px;
	padding: 0 16px 14px;
}

.paste-confirm__scope {
	display: flex;
	flex-wrap: wrap;
	gap: 8px 16px;
}

.paste-confirm__scope--off .app-check {
	color: var(--s-soft);
}

.paste-confirm__actions {
	display: flex;
	flex-shrink: 0;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 8px;
	padding: 0 16px 14px;
}
</style>
