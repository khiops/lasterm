<template>
	<Teleport to="body">
		<div v-if="request" class="wrd-backdrop" role="dialog" aria-modal="true" aria-labelledby="wrd-title">
			<div class="wrd-card">
				<h3 id="wrd-title" class="wrd-title">{{ text(copy.dialogTitle) }}</h3>
				<p class="wrd-body">
					<template v-for="(part, index) in requestParts" :key="index">
						<code v-if="part === '{client}'" class="wrd-client-id">{{ request.fromClientId }}</code>
						<code v-else-if="part === '{channel}'" class="wrd-channel-id">{{ channelLabel }}</code>
						<template v-else>{{ part }}</template>
					</template>
				</p>

				<div class="wrd-countdown-wrap" :title="countdownLabel">
					<div
						class="wrd-countdown-bar"
						:style="{ width: `${(secondsLeft / AUTO_DENY_SECS) * 100}%` }"
						:class="{ urgent: secondsLeft <= 5 }"
					/>
				</div>
				<p class="wrd-countdown-label">{{ countdownLabel }}</p>

				<div class="wrd-actions">
					<button class="wrd-btn wrd-deny" @click="handleDeny">{{ text(copy.deny) }}</button>
					<button class="wrd-btn wrd-allow" @click="handleAllow">{{ text(copy.allow) }}</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from "vue";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { writeLockMessages as copy } from "../i18n/write-lock-messages.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { useChannelsStore } from "../stores/channels.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";

const AUTO_DENY_SECS = 30;

const writeLockStore = useWriteLockStore();
const channelsStore = useChannelsStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage): string {
	return message(language.locale, value);
}

const requestParts = computed(() => text(copy.dialogBody).split(/(\{client\}|\{channel\})/));

const request = computed(() => writeLockStore.incomingRequest);

const secondsLeft = ref(AUTO_DENY_SECS);
const countdownLabel = computed(() => message(language.locale, copy.autoDeny, {
	count: formatCount(language.formatLocale, secondsLeft.value),
}));
let countdownTimer: ReturnType<typeof setInterval> | null = null;

const channelLabel = computed(() => {
	if (!request.value) return "";
	const ch = channelsStore.channels.find((c) => c.id === request.value!.channelId);
	return ch?.displayTitle ?? ch?.title ?? request.value.channelId.slice(-8);
});

function startCountdown(): void {
	clearCountdownTimer();
	secondsLeft.value = AUTO_DENY_SECS;
	countdownTimer = setInterval(() => {
		secondsLeft.value--;
		if (secondsLeft.value <= 0) {
			autoDeny();
		}
	}, 1_000);
}

function clearCountdownTimer(): void {
	if (countdownTimer !== null) {
		clearInterval(countdownTimer);
		countdownTimer = null;
	}
}

watch(
	request,
	(newReq) => {
		if (newReq) {
			startCountdown();
		} else {
			clearCountdownTimer();
		}
	},
	{ immediate: true },
);

onUnmounted(() => {
	clearCountdownTimer();
});

function handleAllow(): void {
	const req = request.value;
	if (!req) return;
	clearCountdownTimer();
	writeLockStore.grant(req.channelId, req.fromClientId);
}

function handleDeny(): void {
	const req = request.value;
	if (!req) return;
	clearCountdownTimer();
	writeLockStore.deny(req.channelId, req.fromClientId);
}

function autoDeny(): void {
	const req = request.value;
	if (!req) return;
	clearCountdownTimer();
	writeLockStore.deny(req.channelId, req.fromClientId);
}
</script>

<style scoped>
.wrd-backdrop {
	position: fixed;
	inset: 0;
	display: flex;
	align-items: flex-end;
	justify-content: flex-end;
	padding: 24px;
	pointer-events: none;
	z-index: 900;
}

.wrd-card {
	background: var(--nt-bg);
	border: 1px solid var(--nt-tab-hover);
	border-radius: 10px;
	padding: 20px 24px;
	width: 320px;
	max-width: calc(100vw - 48px);
	box-shadow: var(--nt-shadow);
	pointer-events: all;
	display: flex;
	flex-direction: column;
	gap: 10px;
	animation: slide-in 0.2s ease-out;
}

@keyframes slide-in {
	from {
		transform: translateY(16px);
		opacity: 0;
	}
	to {
		transform: translateY(0);
		opacity: 1;
	}
}

.wrd-title {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
	color: var(--nt-fg);
}

.wrd-body {
	margin: 0;
	font-size: 12px;
	color: var(--nt-text-muted);
	line-height: 1.5;
}

.wrd-client-id,
.wrd-channel-id {
	font-family: "Cascadia Code", "Fira Code", monospace;
	font-size: 11px;
	background: var(--nt-tab-bar);
	border: 1px solid var(--nt-border);
	border-radius: 3px;
	padding: 1px 4px;
	color: var(--nt-accent);
}

.wrd-countdown-wrap {
	width: 100%;
	height: 3px;
	background: var(--nt-border);
	border-radius: 2px;
	overflow: hidden;
}

.wrd-countdown-bar {
	height: 100%;
	background: var(--nt-accent);
	border-radius: 2px;
	transition: width 1s linear, background 0.3s;
}

.wrd-countdown-bar.urgent {
	background: var(--nt-badge);
}

.wrd-countdown-label {
	margin: 0;
	font-size: 10px;
	color: var(--nt-text-secondary);
}

.wrd-actions {
	display: flex;
	gap: 8px;
	justify-content: flex-end;
	margin-top: 4px;
}

.wrd-btn {
	height: 32px;
	padding: 0 14px;
	border-radius: 6px;
	font-size: 12px;
	font-weight: 600;
	cursor: pointer;
	border: 1px solid transparent;
	transition: background 0.12s, opacity 0.12s;
}

.wrd-deny {
	background: var(--nt-border);
	border-color: var(--nt-tab-hover);
	color: var(--nt-text-muted);
}

.wrd-deny:hover {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.wrd-allow {
	background: var(--nt-green);
	color: var(--nt-bg);
}

.wrd-allow:hover {
	background: var(--nt-bright-green);
}
</style>
