<template>
	<Teleport to="body">
		<div
			v-if="prompt"
			class="hkw-backdrop"
			@keydown.stop="onKeydown"
		>
			<div
					ref="dialogEl"
					class="hkw-card"
					role="dialog"
					aria-modal="true"
					aria-labelledby="hkw-title"
				>
				<div class="hkw-header">
					<span class="hkw-icon" aria-hidden="true">&#9888;</span>
					<h3 id="hkw-title" class="hkw-title">
						{{ t(prompt.firstConnect ? hostVerification.first : hostVerification.changed) }}
					</h3>
				</div>

				<p class="hkw-hostname">{{ prompt.hostname }}</p>

				<p class="hkw-warning">
					{{ t(prompt.firstConnect ? hostVerification.verifyFingerprint : hostVerification.changedWarning) }}
				</p>

				<template v-if="!prompt.firstConnect && prompt.oldFingerprint">
					<div class="hkw-fingerprint-block">
						<span class="hkw-fp-label">{{ t(hostVerification.previousKey) }}</span>
						<button
							class="hkw-fp-value"
							type="button"
							:title="t(copiedOld ? dialogActions.copied : dialogActions.copy)"
							@click="copyOld"
						>{{ prompt.oldFingerprint }}</button>
					</div>
				</template>

				<div class="hkw-fingerprint-block">
					<span class="hkw-fp-label">{{ t(prompt.firstConnect ? hostVerification.fingerprint : hostVerification.newKey) }}</span>
					<button
						class="hkw-fp-value"
						:class="{ 'hkw-fp-new': !prompt.firstConnect }"
						type="button"
						:title="t(copiedNew ? dialogActions.copied : dialogActions.copy)"
						@click="copyNew"
					>{{ prompt.fingerprint }}</button>
				</div>

				<!-- What the hub found in the known_hosts files it reads, and no more: it
				     cannot tell whether OpenSSH uses those files, and the line may be the
				     host's ~/.ssh/config alias rather than the address shown (#1217). -->
				<template v-if="prompt.knownHosts?.verdict === 'trusted'">
					<p class="hkw-known">
						<InlineMessage :value="hostVerification.exactKey">
							<template #location><code>{{ prompt.knownHosts.file }}:{{ prompt.knownHosts.line }}</code></template>
						</InlineMessage>
					</p>
					<!-- The setting applies to first connections only: offered on a
					     changed key, it would promise a question it never skips. -->
					<template v-if="prompt.firstConnect">
						<label class="hkw-known-choice">
							<input
								v-model="trustKnownHosts"
								type="checkbox"
								:disabled="savingPreference"
								@change="saveTrustKnownHosts"
							/>
							<span>
								<InlineMessage :value="hostVerification.trustKnown">
									<template #knownHosts><code>known_hosts</code></template>
								</InlineMessage>
							</span>
						</label>
						<p v-if="preferenceError !== null" class="hkw-known-error">{{ message(language.locale, hostVerification.saveFailed, { detail: preferenceError }) }}</p>
					</template>
				</template>

				<p v-else-if="prompt.knownHosts?.verdict === 'other-key'" class="hkw-known-warning">
					<InlineMessage :value="hostVerification.differentKey">
						<template #location><code>{{ prompt.knownHosts.file }}:{{ prompt.knownHosts.line }}</code></template>
					</InlineMessage>
				</p>

				<div class="hkw-actions">
					<button
						class="hkw-btn hkw-reject"
						:data-prompt-id="prompt.promptId"
						@click="handleReject"
					>{{ t(dialogActions.reject) }}</button>
					<button
						class="hkw-btn hkw-trust-once"
						:data-prompt-id="prompt.promptId"
						@click="handleTrustOnce"
					>{{ t(dialogActions.trustOnce) }}</button>
					<button
						class="hkw-btn hkw-accept"
						:data-prompt-id="prompt.promptId"
						@click="handleAccept"
					>
						{{ t(prompt.firstConnect ? dialogActions.trustPermanently : hostVerification.acceptNewKey) }}
					</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { dialogActions, hostVerification } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostVerifyStore } from "../stores/host-verify.js";
import { useModalFocus } from "../composables/useModalFocus.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import InlineMessage from "./InlineMessage.vue";

const props = defineProps<{
	/** Where the keyboard goes on close when what had it before is gone. */
	fallbackFocus?: () => HTMLElement | null;
}>();
const store = useHostVerifyStore();
const language = useDisplayLanguageStore();
function t(value: LocalizedMessage): string {
	return message(language.locale, value);
}
const prompt = computed(() => store.currentPrompt);
const dialogEl = ref<HTMLElement | null>(null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => prompt.value ?? false,
	root: dialogEl,
	close: () => store.reject(prompt.value?.promptId),
	initial: () => dialogEl.value?.querySelector<HTMLElement>(".hkw-reject") ?? null,
	inertRoot: () => dialogEl.value?.parentElement ?? null,
	fallback: () => props.fallbackFocus?.() ?? null,
});

const copiedOld = ref(false);
const copiedNew = ref(false);

/**
 * The checkbox is a setting, not part of the answer to this prompt: it says
 * what to do with the *next* host whose key is already known here. It is
 * written the moment it is ticked, so the decision survives whatever is
 * clicked next — including Reject.
 *
 * It is saved from the box's `change` event, which only the user's click
 * fires, not from a watcher on the ref: putting the box back after a refused
 * save writes that ref too, and a watcher took the correction for a second
 * decision — it cleared the reason and sent the opposite request (#1223).
 */
