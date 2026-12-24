<template>
	<Teleport to="body">
		<DialogFrame
			v-if="error"
			ref="frame"
			class="adf-card"
			role="dialog"
			aria-modal="true"
			:title="text(copy.title)"
			:layer="10200"
			:width="500"
			@keydown.stop="onKeydown"
		>
			<template #icon><AppIcon name="warning" class="adf-icon text-warning" /></template>

			<p class="adf-body">
				{{ description[0] }}<strong>{{ hostname }}</strong>{{ description[1] }}
			</p>

			<table v-if="details" class="adf-detail-table">
				<tbody>
					<tr>
						<td class="adf-detail-label">{{ text(copy.expectedFile) }}</td>
						<td><code class="adf-code">{{ expectedBinary }}</code></td>
					</tr>
					<tr>
						<td class="adf-detail-label">{{ text(copy.cacheDirectory) }}</td>
						<td><code class="adf-code">{{ cacheDir }}</code></td>
					</tr>
				</tbody>
			</table>
			<p v-else class="adf-diagnostic">
				<code class="adf-code">{{ error?.message }}</code>
			</p>

			<div class="adf-steps">
				<p class="adf-info-heading">{{ text(copy.instructions) }}</p>
				<ol class="adf-instructions">
					<li>
						{{ download[0] }}<a
							:href="EXTERNAL_LINKS.latestRelease"
							target="_blank"
							rel="noopener noreferrer"
							class="adf-link"
						>{{ text(copy.releasePage) }}</a>{{ download[1] }}
					</li>
					<li>{{ rename[0] }}<code class="adf-code">{{ expectedBinary }}</code>{{ rename[1] }}</li>
					<li>{{ text(copy.save) }}</li>
					<li>{{ text(copy.clickRetry, { action: text(copy.retry) }) }}</li>
				</ol>
			</div>

			<template #buttons>
				<AppButton size="large" class="adf-close" @click="handleClose">{{ text(copy.close) }}</AppButton>
				<AppButton size="large" kind="main" class="adf-retry" :disabled="retrying" @click="handleRetry">
					{{ text(retrying ? copy.retrying : copy.retry) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useModalFocus } from '../composables/useModalFocus.js';
import { agentDeployMessages as copy } from '../i18n/agent-deploy-messages.js';
import { type LocalizedMessage, message } from '../i18n/messages.js';
import { useAgentVerifyStore } from '../stores/agent-verify.js';
import { useChannelsStore } from '../stores/channels.js';
import { useDisplayLanguageStore } from '../stores/display-language.js';
import { EXTERNAL_LINKS } from '../utils/external-links.js';
import { parseAgentDeployDetails } from '../utils/agent-deploy-details.js';
import AppButton from './AppButton.vue';
import AppIcon from './AppIcon.vue';
import DialogFrame from './DialogFrame.vue';

const store = useAgentVerifyStore();
const channelsStore = useChannelsStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

const description = computed(() => text(copy.description).split("{host}"));
const download = computed(() => text(copy.download).split("{link}"));
const rename = computed(() => text(copy.rename).split("{file}"));

const error = computed(() => store.deployError);
const retrying = ref(false);
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	open: () => error.value !== null,
	root,
	raiseOnOpen: true,
	initial: () => root.value?.querySelector<HTMLElement>('.adf-close') ?? null,
	inertRoot: () => root.value?.parentElement ?? null,
	close: handleClose,
});

/**
 * Cache directory and binary name parsed from the deployer error message.
 * When the message carries no usable path (older or differently worded
 * responses), `details` is null and the card shows the raw diagnostic.
 */
const details = computed(() => parseAgentDeployDetails(error.value?.message ?? ''));

const expectedBinary = computed(() => details.value?.expectedBinary ?? 'lasterm-agent-<os>-<arch>');
const cacheDir = computed(() => details.value?.cacheDir ?? '');

/**
 * Use hostId as display name — the full sshHost label is not available in the error payload.
 */
const hostname = computed(() => error.value?.hostId ?? text(copy.remoteHost));

function handleClose(): void {
	store.clearDeployError();
}

async function handleRetry(): Promise<void> {
	const hostId = error.value?.hostId;
	store.clearDeployError();
	if (!hostId) return;

	retrying.value = true;
	try {
		await channelsStore.spawnChannel(hostId);
	} catch {
		// spawn error will be surfaced via WS ERROR again if still unavailable
	} finally {
		retrying.value = false;
	}
}
</script>

<style scoped>
.adf-icon {
	width: 20px;
	height: 20px;
}

.adf-body {
	margin: 0;
	color: var(--s-soft);
}

.adf-body strong {
	color: var(--s-text);
	font-weight: 600;
}

.adf-steps {
	margin-top: 16px;
	padding-top: 14px;
	border-top: 1px solid var(--s-line);
}

.adf-info-heading {
	margin: 0 0 8px;
	font-weight: 600;
}

.adf-instructions {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin: 0;
	padding-left: 20px;
}

.adf-code {
	font-family: monospace;
	font-size: 12px;
	word-break: break-all;
}

.adf-diagnostic {
	margin: 12px 0 0;
}

.adf-diagnostic .adf-code {
	white-space: pre-wrap;
}

.adf-detail-table {
	width: 100%;
	margin-top: 12px;
	border-collapse: collapse;
}

.adf-detail-table td {
	padding: 3px 12px 3px 0;
	vertical-align: top;
}

.adf-detail-label {
	width: 36%;
	color: var(--s-soft);
}

.adf-link {
	border-radius: 2px;
	color: var(--s-text);
	text-underline-offset: 2px;
}

.adf-link:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 2px;
}
</style>
