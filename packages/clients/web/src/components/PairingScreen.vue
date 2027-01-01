<template>
	<div class="pairing-overlay surface-ground">
		<div class="pairing-card surface-card">
			<div class="pairing-logo">lasterm</div>
			<h2 class="pairing-title">{{ text(copy.title) }}</h2>
			<p class="pairing-subtitle">
				{{ text(copy.instructions, {
					settings: text(settingsMessages.title),
					devices: text(settingsCategoryMessages.devices),
					pair: text(appMessages.pairDevice),
				}) }}
			</p>
			<p class="pairing-subtitle">{{ text(copy.withoutScreen) }} <code>./lasterm-hub pair</code></p>

			<form class="pairing-form" @submit.prevent="handleSubmit">
				<div class="code-input-row">
					<input
						ref="codeInputRef"
						v-model="code"
						class="code-input app-field"
						type="text"
						inputmode="numeric"
						maxlength="8"
						pattern="[0-9]{8}"
						placeholder="00000000"
						:aria-label="text(copy.code)"
						autocomplete="one-time-code"
						:aria-invalid="errorMsg ? true : undefined"
						:aria-describedby="errorMsg ? 'pairing-error' : undefined"
						:disabled="loading"
						@input="onInput"
					/>
				</div>

				<div v-if="trustDays !== null" class="pairing-trust">
					<label class="app-check">
						<input
							v-model="trust"
							type="checkbox"
							aria-describedby="pairing-trust-advice"
							:disabled="loading"
						/>
						{{ trustLabel }}
					</label>
					<p id="pairing-trust-advice" class="pairing-trust-advice">
						{{ text(copy.trustAdvice) }}
						<template v-if="trustDays !== 0">{{ text(copy.trustRenewed) }}</template>
					</p>
				</div>

				<p v-if="errorMsg" id="pairing-error" class="pairing-note text-error" role="alert">{{ errorMsg }}</p>
				<p v-if="authenticated" class="pairing-note text-success" role="status">{{ text(copy.authenticated) }}</p>

				<AppButton type="submit" kind="main" size="large" class="pairing-btn" :disabled="loading || code.length !== 8">
					<span v-if="loading" class="spinner" aria-hidden="true" />
					{{ text(loading ? copy.verifying : copy.connect) }}
				</AppButton>
			</form>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, onMounted, onUnmounted } from "vue";
import { appMessages } from "../i18n/app-messages.js";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { type PairingFailure, pairingFailureText, pairingMessages as copy, readPairingFailure } from "../i18n/pairing-messages.js";
import { settingsMessages } from "../i18n/settings-messages.js";
import { settingsCategoryMessages } from "../i18n/settings-navigation-messages.js";
import { browserName } from "../utils/browser-name.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useSessionStore } from "../stores/session.js";
import AppButton from "./AppButton.vue";

const emit = defineEmits<{
	/**
	 * An accepted code is being used to connect: the owner keeps the screen up, though there is now
	 * a token, or `authenticated` would be said by a component already gone, and heard by no one.
	 */
	connecting: [underway: boolean];
	authenticated: [];
}>();

const authStore = useAuthStore();
const sessionStore = useSessionStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

const code = ref("");
const loading = ref(false);
const failure = ref<PairingFailure | null>(null);
const errorMsg = computed(() => failure.value && pairingFailureText(language.locale, "verify", failure.value));
const authenticated = ref(false);
const codeInputRef = ref<HTMLInputElement | null>(null);

/** How long the hub would trust this device without use, 0 for no end; null when it offers no trust. */
const trustDays = ref<number | null>(null);
const trust = ref(false);
const trustLabel = computed(() => {
	const days = trustDays.value;
	if (days === null || days === 0) return text(copy.trustUntilRemoved);
	if (days === 1) return text(copy.trustOneDay);
	return message(language.locale, copy.trustDays, { days: formatCount(language.locale, days) });
});

const TRUST_RETRY_MS = 3_000;
let trustRequest = 0;
let trustRetry: ReturnType<typeof setTimeout> | undefined;

/**
 * Ask the hub whether it can trust this device (#96), until it answers: the code can be typed
 * meanwhile. A box ticked under another offer is ticked no longer.
 */
