<template>
	<Teleport to="body">
		<DialogFrame
			v-if="prompt"
			ref="frame"
			class="hkw-card"
			role="dialog"
			aria-modal="true"
			:title="t(prompt.firstConnect ? hostVerification.first : hostVerification.changed)"
			:layer="10200"
			:width="500"
			@keydown.stop="onKeydown"
		>
			<template #icon>
				<AppIcon name="warning" class="hkw-icon" :class="prompt.firstConnect ? 'text-warning' : 'text-error'" />
			</template>

			<p class="hkw-hostname">{{ prompt.hostname }}</p>

			<p class="hkw-warning" :class="prompt.firstConnect ? 'text-soft' : 'text-error'">
				{{ t(prompt.firstConnect ? hostVerification.verifyFingerprint : hostVerification.changedWarning) }}
			</p>

			<div v-if="!prompt.firstConnect && prompt.oldFingerprint" class="hkw-fingerprint-block">
				<span class="hkw-fp-label">{{ t(hostVerification.previousKey) }}</span>
				<AppButton
					class="hkw-fp-value"
					:title="t(isCopied('old') ? dialogActions.copied : dialogActions.copy)"
					@click="copy('old', prompt.oldFingerprint)"
				>
					<span>{{ prompt.oldFingerprint }}</span>
					<AppIcon :name="isCopied('old') ? 'check' : 'copy'" />
				</AppButton>
			</div>

			<div class="hkw-fingerprint-block">
				<span class="hkw-fp-label">{{ t(prompt.firstConnect ? hostVerification.fingerprint : hostVerification.newKey) }}</span>
				<AppButton
					class="hkw-fp-value"
					:title="t(isCopied('new') ? dialogActions.copied : dialogActions.copy)"
					@click="copy('new', prompt.fingerprint)"
				>
					<span>{{ prompt.fingerprint }}</span>
					<AppIcon :name="isCopied('new') ? 'check' : 'copy'" />
				</AppButton>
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
					<label class="hkw-known-choice app-check">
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
					<p
						v-if="preferenceError !== null"
						class="hkw-known-error text-error"
						role="alert"
						@vue:mounted="showError"
					>{{ message(language.locale, hostVerification.saveFailed, { detail: preferenceError }) }}</p>
				</template>
			</template>

			<p v-else-if="prompt.knownHosts?.verdict === 'other-key'" class="hkw-known-warning text-warning">
				<InlineMessage :value="hostVerification.differentKey">
					<template #location><code>{{ prompt.knownHosts.file }}:{{ prompt.knownHosts.line }}</code></template>
				</InlineMessage>
			</p>

			<template #buttons>
				<AppButton
					size="large"
					class="hkw-reject"
					:data-prompt-id="prompt.promptId"
					@click="handleReject"
				>{{ t(dialogActions.reject) }}</AppButton>
				<AppButton
					size="large"
					class="hkw-trust-once"
					:data-prompt-id="prompt.promptId"
					@click="handleTrustOnce"
				>{{ t(dialogActions.trustOnce) }}</AppButton>
				<AppButton
					size="large"
					:kind="prompt.firstConnect ? 'main' : 'danger'"
					class="hkw-accept"
					:data-prompt-id="prompt.promptId"
					@click="handleAccept"
				>
					{{ t(prompt.firstConnect ? dialogActions.trustPermanently : hostVerification.acceptNewKey) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, type VNode } from "vue";
import { dialogActions, hostVerification } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostVerifyStore } from "../stores/host-verify.js";
import { useModalFocus } from "../composables/useModalFocus.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import DialogFrame from "./DialogFrame.vue";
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
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => prompt.value ?? false,
	root: dialogEl,
	close: () => store.reject(prompt.value?.promptId),
	initial: () => dialogEl.value?.querySelector<HTMLElement>(".hkw-reject") ?? null,
	inertRoot: () => dialogEl.value?.parentElement ?? null,
	fallback: () => props.fallbackFocus?.() ?? null,
});

/** What was just copied, and from which question: the next one shows its own as not copied. */
const copied = ref<string | null>(null);
const isCopied = (which: "old" | "new") => copied.value === `${which} ${prompt.value?.promptId}`;

async function copy(which: "old" | "new", value: string | undefined): Promise<void> {
	if (!value) return;
	const mark = `${which} ${prompt.value?.promptId}`;
	await navigator.clipboard.writeText(value);
	copied.value = mark;
	setTimeout(() => {
		if (copied.value === mark) copied.value = null;
	}, 1500);
}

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

/** A refusal comes under what scrolls: bring it into view. */
function showError({ el }: VNode): void {
	(el as HTMLElement).scrollIntoView({ block: "nearest" });
}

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
.hkw-icon {
	width: 20px;
	height: 20px;
}

.hkw-hostname {
	margin: 0 0 6px;
	font-weight: 600;
}

.hkw-warning {
	margin: 0;
}

.hkw-fingerprint-block {
	display: flex;
	flex-direction: column;
	gap: 4px;
	margin-top: 14px;
}

.hkw-fp-label {
	color: var(--s-soft);
	font-size: 12px;
}

.hkw-fp-value.app-button {
	height: auto;
	min-height: 30px;
	justify-content: space-between;
	gap: 10px;
	padding: 7px 10px;
	font-family: monospace;
	font-size: 12px;
	font-weight: 400;
	line-height: 1.45;
	text-align: left;
	white-space: normal;
	word-break: break-all;
}

.hkw-known,
.hkw-known-choice,
.hkw-known-error,
.hkw-known-warning {
	margin: 14px 0 0;
}

.hkw-known {
	color: var(--s-soft);
}

.hkw-known-choice {
	align-items: flex-start;
	font-size: 13px;
}

.hkw-known-error {
	margin-top: 6px;
}
</style>
