<template>
	<!-- No box of its own: its parts are the header's, which fits them to its width
	     (usePaneHeaderFit). -->
	<div v-if="!isDead" class="wl-indicator" :class="stateClass">
		<span class="wl-dot" role="img" :aria-label="tooltip" :title="tooltip" />
		<span v-if="label" class="wl-label" :title="tooltip">{{ label }}</span>

		<AppButton
			v-if="isReader"
			size="small"
			class="wl-action-btn"
			:aria-label="text(copy.request)"
			:title="text(copy.requestTitle)"
			@click="handleClaim"
		>
			<AppIcon name="write" />
			<span class="wl-action-text">{{ text(copy.request) }}</span>
		</AppButton>

		<AppButton
			v-if="isReader && !isFree"
			size="small"
			class="wl-action-btn wl-force"
			:aria-label="text(copy.force)"
			:title="text(copy.forceTitle)"
			@click="handleForce"
		>
			<AppIcon name="force" />
			<span class="wl-action-text">{{ text(copy.force) }}</span>
		</AppButton>

		<AppButton
			v-if="isCurrentWriter"
			kind="quiet"
			size="small"
			class="wl-release"
			:title="text(copy.releaseTitle)"
			@click="handleRelease"
		>
			{{ text(copy.release) }}
		</AppButton>
	</div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { writeLockMessages as copy } from "../i18n/write-lock-messages.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";

const props = defineProps<{
	/** The pane's terminal; null until it has started. */
	channelId: string | null;
	isDead?: boolean;
}>();

const writeLockStore = useWriteLockStore();
const authStore = useAuthStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

const lockState = computed(() => {
	if (!props.channelId) return null;
	return writeLockStore.locks.get(props.channelId) ?? null;
});

const isCurrentWriter = computed(() => {
	if (!props.channelId) return false;
	return writeLockStore.isWriter(props.channelId);
});

const isReader = computed(() => {
	if (!props.channelId) return false;
	// Reader = authenticated but not the current writer
	return authStore.clientId !== null && !isCurrentWriter.value;
});

const hasHolder = computed(() => lockState.value?.holder !== null && lockState.value?.holder !== undefined);

// Kept for the writer that just left, whose window may come back within the
// hub's grace (#846): nobody writes meanwhile, and taking it is still possible.
const isReserved = computed(() => !hasHolder.value && lockState.value?.reserved === true);

const isFree = computed(() => !isCurrentWriter.value && !hasHolder.value && !isReserved.value);

const stateClass = computed(() => {
	if (isCurrentWriter.value) return "state-writer";
	if (hasHolder.value) return "state-reader";
	if (isReserved.value) return "state-reserved";
	return "state-free";
});

/** The state's word, beside the dot, where this window cannot write for another's sake. */
const label = computed(() => {
	if (isCurrentWriter.value) return null;
	if (hasHolder.value) return text(copy.reader);
	return isReserved.value ? text(copy.reconnecting) : null;
});

const tooltip = computed(() => {
	const holder = lockState.value?.holder;
	if (isCurrentWriter.value) return text(copy.yourLock);
	if (holder) return text(copy.otherLock, { client: holder });
	if (isReserved.value) {
		return text(copy.reconnectingTitle);
	}
	return text(copy.free);
});

function handleClaim(): void {
	if (props.channelId) writeLockStore.claim(props.channelId);
}

function handleForce(): void {
	if (props.channelId) writeLockStore.forceTake(props.channelId);
}

function handleRelease(): void {
	if (props.channelId) writeLockStore.release(props.channelId);
}
</script>

<style scoped>
.wl-indicator {
	display: contents;
}

/* Four shapes, so that no state is told by its colour alone: full while this window writes, a
   ring while another does, a dashed ring while that one reconnects, a small ring for nobody. */
.wl-dot {
	box-sizing: border-box;
	width: 10px;
	height: 10px;
	border-radius: 50%;
	flex-shrink: 0;
}

.state-writer .wl-dot {
	background: var(--nt-card-live);
}

/* Forced colours draw no ground but the system's: the full dot takes the text's colour. */
@media (forced-colors: active) {
	.state-writer .wl-dot {
		background: CanvasText;
	}
}

.state-reader .wl-dot {
	border: 2px solid var(--s-soft);
}

.state-reserved .wl-dot {
	border: 2px dashed var(--nt-card-waiting);
}

.state-free .wl-dot {
	width: 7px;
	height: 7px;
	border: 1px solid var(--s-soft);
}

.wl-label {
	flex-shrink: 0;
	font-size: 11px;
	font-weight: 500;
	white-space: nowrap;
	user-select: none;
}

/* A header short of room gives up the word, then the actions' own words. */
.pane-header[data-drops~="word"] .wl-label,
.pane-header[data-drops~="labels"] .wl-action-text {
	display: none;
}

.pane-header[data-drops~="labels"] .wl-action-btn {
	width: 24px;
	padding: 0;
}

/* Its place is kept, and Tab reaches it, while it does not show: on a pane that is not the
   active one, until the pane is hovered or the keyboard is in its header. A pointer cannot find
   it hidden, since a mouse shows it on its way there. */
.wl-release {
	opacity: 0;
}

.terminal-pane--active .wl-release,
.terminal-pane:hover .wl-release,
.pane-header:has(:focus-visible) .wl-release {
	opacity: 1;
}

/* A finger hovers nothing, even on a machine that has a mouse too. */
@media (any-pointer: coarse), (any-hover: none) {
	.wl-release {
		opacity: 1;
	}
}
</style>