async function readTrustOffer(): Promise<void> {
	const request = ++trustRequest;
	clearTimeout(trustRetry);
	let days: number | null = null;
	try {
		const res = await hubFetch(`${hubBaseUrl()}/api/health`);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const { trust_days: offered } = (await res.json()) as { trust_days?: unknown };
		if (typeof offered === "number") days = offered;
	} catch {
		if (request === trustRequest) trustRetry = setTimeout(readTrustOffer, TRUST_RETRY_MS);
		return;
	}
	if (request !== trustRequest) return;
	if (days !== trustDays.value) trust.value = false;
	trustDays.value = days;
}

onMounted(() => {
	codeInputRef.value?.focus();
	void readTrustOffer();
});

onUnmounted(() => {
	trustRequest++;
	clearTimeout(trustRetry);
});

/** The field, disabled while the code was checked, takes the keyboard again, unless it went elsewhere. */
async function giveFieldKeyboard(): Promise<void> {
	await nextTick();
	const active = document.activeElement;
	if (active === null || active === document.body || active.closest(".pairing-form") !== null)
		codeInputRef.value?.focus();
}

/** Strip non-digits and cap at 8 chars. */
function onInput(): void {
	code.value = code.value.replace(/\D/g, "").slice(0, 8);
}

function reportFailure(error: PairingFailure): void {
	failure.value = error;
	code.value = "";
}

async function handleSubmit(): Promise<void> {
	if (code.value.length !== 8) return;

	loading.value = true;
	failure.value = null;
	authenticated.value = false;

	try {
		// What the list of devices calls this one (#96).
		const name = browserName(language.locale);
		const res = await hubFetch(`${hubBaseUrl()}/api/pair/verify`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: code.value, ...(name !== null && { name }), ...(trust.value && { trust: true }) }),
		});

		if (!res.ok) {
			reportFailure(await readPairingFailure(res));
			// The hub may have started again since, with another offer.
			void readTrustOffer();
			return;
		}

		const data = (await res.json()) as { token: string };
		emit("connecting", true);
		authStore.setToken(data.token);
		// Re-initialise the WS connection with the new token.
		// The session store will send AUTH on connect.
		sessionStore.disconnect();
		await sessionStore.connect();
		authenticated.value = true;

		emit("authenticated");
	} catch (err) {
		reportFailure({ kind: "exception", detail: err instanceof Error ? err.message : String(err) });
	} finally {
		// Once accepted, the screen is on its way out: nothing more to send.
		loading.value = authenticated.value;
		emit("connecting", false);
		if (failure.value !== null) void giveFieldKeyboard();
	}
}
</script>

<style scoped>
.pairing-overlay {
	position: fixed;
	inset: 0;
	z-index: 1000;
	display: flex;
	box-sizing: border-box;
	padding: 16px;
	overflow: auto;
	background: var(--s-ground);
}

.pairing-card {
	box-sizing: border-box;
	width: 380px;
	max-width: 100%;
	/* In the middle, and from the top when the window is shorter: its top stays in reach. */
	margin: auto;
	padding: 32px 36px 36px;
	border: 1px solid var(--s-line);
	border-radius: 12px;
	background: var(--s-ground);
	color: var(--s-text);
	font-size: 13px;
	line-height: 1.45;
	text-align: center;
}

.pairing-logo {
	margin-bottom: 10px;
	color: var(--s-soft);
	font-size: 14px;
	font-weight: 600;
}

.pairing-title {
	margin: 0 0 10px;
	font-size: 20px;
	font-weight: 600;
	line-height: 1.25;
	text-wrap: balance;
}

.pairing-subtitle {
	margin: 0 0 24px;
	color: var(--s-soft);
}

.pairing-subtitle:has(+ .pairing-subtitle) {
	margin-bottom: 8px;
}

.pairing-subtitle code {
	white-space: nowrap;
	user-select: text;
}

.pairing-form {
	display: flex;
	flex-direction: column;
	gap: 12px;
}

.code-input {
	width: 100%;
	height: 54px;
	/* The spacing after the last digit, given back before the first. */
	padding: 0 0 0 0.22em;
	font-family: "Cascadia Code", "Fira Code", monospace;
	font-size: 26px;
	font-weight: 600;
	letter-spacing: 0.22em;
	text-align: center;
}

.code-input::placeholder {
	font-weight: 400;
}

.pairing-trust {
	text-align: left;
}

.pairing-trust-advice {
	margin: 4px 0 0;
	color: var(--s-soft);
	font-size: 12px;
}

.pairing-note {
	margin: 0;
	max-height: 6em;
	overflow: auto;
	font-size: 12px;
	overflow-wrap: anywhere;
}

.spinner {
	flex-shrink: 0;
	box-sizing: border-box;
	width: 14px;
	height: 14px;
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
