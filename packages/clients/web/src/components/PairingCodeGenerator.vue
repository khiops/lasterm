<template>
	<div ref="root" class="generator">
		<div v-if="address !== null" class="device-address">
			<p>{{ text(remoteAccessMessages.openOnDevice) }}</p>
			<div class="code-row">
				<code>{{ address }}</code>
				<CopyButton :text="address" :label="text(remoteAccessMessages.copyAddress)" />
			</div>
			<p class="countdown-label">{{ text(remoteAccessMessages.certificateAdvice) }}</p>
		</div>
		<AppButton kind="main" size="large" class="gen-btn" :disabled="!!activeCode" :aria-disabled="loading || undefined" @click="generate">
			<span v-if="loading" class="spinner" aria-hidden="true" />
			{{ text(loading ? copy.generating : copy.generate) }}
		</AppButton>

		<div v-if="activeCode" class="code-display">
			<div class="code-row">
				<span class="code-value">{{ activeCode }}</span>
				<AppButton class="copy-btn" :label="text(copied ? copy.copiedCode : copy.copyCode)" @click="copyCode">
					<AppIcon v-if="copied" name="check" class="text-success" />
					{{ text(copied ? copy.copied : copy.copy) }}
				</AppButton>
			</div>
			<div class="countdown-bar-wrap" :title="countdownLabel">
				<div
					class="countdown-bar"
					:style="{ width: `${totalSeconds > 0 ? (secondsLeft / totalSeconds) * 100 : 0}%` }"
					:class="{ urgent: secondsLeft <= 10 }"
				/>
			</div>
			<p class="countdown-label">{{ countdownLabel }}</p>
		</div>

		<p v-if="errorMsg" class="gen-error text-error" role="alert">{{ errorMsg }}</p>
	</div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, onUnmounted } from "vue";
import { readRemoteAccess } from "../composables/useRemoteAccess.js";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { type PairingFailure, pairingFailureText, pairingMessages as copy, readPairingFailure } from "../i18n/pairing-messages.js";
import { remoteAccessMessages } from "../i18n/remote-access-messages.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import CopyButton from "./CopyButton.vue";

const authStore = useAuthStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage): string {
	return message(language.locale, value);
}

const root = ref<HTMLElement | null>(null);

/** What the other device opens, while the remote access is open (#96). Without it, the code alone. */
const address = ref<string | null>(null);
let addressRead: AbortController | null = null;
let closed = false;
async function readAddress(): Promise<void> {
	addressRead?.abort();
	const mine = new AbortController();
	addressRead = mine;
	const access = await readRemoteAccess(mine);
	// The desktop's relay ends no request: an older answer never replaces a newer one.
	if (addressRead === mine) address.value = access.state === "open" ? access.address : null;
}
// Read again with each code: one that fails here says so then.
readAddress().catch(() => {});
onUnmounted(() => {
	closed = true;
	addressRead?.abort();
});

const loading = ref(false);
const activeCode = ref<string | null>(null);
const secondsLeft = ref(60);
const totalSeconds = ref(60);
const copied = ref(false);
const failure = ref<PairingFailure | null>(null);
const errorMsg = computed(() => failure.value && pairingFailureText(language.locale, "generate", failure.value));
const countdownLabel = computed(() => message(language.locale, copy.expires, {
	count: formatCount(language.formatLocale, secondsLeft.value),
}));

let countdown: ReturnType<typeof setInterval> | null = null;
let copyTimer: ReturnType<typeof setTimeout> | null = null;

function clearCountdown(): void {
	if (countdown !== null) {
		clearInterval(countdown);
		countdown = null;
	}
}

onUnmounted(() => {
	clearCountdown();
	if (copyTimer !== null) clearTimeout(copyTimer);
});

/** The button that had the keyboard is disabled or gone: the keyboard goes to the code's, or back. */
async function keepKeyboard(): Promise<void> {
	await nextTick();
	const active = document.activeElement;
	if (active !== null && active !== document.body && !active.matches(":disabled")) return;
	root.value?.querySelector<HTMLElement>(activeCode.value === null ? ".gen-btn" : ".copy-btn")?.focus();
}

async function generate(): Promise<void> {
	// Not disabled meanwhile: it keeps the keyboard until there is a code to copy.
	if (loading.value) return;
	loading.value = true;
	failure.value = null;
	activeCode.value = null;
	secondsLeft.value = 60;
	totalSeconds.value = 60;
	clearCountdown();

	try {
		// The access may have changed since, and the code never shows before its address and advice.
		await readAddress();
		if (closed) return;
		const res = await hubFetch(`${hubBaseUrl()}/api/pair`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${authStore.token ?? ""}`,
			},
		});

		if (!res.ok) {
			failure.value = await readPairingFailure(res);
			return;
		}

		const data = (await res.json()) as { code: string; expires_at?: string };
		activeCode.value = data.code;

		if (data.expires_at) {
			const remaining = Math.floor(
				(new Date(data.expires_at).getTime() - Date.now()) / 1_000,
			);
			secondsLeft.value = Math.max(remaining, 0);
		}
		totalSeconds.value = secondsLeft.value;

		countdown = setInterval(() => {
			secondsLeft.value--;
			if (secondsLeft.value <= 0) {
				clearCountdown();
				const copying = root.value?.contains(document.activeElement) === true;
				activeCode.value = null;
				if (copying) void keepKeyboard();
			}
		}, 1_000);
	} catch (err) {
		failure.value = { kind: "exception", detail: err instanceof Error ? err.message : String(err) };
	} finally {
		loading.value = false;
		void keepKeyboard();
	}
}

async function copyCode(): Promise<void> {
	if (!activeCode.value) return;
	try {
		await navigator.clipboard.writeText(activeCode.value);
		copied.value = true;
		if (copyTimer !== null) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => {
			copied.value = false;
		}, 2_000);
	} catch {
		// Clipboard unavailable — silently ignore
	}
}
</script>

<style scoped>
.generator {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 12px;
}

.device-address {
	display: flex;
	flex-direction: column;
	gap: 6px;
	width: 100%;
}

.device-address p {
	margin: 0;
}

.device-address code {
	min-width: 0;
	overflow-wrap: anywhere;
	font-size: 13px;
	user-select: text;
}

.code-display {
	display: flex;
	flex-direction: column;
	gap: 8px;
	width: 100%;
}

.code-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px 12px;
}

.code-value {
	font-family: "Cascadia Code", "Fira Code", monospace;
	font-size: 26px;
	font-weight: 600;
	letter-spacing: 0.22em;
	color: var(--s-text);
}

.countdown-bar-wrap {
	width: 100%;
	height: 4px;
	overflow: hidden;
	border-radius: 2px;
	background: var(--s-hover);
}

.countdown-bar {
	height: 100%;
	border-radius: 2px;
	background: var(--s-mark);
	transition: width 1s linear;
}

.countdown-bar.urgent {
	background: var(--s-danger);
}

.countdown-label {
	margin: 0;
	color: var(--s-soft);
	font-size: 12px;
	font-variant-numeric: tabular-nums;
}

.gen-error {
	margin: 0;
	font-size: 12px;
}

.spinner {
	flex-shrink: 0;
	box-sizing: border-box;
	width: 12px;
	height: 12px;
	border: 2px solid currentColor;
	border-top-color: transparent;
	border-radius: 50%;
	animation: spin 0.7s linear infinite;
}

@keyframes spin {
	to {
		transform: rotate(360deg);
	}
}
</style>
