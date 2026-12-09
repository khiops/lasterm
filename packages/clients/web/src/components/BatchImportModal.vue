<template>
	<Teleport to="body">
		<div v-if="show" class="dialog-overlay" @click.self="close">
			<div class="dialog-content batch-import-modal">
				<div class="dialog-header">
					<h3 class="dialog-title">{{ text(copy.title) }}</h3>
					<button class="dialog-close" :aria-label="text(copy.close)" @click="close">
						&times;
					</button>
				</div>

				<div class="dialog-body">
					<!-- Loading state -->
					<div v-if="loading" class="loading-text">
						{{ text(copy.loading) }}
					</div>

					<!-- Error state -->
					<div v-else-if="fetchError" class="error-banner">
						{{ errorText(fetchError) }}
					</div>

					<!-- Empty state -->
					<div
						v-else-if="entries.length === 0"
						class="empty-text"
					>
						{{ text(copy.empty) }}
					</div>

					<!-- Entry list -->
					<template v-else>
						<!-- Include directive warning -->
						<div
							v-if="hasIncludeDirective"
							class="info-banner"
						>
								{{ text(copy.include, { directive: "Include" }) }}
						</div>

						<!-- Conflict error -->
						<div
							v-if="conflictError"
							class="error-banner"
						>
								{{ errorText(conflictError) }}
						</div>

						<!-- Success message -->
							<div v-if="importedCount !== null" class="success-banner">
								{{ countText(importedCount, copy.importedOne, copy.importedMany) }}
						</div>

						<!-- Select all / none -->
						<div class="select-controls">
							<button
								class="btn-link"
								@click="selectAllServers"
							>
									{{ text(copy.selectAll) }}
							</button>
							<span class="select-sep">|</span>
							<button class="btn-link" @click="selectNone">
									{{ text(copy.selectNone) }}
							</button>
						</div>

						<label class="field-hint auth-note remote-daemon-option">
							<input v-model="keepRemoteDaemon" type="checkbox" :disabled="importing" />
								{{ text(copy.keepAgent) }}
						</label>
						<p class="field-hint auth-note">
								{{ text(copy.agentNote) }}
						</p>

						<!-- Host entries -->
						<div class="entry-list">
							<label
								v-for="entry in entries"
								:key="entry.name"
								class="entry-row"
								:class="{
									'entry-git': entry.isGitHost,
									'entry-disabled': importing,
								}"
							>
								<input
									v-model="checked"
									type="checkbox"
									:value="entry.name"
									:disabled="importing"
									class="entry-checkbox"
								/>
								<span class="entry-name">{{
									entry.name
								}}</span>
								<span
									v-if="entry.hostname"
									class="entry-hostname"
								>
									{{ entry.hostname
									}}{{
										entry.port !== 22
											? `:${entry.port}`
											: ""
									}}
								</span>
								<span
									v-if="entry.isGitHost"
									class="entry-hint"
								>
									{{ text(copy.gitHost) }}
								</span>
								<!-- ProxyJump dependency warning -->
								<span
									v-if="proxyWarnings.has(entry.name)"
									class="entry-proxy-warn"
								>
									{{ text(copy.proxyRequired, { host: proxyWarnings.get(entry.name) ?? "", directive: "ProxyJump" }) }}
								</span>
							</label>
						</div>
					</template>
				</div>

				<div
					v-if="!loading && !fetchError && entries.length > 0"
					class="dialog-actions"
				>
					<button class="btn btn-secondary" @click="close">
							{{ text(copy.cancel) }}
					</button>
					<button
						class="btn btn-primary"
						:disabled="checkedCount === 0 || importing"
						@click="onImport"
					>
						{{
							importing
									? text(copy.importing)
									: countText(checkedCount, copy.importOne, copy.importMany)
						}}
					</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { SshConfigEntry } from "@lasterm/shared";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { batchImportMessages as copy } from "../i18n/ssh-import-messages.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { type SshConfigWireAnswer, sshConfigEntryFromWire } from "../utils/ssh-config.js";

