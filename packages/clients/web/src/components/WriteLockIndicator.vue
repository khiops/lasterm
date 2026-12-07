<template>
	<div v-if="!isDead" class="wl-indicator" :class="stateClass" :title="tooltip">
		<span class="wl-dot" aria-hidden="true" />
		<span class="wl-label">{{ label }}</span>

		<button
			v-if="isReader && channelId && !isDead"
			class="wl-action-btn"
			@click="handleClaim"
			:title="text(copy.requestTitle)"
		>
			{{ text(copy.request) }}
		</button>

		<button
			v-if="isReader && channelId && !isDead"
			class="wl-action-btn wl-force"
			@click="handleForce"
			:title="text(copy.forceTitle)"
		>
			{{ text(copy.force) }}
		</button>

		<button
			v-if="isCurrentWriter && channelId && !isDead"
			class="wl-action-btn wl-release"
			@click="handleRelease"
			:title="text(copy.releaseTitle)"
		>
			{{ text(copy.release) }}
		</button>
	</div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { writeLockMessages as copy } from "../i18n/write-lock-messages.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

const props = defineProps<{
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

const stateClass = computed(() => {
	if (isCurrentWriter.value) return "state-writer";
	if (hasHolder.value) return "state-reader";
	if (isReserved.value) return "state-reserved";
	return "state-free";
});

const label = computed(() => {
	if (isCurrentWriter.value) return text(copy.writer);
	if (hasHolder.value) return text(copy.reader);
	if (isReserved.value) return text(copy.reconnecting);
	return text(copy.noLock);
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
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 3px 8px;
	border-radius: 4px;
	font-size: 11px;
	font-weight: 500;
	user-select: none;
	background: rgba(0, 0, 0, 0.2);
}

.wl-dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	flex-shrink: 0;
}

.state-writer .wl-dot {
	background: var(--nt-green);
	box-shadow: 0 0 6px var(--nt-green);
}

.state-writer .wl-label {
	color: var(--nt-lock-fg);
}

.state-reader .wl-dot {
	background: var(--nt-text-secondary);
}

.state-reader .wl-label {
	color: var(--nt-lock-fg);
}

.state-free .wl-dot {
	background: var(--nt-tab-hover);
}

.state-free .wl-label {
	color: var(--nt-lock-fg);
}

.state-reserved .wl-dot {
	background: var(--nt-yellow);
}

.state-reserved .wl-label {
	color: var(--nt-lock-fg);
}

.wl-action-btn {
	height: 18px;
	padding: 0 6px;
	background: var(--nt-border);
	border: 1px solid var(--nt-tab-hover);
	border-radius: 3px;
	color: var(--nt-border-fg);
	font-size: 10px;
	cursor: pointer;
	transition: background 0.12s, color 0.12s;
	white-space: nowrap;
	line-height: 1;
}

.wl-action-btn:hover {
	background: var(--nt-tab-hover);
	color: var(--nt-tab-hover-fg);
}

.wl-force {
	border-color: var(--nt-badge);
	color: var(--nt-border-fg);
}

.wl-release {
	border-color: var(--nt-yellow);
	color: var(--nt-border-fg);
}
</style>
