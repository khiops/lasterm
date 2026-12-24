<template>
	<!-- A question in the corner, which dims nothing: the window goes on being used beside it. -->
	<Teleport to="body">
		<div v-if="request" class="wrd-backdrop" role="dialog" aria-modal="true" aria-labelledby="wrd-title">
			<div class="wrd-card app-float surface-float">
				<h2 id="wrd-title" class="wrd-title">{{ text(copy.dialogTitle) }}</h2>
				<div class="wrd-content">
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
				</div>

				<div class="wrd-actions">
					<AppButton size="large" class="wrd-deny" @click="handleDeny">{{ text(copy.deny) }}</AppButton>
					<AppButton size="large" kind="main" class="wrd-allow" @click="handleAllow">{{ text(copy.allow) }}</AppButton>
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
import AppButton from "./AppButton.vue";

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
	box-sizing: border-box;
	padding: 24px;
	pointer-events: none;
	z-index: 900;
}

.wrd-card {
	display: flex;
	flex-direction: column;
	width: min(340px, 100%);
	max-height: 100%;
	overflow: hidden;
	font-size: 13px;
	line-height: 1.45;
	pointer-events: all;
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
	flex-shrink: 0;
	margin: 0;
	padding: 16px 20px 0;
	font-size: 15px;
	font-weight: 600;
	line-height: 1.35;
}

.wrd-content {
	flex: 0 1 auto;
	min-height: 0;
	padding: 8px 20px 16px;
	overflow: auto;
	overflow-wrap: anywhere;
}

.wrd-body {
	margin: 0 0 14px;
	color: var(--s-soft);
}

.wrd-client-id,
.wrd-channel-id {
	color: var(--s-text);
	font-family: "Cascadia Code", "Fira Code", monospace;
	font-size: 12px;
}

.wrd-countdown-wrap {
	width: 100%;
	height: 4px;
	overflow: hidden;
	border-radius: 2px;
	background: var(--s-hover);
}

.wrd-countdown-bar {
	height: 100%;
	border-radius: 2px;
	background: var(--s-mark);
	transition: width 1s linear, background 0.3s;
}

.wrd-countdown-bar.urgent {
	background: var(--s-danger);
}

.wrd-countdown-label {
	margin: 6px 0 0;
	color: var(--s-soft);
	font-size: 12px;
	font-variant-numeric: tabular-nums;
}

.wrd-actions {
	display: flex;
	flex-shrink: 0;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 8px;
	padding: 0 20px 20px;
}
</style>
