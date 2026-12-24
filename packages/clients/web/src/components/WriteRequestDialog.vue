<template>
	<!-- In the corner, with nothing drawn over the window: a press beside it goes to what is there.
	     A request of another client, or for another terminal, brings a new card: a press begun on
	     the first does not allow it. -->
	<Teleport to="body">
		<DialogFrame
			v-if="request"
			:key="`${request.channelId} ${request.fromClientId}`"
			class="wrd-card"
			role="dialog"
			aria-modal="true"
			:title="text(copy.dialogTitle)"
			:layer="900"
			:width="340"
		>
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

			<template #buttons>
				<AppButton size="large" class="wrd-deny" @click="handleDeny">{{ text(copy.deny) }}</AppButton>
				<AppButton size="large" kind="main" class="wrd-allow" @click="handleAllow">{{ text(copy.allow) }}</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch, onUnmounted } from "vue";
import { giveLostKeyboardBack } from "../composables/useModalFocus.js";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { writeLockMessages as copy } from "../i18n/write-lock-messages.js";
import { useWriteLockStore } from "../stores/writelock.js";
import { useChannelsStore } from "../stores/channels.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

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
			// Answered from the keyboard, or by itself with the keyboard in it.
			if (document.activeElement?.closest(".wrd-card"))
				void nextTick(() => giveLostKeyboardBack(null));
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
/* The frame's backdrop, reached from its card: here it only places it. */
:global(div.dialog-frame:has(> .wrd-card)) {
	align-items: flex-end;
	justify-content: flex-end;
	padding: 24px;
	background: none;
	pointer-events: none;
}

:deep(.wrd-card) {
	pointer-events: auto;
	animation: slide-in 0.2s ease-out;
}

@keyframes slide-in {
	from {
		transform: translateY(16px);
	}
	to {
		transform: translateY(0);
	}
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
</style>
