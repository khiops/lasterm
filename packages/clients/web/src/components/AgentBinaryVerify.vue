<template>
	<Teleport to="body">
		<DialogFrame
			v-if="prompt"
			ref="frame"
			class="abv-card"
			role="dialog"
			aria-modal="true"
			:title="t(changed ? agentVerification.changed : agentVerification.verify)"
			:layer="10200"
			:width="500"
			@keydown.stop="onKeydown"
		>
			<template #icon>
				<span class="abv-icon" :class="{ 'text-warning': changed }" aria-hidden="true">
					<svg v-if="!changed" width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
					<path d="M12 2L4 6V12C4 16.418 7.582 20.582 12 22C16.418 20.582 20 16.418 20 12V6L12 2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round" fill="none"/>
					<path d="M9 12L11 14L15 10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
				</svg>
				<svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
					<path d="M12 2L4 6V12C4 16.418 7.582 20.582 12 22C16.418 20.582 20 16.418 20 12V6L12 2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round" fill="none"/>
					<path d="M12 8V12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
					<circle cx="12" cy="15.5" r="0.75" fill="currentColor" stroke="currentColor" stroke-width="1"/>
				</svg>
				</span>
			</template>

			<p class="abv-hostname">{{ prompt.hostname }}</p>

			<p class="abv-body">
				<InlineMessage :value="prompt.previousSha256
					? agentVerification.changedSinceApproval
					: prompt.mismatch
						? agentVerification.changedSinceVerification
						: agentVerification.unverified">
					<template #host><strong>{{ prompt.hostname }}</strong></template>
					<template #path><code class="abv-path">{{ prompt.remotePath }}</code></template>
				</InlineMessage>
			</p>

			<p class="abv-platform">{{ prompt.os }} / {{ prompt.arch }}</p>

			<div v-if="prompt.previousSha256 || (prompt.mismatch && prompt.pinnedSha256)" class="abv-hash-block">
				<span class="abv-hash-label">{{ t(prompt.previousSha256 ? agentVerification.previousApproval : agentVerification.previous) }}</span>
				<AppButton
					class="abv-hash-value abv-hash-old"
					:title="t(isCopied('old') ? dialogActions.copied : dialogActions.copy)"
					@click="copy('old', prompt.previousSha256 ?? prompt.pinnedSha256)"
				>
					<span>{{ prompt.previousSha256 ?? prompt.pinnedSha256 }}</span>
					<AppIcon :name="isCopied('old') ? 'check' : 'copy'" />
				</AppButton>
			</div>

			<div class="abv-hash-block">
				<span class="abv-hash-label">{{ changed ? t(agentVerification.current) : 'SHA256' }}</span>
				<AppButton
					class="abv-hash-value"
					:class="{ 'abv-hash-new': changed }"
					:title="t(isCopied('new') ? dialogActions.copied : dialogActions.copy)"
					@click="copy('new', prompt.remoteSha256)"
				>
					<span>{{ prompt.remoteSha256 }}</span>
					<AppIcon :name="isCopied('new') ? 'check' : 'copy'" />
				</AppButton>
			</div>

			<template #buttons>
				<AppButton
					size="large"
					class="abv-reject"
					:data-prompt-id="prompt.promptId"
					@click="handleReject"
				>{{ t(dialogActions.reject) }}</AppButton>
				<AppButton
					size="large"
					class="abv-trust-once"
					:data-prompt-id="prompt.promptId"
					@click="handleTrustOnce"
				>{{ t(dialogActions.trustOnce) }}</AppButton>
				<AppButton
					size="large"
					:kind="changed ? 'danger' : 'main'"
					class="abv-accept"
					:data-prompt-id="prompt.promptId"
					@click="handleAccept"
				>{{ t(dialogActions.trustPermanently) }}</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { agentVerification, dialogActions } from "../i18n/dialog-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useAgentVerifyStore } from "../stores/agent-verify.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useModalFocus } from "../composables/useModalFocus.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import DialogFrame from "./DialogFrame.vue";
import InlineMessage from "./InlineMessage.vue";

const props = defineProps<{
	/** Where the keyboard goes on close when what had it before is gone. */
	fallbackFocus?: () => HTMLElement | null;
}>();
const store = useAgentVerifyStore();
const language = useDisplayLanguageStore();
function t(value: LocalizedMessage): string {
	return message(language.locale, value);
}
const prompt = computed(() => store.currentPrompt);
const changed = computed(() => prompt.value?.mismatch === true || prompt.value?.previousSha256 !== undefined);
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => prompt.value ?? false,
	root: dialogEl,
	close: () => store.reject(prompt.value?.promptId),
	initial: () => dialogEl.value?.querySelector<HTMLElement>(".abv-reject") ?? null,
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

function promptIdFromEvent(event: MouseEvent): string | undefined {
	return (event.currentTarget as HTMLElement | null)?.dataset.promptId;
}

function handleAccept(event: MouseEvent): void {
	store.trustPermanently(promptIdFromEvent(event));
}

function handleTrustOnce(event: MouseEvent): void {
	store.trustOnce(promptIdFromEvent(event));
}

function handleReject(event: MouseEvent): void {
	store.reject(promptIdFromEvent(event));
}
</script>

<style scoped>
.abv-icon {
	display: flex;
	flex-shrink: 0;
	color: var(--s-mark);
}

.abv-icon.text-warning {
	color: var(--s-warning);
}

.abv-hostname {
	margin: 0 0 6px;
	font-weight: 600;
}

.abv-body {
	margin: 0;
	color: var(--s-soft);
}

.abv-body strong {
	color: var(--s-text);
	font-weight: 600;
}

.abv-path {
	color: var(--s-text);
	font-family: monospace;
	font-size: 12px;
	word-break: break-all;
}

.abv-platform {
	margin: 6px 0 0;
	color: var(--s-soft);
	font-family: monospace;
	font-size: 12px;
}

.abv-hash-block {
	display: flex;
	flex-direction: column;
	gap: 4px;
	margin-top: 14px;
}

.abv-hash-label {
	color: var(--s-soft);
	font-size: 12px;
}

.abv-hash-value.app-button {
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
</style>
