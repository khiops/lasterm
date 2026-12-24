<template>
	<Teleport to="body">
		<DialogFrame
			v-if="show"
			ref="frame"
			class="batch-import-modal"
			role="dialog"
			aria-modal="true"
			:title="text(copy.title)"
			:close-label="text(copy.close)"
			:layer="10000"
			:width="560"
			@close="close"
			@backdrop="close"
			@keydown="onKeydown"
		>
			<!-- Loading state -->
			<div v-if="loading" class="empty-text text-soft">
				{{ text(copy.loading) }}
			</div>

			<!-- Error state -->
			<div v-else-if="fetchError" class="error-banner text-error">
				{{ errorText(fetchError) }}
			</div>

			<!-- Empty state -->
			<div v-else-if="entries.length === 0" class="empty-text text-soft">
				{{ text(copy.empty) }}
			</div>

			<!-- Entry list -->
			<template v-else>
				<!-- Include directive warning -->
				<div v-if="hasIncludeDirective" class="info-banner text-warning">
					{{ text(copy.include, { directive: "Include" }) }}
				</div>

				<label class="app-check remote-daemon-option">
					<input v-model="keepRemoteDaemon" type="checkbox" :disabled="importing" />
					{{ text(copy.keepAgent) }}
				</label>
				<p class="agent-note text-soft">
					{{ text(copy.agentNote) }}
				</p>

				<!-- Select all / none -->
				<div class="select-controls">
					<AppButton size="small" @click="selectAllServers">
						{{ text(copy.selectAll) }}
					</AppButton>
					<AppButton size="small" @click="selectNone">
						{{ text(copy.selectNone) }}
					</AppButton>
				</div>

				<!-- Host entries -->
				<div class="entry-list">
					<label
						v-for="entry in entries"
						:key="entry.name"
						class="entry-row app-check"
						:class="{ 'surface-row': !importing, 'entry-git': entry.isGitHost }"
					>
						<input
							v-model="checked"
							type="checkbox"
							:value="entry.name"
							:disabled="importing"
						/>
						<span class="entry-text">
							<span class="entry-name">{{ entry.name }}</span>
							<span v-if="entry.hostname">
								{{ entry.hostname }}{{ entry.port !== 22 ? `:${entry.port}` : "" }}
							</span>
							<span v-if="entry.isGitHost">{{ text(copy.gitHost) }}</span>
							<!-- ProxyJump dependency warning -->
							<span
								v-if="proxyWarnings.has(entry.name)"
								:class="{ 'text-warning': !importing }"
							>
								{{ text(copy.proxyRequired, { host: proxyWarnings.get(entry.name) ?? "", directive: "ProxyJump" }) }}
							</span>
						</span>
					</label>
				</div>
			</template>

			<template v-if="!loading && !fetchError && entries.length > 0" #buttons>
				<!-- How the import went, beside the buttons that retry it. -->
				<div v-if="conflictError" class="import-result error-banner text-error" role="alert">
					{{ errorText(conflictError) }}
				</div>
				<div v-if="importedCount !== null" class="import-result success-banner text-success" role="status">
					{{ countText(importedCount, copy.importedOne, copy.importedMany) }}
				</div>
				<AppButton size="large" class="btn-cancel" @click="close">
					{{ text(copy.cancel) }}
				</AppButton>
				<AppButton
					size="large"
					kind="main"
					class="btn-primary"
					:disabled="checkedCount === 0 || importing"
					@click="onImport"
				>
					{{ importing ? text(copy.importing) : countText(checkedCount, copy.importOne, copy.importMany) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { SshConfigEntry } from "@lasterm/shared";
import { useModalFocus } from "../composables/useModalFocus.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { batchImportMessages as copy } from "../i18n/ssh-import-messages.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { type SshConfigWireAnswer, sshConfigEntryFromWire } from "../utils/ssh-config.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

const props = defineProps<{
	show: boolean;
}>();

const emit = defineEmits<{
	"update:show": [value: boolean];
	imported: [];
}>();

const authStore = useAuthStore();
const language = useDisplayLanguageStore();

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown } = useModalFocus({
	open: () => props.show,
	root: computed(() => frame.value?.card ?? null),
	close,
	raiseOnOpen: true,
});

type MessageParameters = Readonly<Record<string, string | number>>;
type Notice = { key: LocalizedMessage; parameters?: MessageParameters } | {
	context: LocalizedMessage;
	status: number;
} | { context: LocalizedMessage; detail: string };

function text(value: LocalizedMessage, parameters?: MessageParameters): string {
	return message(language.locale, value, parameters);
}

function countText(count: number, one: LocalizedMessage, many: LocalizedMessage): string {
	return text(isSingular(language.locale, count) ? one : many, {
		count: formatCount(language.formatLocale, count),
	});
}

function errorText(error: Notice): string {
	if ("key" in error) return text(error.key, error.parameters);
	const context = text(error.context);
	if ("detail" in error) return text(copy.withDetail, { message: context, detail: error.detail });
	return text(copy.withStatus, { message: context, status: error.status });
}

const loading = ref(false);
const fetchError = ref<Notice | null>(null);
const entries = ref<SshConfigEntry[]>([]);
const hasIncludeDirective = ref(false);
const checked = ref<string[]>([]);
const importing = ref(false);
const conflictError = ref<Notice | null>(null);
const importedCount = ref<number | null>(null);
const keepRemoteDaemon = ref(true);

/** Count of checked entries. */
const checkedCount = computed(() => checked.value.length);

/**
 * ProxyJump dependency warnings.
 * If host A uses ProxyJump to host B, and A is checked but B is not,
 * warn and auto-check B.
 */
const proxyWarnings = computed(() => {
	const warnings = new Map<string, string>();
	const checkedSet = new Set(checked.value);

	for (const entry of entries.value) {
		if (!entry.proxyJump || !checkedSet.has(entry.name)) continue;

		// proxyJump can be a comma-separated chain
		const jumps = entry.proxyJump.split(",").map((j) => j.trim());
		for (const jump of jumps) {
			// Extract just the host name (strip user@ and :port)
			const jumpHost = jump.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
			const jumpEntry = entries.value.find((e) => e.name === jumpHost);
			if (jumpEntry && !checkedSet.has(jumpHost)) {
				warnings.set(jumpHost, entry.name);
			}
		}
	}

	return warnings;
});

/**
 * Auto-check ProxyJump dependencies when warnings appear.
 */
watch(proxyWarnings, (warnings) => {
	if (warnings.size === 0) return;
	const toAdd: string[] = [];
	for (const name of warnings.keys()) {
		if (!checked.value.includes(name)) {
			toAdd.push(name);
		}
	}
	if (toAdd.length > 0) {
		checked.value = [...checked.value, ...toAdd];
	}
});

function close(): void {
	emit("update:show", false);
}

async function fetchSshConfig(): Promise<void> {
	loading.value = true;
	fetchError.value = null;
	conflictError.value = null;
	importedCount.value = null;
	try {
		const res = await hubFetch(`${hubBaseUrl()}/api/ssh-config`, {
			headers: { Authorization: `Bearer ${authStore.token}` },
		});
		if (!res.ok) {
			if (res.status === 404) {
				entries.value = [];
				fetchError.value = { key: copy.missingFile, parameters: { path: "~/.ssh/config" } };
				return;
			}
			fetchError.value = { context: copy.loadFailed, status: res.status };
			return;
		}
		const data = (await res.json()) as SshConfigWireAnswer;
		entries.value = data.entries.map(sshConfigEntryFromWire);
		hasIncludeDirective.value = data.has_include;

		// Default: check all non-git hosts, uncheck git hosts
		checked.value = entries.value
			.filter((e) => !e.isGitHost)
			.map((e) => e.name);
	} catch (err) {
		fetchError.value = err instanceof Error
			? { context: copy.loadFailed, detail: err.message }
			: { key: copy.loadFailed };
	} finally {
		loading.value = false;
	}
}

function selectAllServers(): void {
	checked.value = entries.value
		.filter((e) => !e.isGitHost)
		.map((e) => e.name);
}

function selectNone(): void {
	checked.value = [];
}

async function onImport(): Promise<void> {
	if (checkedCount.value === 0) return;
	importing.value = true;
	conflictError.value = null;
	importedCount.value = null;

	const importEntries = checked.value.map((name) => ({
		name,
		label: name,
		sshRemoteDaemon: keepRemoteDaemon.value,
	}));

	try {
		const res = await hubFetch(`${hubBaseUrl()}/api/hosts/import`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${authStore.token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ entries: importEntries }),
		});

		if (res.status === 409) {
			const data = (await res.json()) as {
				error: {
					conflicting_labels?: string[];
					message: string;
				};
			};
			const labels = data.error.conflicting_labels ?? [];
			conflictError.value = labels.length > 0
				? { key: copy.conflicts, parameters: { labels: labels.join(", ") } }
				: { context: copy.importFailed, detail: data.error.message };
			return;
		}

		if (!res.ok) {
			const data = (await res.json()) as {
				error: { message: string };
			};
			conflictError.value = data.error?.message == null
				? { context: copy.importFailed, status: res.status }
				: { context: copy.importFailed, detail: data.error.message };
			return;
		}

		const imported = (await res.json()) as unknown[];
		importedCount.value = imported.length;

		// Brief delay so user sees the success message, then close
		setTimeout(() => {
			emit("imported");
			close();
		}, 1200);
	} catch (err) {
		conflictError.value = err instanceof Error
			? { context: copy.importFailed, detail: err.message }
			: { key: copy.importFailed };
	} finally {
		importing.value = false;
	}
}

