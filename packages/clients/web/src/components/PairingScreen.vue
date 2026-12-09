<template>
	<div class="pairing-overlay">
		<div class="pairing-card">
			<div class="pairing-logo">lasterm</div>
			<h2 class="pairing-title">{{ text(copy.title) }}</h2>
			<p class="pairing-subtitle">
				{{ text(copy.instructions) }}
			</p>

			<form class="pairing-form" @submit.prevent="handleSubmit">
				<div class="code-input-row">
					<input
						ref="codeInputRef"
						v-model="code"
						class="code-input"
						type="text"
						inputmode="numeric"
						maxlength="8"
						pattern="[0-9]{8}"
						placeholder="00000000"
						:aria-label="text(copy.code)"
						autocomplete="one-time-code"
						:disabled="loading"
						@input="onInput"
					/>
				</div>

				<p v-if="errorMsg" class="pairing-error" role="alert">{{ errorMsg }}</p>
				<p v-if="authenticated" class="pairing-success" role="status">{{ text(copy.authenticated) }}</p>

				<button type="submit" class="pairing-btn" :disabled="loading || code.length !== 8">
					<span v-if="loading" class="spinner" aria-hidden="true" />
					{{ text(loading ? copy.verifying : copy.connect) }}
				</button>
			</form>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted } from "vue";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { type PairingFailure, pairingFailureText, pairingMessages as copy, readPairingFailure } from "../i18n/pairing-messages.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useSessionStore } from "../stores/session.js";

const emit = defineEmits<{
	authenticated: [];
}>();

const authStore = useAuthStore();
const sessionStore = useSessionStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage): string {
	return message(language.locale, value);
}

const code = ref("");
const loading = ref(false);
const failure = ref<PairingFailure | null>(null);
const errorMsg = computed(() => failure.value && pairingFailureText(language.locale, "verify", failure.value));
const authenticated = ref(false);
const codeInputRef = ref<HTMLInputElement | null>(null);

onMounted(() => {
	codeInputRef.value?.focus();
});

/** Strip non-digits and cap at 8 chars. */
function onInput(): void {
	code.value = code.value.replace(/\D/g, "").slice(0, 8);
}

function reportFailure(error: PairingFailure): void {
	failure.value = error;
	code.value = "";
	codeInputRef.value?.focus();
}

async function handleSubmit(): Promise<void> {
	if (code.value.length !== 8) return;

	loading.value = true;
	failure.value = null;
	authenticated.value = false;

	try {
		const res = await hubFetch(`${hubBaseUrl()}/api/pair/verify`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: code.value }),
		});

		if (!res.ok) {
			reportFailure(await readPairingFailure(res));
			return;
		}

		const data = (await res.json()) as { token: string };
		authStore.setToken(data.token);
		authenticated.value = true;

		// Re-initialise the WS connection with the new token.
		// The session store will send AUTH on connect.
		sessionStore.disconnect();
		await sessionStore.connect();

		emit("authenticated");
	} catch (err) {
		reportFailure({ kind: "exception", detail: err instanceof Error ? err.message : String(err) });
	} finally {
		loading.value = false;
	}
}
</script>

<style scoped>
.pairing-overlay {
	position: fixed;
	inset: 0;
	background: rgba(var(--nt-bg-rgb), 0.92);
	backdrop-filter: blur(6px);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 1000;
}

.pairing-card {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 12px;
	padding: 40px 48px;
	width: 380px;
	max-width: calc(100vw - 32px);
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 0;
	box-shadow: var(--nt-shadow);
}

.pairing-logo {
	font-size: 20px;
	font-weight: 700;
	color: var(--nt-accent);
	letter-spacing: 0.04em;
	margin-bottom: 20px;
}

.pairing-title {
	margin: 0 0 8px;
	font-size: 18px;
	font-weight: 600;
	color: var(--nt-fg);
	text-align: center;
}

.pairing-subtitle {
	margin: 0 0 28px;
	font-size: 12px;
	color: var(--nt-text-muted);
	text-align: center;
	line-height: 1.6;
}

.pairing-form {
	width: 100%;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 16px;
}

.code-input-row {
	width: 100%;
	display: flex;
	justify-content: center;
}

.code-input {
	width: 240px;
	height: 56px;
	text-align: center;
	font-size: 28px;
	font-weight: 700;
	letter-spacing: 0.25em;
	font-family: "Cascadia Code", "Fira Code", monospace;
	background: var(--nt-tab-bar);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	color: var(--nt-fg);
	outline: none;
	transition: border-color 0.15s;
}

.code-input:focus {
	border-color: var(--nt-accent);
}

.code-input:disabled {
	opacity: 0.5;
}

.pairing-error {
	margin: 0;
	font-size: 12px;
	color: var(--nt-badge);
	text-align: center;
}

.pairing-success {
	margin: 0;
	font-size: 12px;
	color: var(--nt-green);
	text-align: center;
}

.pairing-btn {
	width: 100%;
	height: 40px;
	background: var(--nt-accent);
	color: var(--nt-bg);
	font-size: 14px;
	font-weight: 600;
	border: none;
	border-radius: 8px;
	cursor: pointer;
	transition: background 0.15s, opacity 0.15s;
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 8px;
}

.pairing-btn:hover:not(:disabled) {
	filter: brightness(1.15);
}

.pairing-btn:disabled {
	opacity: 0.45;
	cursor: not-allowed;
}

.spinner {
	width: 14px;
	height: 14px;
	border: 2px solid rgba(var(--nt-bg-rgb), 0.3);
	border-top-color: var(--nt-bg);
	border-radius: 50%;
	animation: spin 0.7s linear infinite;
	flex-shrink: 0;
}

@keyframes spin {
	to {
		transform: rotate(360deg);
	}
}
</style>