const trustKnownHosts = ref(false);
const savingPreference = ref(false);
const preferenceError = ref<string | null>(null);

async function saveTrustKnownHosts(event: Event): Promise<void> {
	const wanted = (event.currentTarget as HTMLInputElement).checked;
	savingPreference.value = true;
	preferenceError.value = null;
	try {
		const response = await hubFetch(`${hubBaseUrl()}/api/config/ssh`, {
			method: "PUT",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${useAuthStore().token ?? ""}`,
			},
			body: JSON.stringify({ trustKnownHosts: wanted }),
		});
		if (!response.ok) throw new Error(`hub answered ${response.status}`);
	} catch (error) {
		// Saying it did not take is the point: a checkbox that silently failed
		// would be read as a decision made.
		preferenceError.value = error instanceof Error ? error.message : String(error);
		trustKnownHosts.value = !wanted;
	} finally {
		savingPreference.value = false;
	}
}

async function copyOld(): Promise<void> {
	if (!prompt.value) return;
	await navigator.clipboard.writeText(prompt.value.oldFingerprint);
	copiedOld.value = true;
	setTimeout(() => {
		copiedOld.value = false;
	}, 1500);
}

async function copyNew(): Promise<void> {
	if (!prompt.value) return;
	await navigator.clipboard.writeText(prompt.value.fingerprint);
	copiedNew.value = true;
	setTimeout(() => {
		copiedNew.value = false;
	}, 1500);
}

function promptIdFromEvent(event: MouseEvent): string | undefined {
	return (event.currentTarget as HTMLElement | null)?.dataset.promptId;
}

function handleAccept(event: MouseEvent): void {
	store.accept(promptIdFromEvent(event));
}

function handleTrustOnce(event: MouseEvent): void {
	store.trustOnce(promptIdFromEvent(event));
}

function handleReject(event: MouseEvent): void {
	store.reject(promptIdFromEvent(event));
}
</script>

<style scoped>
.hkw-backdrop {
	position: fixed;
	inset: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	background: rgba(0, 0, 0, 0.55);
	z-index: 10200;
}

.hkw-card {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 10px;
	padding: 24px 28px;
	width: 440px;
	max-width: calc(100vw - 48px);
	box-shadow: var(--nt-shadow);
	display: flex;
	flex-direction: column;
	gap: 14px;
	animation: hkw-slide-in 0.2s ease-out;
}

@keyframes hkw-slide-in {
	from {
		transform: translateY(-12px);
		opacity: 0;
	}
	to {
		transform: translateY(0);
		opacity: 1;
	}
}

.hkw-header {
	display: flex;
	align-items: center;
	gap: 10px;
}

.hkw-icon {
	font-size: 20px;
	color: #e5534b;
	flex-shrink: 0;
}

.hkw-title {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
	color: #e5534b;
}

.hkw-hostname {
	margin: 0;
	font-size: 13px;
	font-weight: 500;
	color: var(--nt-fg);
}

.hkw-warning {
	margin: 0;
	font-size: 12px;
	color: var(--nt-text-muted);
	line-height: 1.5;
}

.hkw-fingerprint-block {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.hkw-fp-label {
	font-size: 11px;
	color: var(--nt-text-muted);
	text-transform: uppercase;
	letter-spacing: 0.04em;
}

.hkw-fp-value {
	font-family: monospace;
	font-size: 11px;
	background: var(--nt-tab-bar);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	padding: 6px 8px;
	color: var(--nt-fg);
	cursor: pointer;
	text-align: left;
	word-break: break-all;
	transition: border-color 0.12s;
}

.hkw-fp-value:hover {
	border-color: var(--nt-accent);
}

.hkw-fp-new {
	border-color: rgba(229, 83, 75, 0.4);
}

.hkw-known {
	margin: 0 0 8px;
	font-size: 12px;
	color: var(--nt-text-secondary);
}

.hkw-known code {
	font-size: 11px;
}

.hkw-known-choice {
	display: flex;
	gap: 8px;
	align-items: flex-start;
	margin: 0 0 12px;
	font-size: 12px;
	color: var(--nt-text-secondary);
	cursor: pointer;
}

.hkw-known-error {
	margin: -6px 0 12px;
	font-size: 12px;
	color: var(--nt-danger);
}

.hkw-known-warning {
	margin: 0 0 12px;
	font-size: 12px;
	color: var(--nt-badge-warning, #f9e2af);
}

.hkw-actions {
	display: flex;
	gap: 8px;
	justify-content: flex-end;
	margin-top: 4px;
}

.hkw-btn {
	height: 32px;
	padding: 0 14px;
	border-radius: 6px;
	font-size: 12px;
	font-weight: 600;
	cursor: pointer;
	border: 1px solid transparent;
	transition: background 0.12s, opacity 0.12s;
}

.hkw-reject {
	background: var(--nt-border);
	border-color: var(--nt-tab-hover);
	color: var(--nt-text-muted);
}

.hkw-reject:hover {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.hkw-trust-once {
	background: var(--nt-border);
	border-color: var(--nt-tab-hover);
	color: var(--nt-accent);
}

.hkw-trust-once:hover {
	background: var(--nt-tab-hover);
	color: var(--nt-accent);
	opacity: 0.9;
}

.hkw-accept {
	background: #e5534b;
	color: #000;
}

.hkw-accept:hover {
	box-shadow: inset 0 0 0 1px currentColor;
}
</style>