// Fetch SSH config when modal opens
watch(
	() => props.show,
	(visible) => {
		if (visible) {
			void fetchSshConfig();
		} else {
			// Reset state on close
			entries.value = [];
			checked.value = [];
			keepRemoteDaemon.value = true;
			fetchError.value = null;
			conflictError.value = null;
			importedCount.value = null;
		}
	},
);
</script>

<style scoped>
.empty-text {
	padding: 24px 0;
	text-align: center;
}

.info-banner {
	margin-bottom: 12px;
}

.agent-note {
	margin: 6px 0 14px 25px;
	font-size: 12px;
}

.select-controls {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin-bottom: 8px;
}

.entry-list {
	display: grid;
	gap: 2px;
}

.entry-row {
	padding: 6px 8px;
	border-radius: 8px;
}

.entry-text {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 10px;
	min-width: 0;
	overflow-wrap: anywhere;
}

.entry-name {
	font-weight: 500;
}

/* While the import runs, the row's own colour is that of what is disabled. */
.entry-row.surface-row .entry-text {
	color: var(--s-soft);
}

.entry-row.surface-row:not(.entry-git) .entry-name {
	color: var(--s-text);
}

.import-result {
	flex: 1 0 100%;
	max-height: 9em;
	overflow: auto;
	overflow-wrap: anywhere;
}
</style>
