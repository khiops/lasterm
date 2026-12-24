<template>
	<!-- Before any byte moves (#837): what will be sent, to which host and folder, the host
	     first. Counting shows with Cancel; a large upload warns; names the host cannot hold are
	     listed for the whole tree. Esc cancels, and the keyboard goes back where it was. -->
	<FilesQuestion
		v-if="shown && p"
		ref="frame"
		class="upload-confirm"
		:place="place"
		:aria-labelledby="`${titleId} ${dirId}`"
		@keydown.esc.stop.prevent="cancel"
	>
		<template #title>
			<span :id="titleId" class="upload-confirm__title">
				<HostBadge v-if="host" :host="host" :size="16" />
				<span>{{ t(copy.uploadTo) }} <strong>{{ hostLabel }}</strong></span>
			</span>
		</template>

		<div class="files-question__to">
			<span :id="dirId" class="upload-confirm__to">› <code>{{ p.target.dir }}</code></span>
			<AppButton v-if="mayChoose && !choosing" size="small" @click="startChoosing">{{ t(copy.chooseFolder) }}</AppButton>
		</div>
		<div v-if="choosing" class="files-question__to">
			<input
				ref="dirInput"
				v-model="dirText"
				class="app-field upload-confirm__input"
				type="text"
				:aria-label="t(copy.destination)"
				spellcheck="false"
				autocomplete="off"
				@keydown.enter.prevent="applyDir"
			/>
			<AppButton @click="applyDir">{{ t(copy.useFolder) }}</AppButton>
		</div>
		<p class="text-soft">{{ originText }}</p>

		<p v-if="p.phase === 'counting'" role="status">{{ countingText(p.counts, language) }}</p>
		<template v-else>
			<p>{{ summary }}</p>
			<p v-if="transfers.pendingJoins !== null">
				{{ t(copy.resume, { upload: transfers.pendingJoins }) }}
			</p>
			<p v-if="limit !== null" :class="p.limits.refuse ? 'text-error' : 'text-warning'" role="alert">{{ limit }}</p>
			<template v-if="p.problems.length > 0">
				<p class="text-warning">
					{{ t(isSingular(language.locale, p.problems.length) ? copy.oneBadName : copy.otherBadNames, { count: number(p.problems.length), host: hostLabel }) }}
				</p>
				<ul class="upload-confirm__problems">
					<li v-for="problem in p.problems.slice(0, PROBLEMS_SHOWN)" :key="problem.relPath">
						<code>{{ problem.relPath }}</code>: {{ problem.reason }}
					</li>
					<li v-if="p.problems.length > PROBLEMS_SHOWN">
						{{ t(copy.more, { count: number(p.problems.length - PROBLEMS_SHOWN) }) }}
					</li>
				</ul>
			</template>
			<div v-if="p.target.confirm && !p.limits.refuse" class="upload-confirm__options">
				<label class="app-check">
					<input v-model="dontAsk" type="checkbox" />
					{{ t(pasteConfirmMessages.dontAsk) }}
				</label>
				<div
					class="upload-confirm__scope"
					:class="{ 'upload-confirm__scope--off': !dontAsk }"
					role="radiogroup"
					:aria-label="t(pasteConfirmMessages.scope)"
				>
					<label class="app-check">
						<input v-model="where" type="radio" value="host" :name="scopeName" @click="dontAsk = true" />
						{{ hostLabel }}
					</label>
					<label class="app-check">
						<input v-model="where" type="radio" value="global" :name="scopeName" @click="dontAsk = true" />
						{{ t(pasteConfirmMessages.everywhere) }}
					</label>
				</div>
			</div>
		</template>

		<template #foot>
			<p v-if="transfers.pendingError !== null" class="text-error" role="alert">{{ transfers.pendingError }}</p>
		</template>
		<template #buttons>
			<AppButton v-if="p.phase === 'counting'" ref="primary" @click="cancel">{{ t(dialogActions.cancel) }}</AppButton>
			<AppButton v-else-if="p.limits.refuse" ref="primary" @click="cancel">{{ t(appMessages.close) }}</AppButton>
			<template v-else>
				<AppButton @click="cancel">{{ t(dialogActions.cancel) }}</AppButton>
				<AppButton ref="primary" kind="main" :disabled="p.phase === 'starting'" @click="upload(p.problems.length > 0)">
					{{ t(p.problems.length > 0 ? copy.skipInvalid : p.phase === "starting" ? copy.starting : copy.upload) }}
				</AppButton>
			</template>
		</template>
	</FilesQuestion>
</template>

<script setup lang="ts">
import { type ComponentPublicInstance, computed, nextTick, ref, useId, watch } from "vue";
import { appMessages } from "../../i18n/app-messages.js";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../../i18n/messages.js";
import { pasteConfirmMessages } from "../../i18n/terminal-dialog-messages.js";
import { uploadPreflightMessages as copy } from "../../i18n/upload-preflight-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { countingText, limitText, walkSummary } from "../../utils/upload-drop.js";
import AppButton from "../AppButton.vue";
import HostBadge from "../HostBadge.vue";
import FilesQuestion from "./FilesQuestion.vue";

const props = defineProps<{
	/** Where this card shows: over a pane, or in the files panel. */
	place: "pane" | "panel";
	/** Over a pane: which one. */
	paneId?: string | null;
}>();

const emit = defineEmits<{
	/** The card went: the keyboard goes back where it was. */
	(e: "done"): void;
}>();

const PROBLEMS_SHOWN = 20;

const transfers = useTransfersStore();
const hostsStore = useHostsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const number = (count: number) => formatCount(language.formatLocale, count);
const titleId = useId();
const dirId = useId();
const scopeName = useId();

const p = computed(() => transfers.pending);
const shown = computed(() => {
	const pending = p.value;
	if (pending === null || !transfers.pendingShown || pending.target.place !== props.place) return false;
	return props.place === "panel" || pending.target.paneId === (props.paneId ?? null);
});
const host = computed(() => hostsStore.hosts.find((h) => h.id === p.value?.target.hostId));
const hostLabel = computed(() => host.value?.label ?? t(copy.thisHost));
const limit = computed(() => (p.value === null ? null : limitText(p.value.limits, p.value.counts, language)));
const originText = computed(() => t(copy[p.value?.target.origin ?? "folder"]));
const summary = computed(() => {
	const pending = p.value;
	return pending?.walk ? walkSummary(pending.roots, pending.walk.counts, pending.walk.skipped, language) : "";
});

/** Another folder may be asked for: neither while counting, nor for an upload that is refused or has names to skip. */
const mayChoose = computed(
	() => p.value !== null && p.value.phase !== "counting" && !p.value.limits.refuse && p.value.problems.length === 0,
);

const frame = ref<InstanceType<typeof FilesQuestion> | null>(null);
const primary = ref<ComponentPublicInstance | null>(null);
/** The main button; Cancel while counting, Close when refused. */
const focusPrimary = () => (primary.value?.$el as HTMLElement | undefined)?.focus();
const dontAsk = ref(false);
const where = ref<"host" | "global">("host");
const choosing = ref(false);
const dirText = ref("");
const dirInput = ref<HTMLInputElement | null>(null);

// Right after the drop or the pick, the card takes the keyboard: it is the answer to a gesture.
watch(
	() => [shown.value, p.value?.phase] as const,
	([now, phase]) => {
		// Another upload took the place of the one a folder was typed for.
		if (phase === "counting") choosing.value = false;
		if (!now) return;
		void nextTick(() => {
			if (frame.value?.card?.contains(document.activeElement) === false) focusPrimary();
		});
	},
	{ immediate: true },
);

function finish(): void {
	choosing.value = false;
	dontAsk.value = false;
	emit("done");
}

function cancel(): void {
	transfers.cancelPending();
	finish();
}

async function upload(skipProblems: boolean): Promise<void> {
	await transfers.confirmPending({ skipProblems, dontAskAgain: dontAsk.value ? where.value : null });
	if (transfers.pending === null) finish();
}

function startChoosing(): void {
	dirText.value = p.value?.target.dir ?? "";
	choosing.value = true;
	void nextTick(() => {
		dirInput.value?.focus();
		dirInput.value?.select();
	});
}

function applyDir(): void {
	transfers.retargetPending(dirText.value);
	choosing.value = false;
	void nextTick(focusPrimary);
}
</script>

<style scoped>
.upload-confirm__title {
	display: flex;
	align-items: center;
	gap: 6px;
}

.upload-confirm__to {
	flex: 1;
	min-width: 0;
	margin-block: 4px;
}

.upload-confirm__input {
	flex: 1 1 140px;
	min-width: 0;
	font-family: monospace;
}

.upload-confirm__problems {
	margin: 0 0 8px;
	padding-left: 16px;
	max-height: 140px;
	overflow-y: auto;
	font-size: 11px;
}

.upload-confirm__options,
.upload-confirm__scope {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px 14px;
}

.upload-confirm__options {
	margin-bottom: 8px;
}

.upload-confirm__scope--off .app-check {
	color: var(--s-soft);
}
</style>