const props = defineProps<{
	show: boolean;
}>();

const emit = defineEmits<{
	"update:show": [value: boolean];
	imported: [];
}>();

const authStore = useAuthStore();
const language = useDisplayLanguageStore();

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
.dialog-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay-heavy);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 10000;
}

.dialog-content.batch-import-modal {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	padding: 0;
	min-width: 420px;
	max-width: 560px;
	width: 100%;
	box-shadow: var(--nt-shadow);
	max-height: 85vh;
	display: flex;
	flex-direction: column;
}

.dialog-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 16px 20px 0;
}

.dialog-title {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
	color: var(--nt-fg);
}

.dialog-close {
	background: none;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 18px;
	cursor: pointer;
	padding: 0 4px;
	line-height: 1;
}

.dialog-close:hover {
	color: var(--nt-fg);
}

.dialog-body {
	padding: 16px 20px;
	overflow-y: auto;
	flex: 1;
}

.dialog-actions {
	display: flex;
	gap: 8px;
	justify-content: flex-end;
	padding: 12px 20px 16px;
	border-top: 1px solid var(--nt-border);
}

.loading-text,
.empty-text {
	font-size: 13px;
	color: var(--nt-text-secondary);
	text-align: center;
	padding: 24px 0;
}

.info-banner {
	padding: 6px 10px;
	font-size: 11px;
	color: var(--nt-accent);
	background: rgba(var(--nt-accent-rgb), 0.08);
	border: 1px solid var(--nt-accent);
	border-radius: 4px;
	margin-bottom: 10px;
}

.error-banner {
	padding: 6px 10px;
	font-size: 11px;
	color: var(--nt-red, #e06c75);
	background: rgba(224, 108, 117, 0.1);
	border: 1px solid var(--nt-red, #e06c75);
	border-radius: 4px;
	margin-bottom: 10px;
}

.success-banner {
	padding: 6px 10px;
	font-size: 11px;
	color: var(--nt-green, #98c379);
	background: rgba(152, 195, 121, 0.1);
	border: 1px solid var(--nt-green, #98c379);
	border-radius: 4px;
	margin-bottom: 10px;
}

.select-controls {
	display: flex;
	gap: 6px;
	align-items: center;
	margin-bottom: 8px;
}

.select-sep {
	color: var(--nt-text-secondary);
	font-size: 11px;
}

.btn-link {
	background: none;
	border: none;
	color: var(--nt-accent);
	font-size: 11px;
	font-family: inherit;
	cursor: pointer;
	padding: 0;
}

.btn-link:hover {
	text-decoration: underline;
}

.entry-list {
	display: flex;
	flex-direction: column;
	gap: 2px;
	max-height: 320px;
	overflow-y: auto;
}

.entry-row {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 5px 8px;
	border-radius: 4px;
	cursor: pointer;
	transition: background 0.1s;
	font-size: 12px;
}

.entry-row:hover {
	background: var(--nt-tab-hover);
}

.entry-disabled {
	opacity: 0.6;
	pointer-events: none;
}

.entry-checkbox {
	accent-color: var(--nt-accent);
	flex-shrink: 0;
}

.entry-name {
	font-weight: 500;
	color: var(--nt-fg);
	white-space: nowrap;
}

.entry-hostname {
	color: var(--nt-text-secondary);
	font-size: 11px;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.entry-hint {
	color: var(--nt-text-secondary);
	font-size: 11px;
	font-style: italic;
	white-space: nowrap;
}

.entry-git .entry-name {
	color: var(--nt-text-secondary);
}

.entry-proxy-warn {
	color: var(--nt-yellow, #e5c07b);
	font-size: 10px;
	white-space: nowrap;
	margin-left: auto;
}

.btn {
	padding: 6px 14px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	border: none;
	border-radius: 4px;
	cursor: pointer;
	transition: box-shadow 0.12s;
}

.btn:hover {
	box-shadow: inset 0 0 0 1px currentColor;
}

.btn:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}

.btn-secondary {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.btn-primary {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}
</style>
