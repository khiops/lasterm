<template>
	<div class="agent-manager-category">
		<section class="agent-section agent-section--first">
			<div class="section-heading">
				<div>
					<h3 class="section-title">{{ text(copy.persistentTerminals) }}</h3>
					<p class="section-note">{{ text(copy.sshDefault) }}</p>
				</div>
			</div>

			<label class="daemon-row">
				<input v-model="remoteDaemon" type="checkbox" :disabled="savingDaemon" />
				<span>
					{{ text(copy.keepRemoteAgent) }}
					<span class="daemon-note">{{ text(copy.daemonLifetime) }}</span>
				</span>
			</label>
			<p v-if="daemonError" class="agent-warning">{{ saveErrorText(daemonError.reason) }}</p>
		</section>

		<section class="agent-section">
			<div class="section-heading">
				<div>
					<h3 class="section-title">{{ text(copy.logs) }}</h3>
					<p class="section-note">{{ text(copy.retention) }}</p>
				</div>
			</div>

			<div class="files-kept-row">
				<label for="agent-log-files-kept">{{ text(copy.filesKept) }}</label>
				<input
					id="agent-log-files-kept"
					class="files-kept-input"
					type="number"
					min="0"
					:max="MAX_AGENT_LOG_FILES_KEPT"
					step="1"
					:value="filesKept"
					:disabled="savingFilesKept"
					@change="saveFilesKept"
				/>
				<span class="daemon-note">{{ text(copy.fileLimit) }}</span>
			</div>
			<p v-if="filesKeptErrorText" class="agent-warning">{{ filesKeptErrorText }}</p>
		</section>

		<section class="agent-section">
			<div class="section-heading">
				<div>
					<h3 class="section-title">{{ text(copy.agents) }}</h3>
					<p class="section-note">{{ text(copy.cachedForTargets) }}</p>
				</div>
				<button class="agent-button agent-button--secondary" type="button" @click="refresh">
					{{ text(copy.refresh) }}
				</button>
			</div>

			<div class="version-triplet" :aria-label="text(copy.versionDiagnostic)">
				<div class="triplet-item">
					<span class="triplet-label">{{ text(copy.desktop) }}</span>
					<span class="triplet-value">{{ effectiveDesktopVersion ?? text(copy.notAvailable) }}</span>
				</div>
				<div class="triplet-item">
					<span class="triplet-label">{{ text(copy.hub) }}</span>
					<span class="triplet-value">{{ store.hubVersion ?? text(copy.notAvailable) }}</span>
				</div>
				<div class="triplet-item">
					<span class="triplet-label">{{ text(copy.bundledAgent) }}</span>
					<span class="triplet-value">{{ bundledAgentVersion ?? text(copy.notAvailable) }}</span>
				</div>
			</div>

			<div v-if="versionMismatch" class="agent-warning">
				{{ mismatchParts[0] }}<a
					:href="EXTERNAL_LINKS.updatePathIssue"
					target="_blank"
					rel="noreferrer"
				>
					#94
				</a>{{ mismatchParts[1] }}
			</div>
		</section>

		<section class="agent-section">
			<div class="agent-toolbar">
				<button
					class="agent-button"
					type="button"
					:disabled="bulkFetching || fetchAllTargets.length === 0"
					@click="onFetchAll"
				>
					{{ text(bulkFetching ? copy.fetching : copy.fetchAll) }}
				</button>
				<button
					class="agent-button agent-button--secondary"
					type="button"
					:disabled="pruning"
					@click="onPruneStale"
				>
					{{ text(pruning ? copy.pruning : copy.prune) }}
				</button>
				<button class="agent-button agent-button--secondary" type="button" @click="showImport = true">
					{{ text(copy.import) }}
				</button>
			</div>

			<div v-if="store.lastError" class="agent-error">{{ operationError(copy.loadFailed, store.lastError) }}</div>
			<div v-if="store.loading && sortedTargets.length === 0" class="agent-empty">
				{{ text(copy.loading) }}
			</div>

			<div v-else class="targets-table-wrap">
				<table class="targets-table">
					<thead>
						<tr>
							<th>{{ text(copy.target) }}</th>
							<th>{{ text(copy.triple) }}</th>
							<th>{{ text(copy.status) }}</th>
							<th>{{ text(copy.version) }}</th>
							<th class="action-col">{{ text(copy.action) }}</th>
						</tr>
					</thead>
					<tbody>
						<template
							v-for="target in sortedTargets"
							:key="agentTargetKey(target.os, target.arch)"
						>
							<tr>
								<td>
									<span class="target-name">{{ formatTarget(target) }}</span>
								</td>
								<td class="mono-cell">{{ target.triple ?? text(copy.notAvailable) }}</td>
								<td>
									<span
										class="status-badge"
										:class="`status-badge--${target.status}`"
									>
										{{ statusText(target.status) }}
									</span>
								</td>
								<td>
									<div class="version-cell">
										<span>{{ target.version ?? text(copy.notAvailable) }}</span>
										<span
											v-if="target.expectedVersion && target.expectedVersion !== target.version"
											class="expected-version"
										>
											{{ text(copy.expected, { version: target.expectedVersion }) }}
										</span>
									</div>
								</td>
								<td class="action-col">
									<button
										v-if="canFetchTarget(target)"
										class="agent-button agent-button--compact"
										type="button"
										:disabled="store.isTargetInFlight(target.os, target.arch) || target.status === 'cached'"
										@click="onFetchTarget(target)"
									>
										{{ fetchButtonLabel(target) }}
									</button>
								</td>
							</tr>
							<tr v-if="progressFor(target)" class="progress-row">
								<td colspan="5">
									<div class="target-progress">
										<div class="progress-meta">
											<span>{{ progressPhase(progressFor(target)) }}</span>
											<span>{{ formatProgress(progressFor(target)) }}</span>
										</div>
										<div
											class="progress-track"
											:class="{ 'progress-track--indeterminate': progressPercent(progressFor(target)) === null }"
										>
											<div
												class="progress-bar"
												:style="progressStyle(progressFor(target))"
											/>
										</div>
									</div>
								</td>
							</tr>
						</template>
					</tbody>
				</table>
			</div>
		</section>

		<AgentImportModal :show="showImport" @close="showImport = false" />
	</div>
</template>

<script setup lang="ts">
import {
	DEFAULT_AGENT_LOG_FILES_KEPT,
	type HostArch,
	type HostOs,
	isAgentLogFilesKept,
	type LoggingSettings,
	MAX_AGENT_LOG_FILES_KEPT,
} from "@lasterm/shared";
import { computed, inject, onMounted, ref, watch } from "vue";
import { agentManagerMessages as copy } from "../../../i18n/agent-manager-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message, sizeUnits } from "../../../i18n/messages.js";
import AgentImportModal from "../AgentImportModal.vue";
import {
	agentTargetKey,
	type AgentFetchJob,
	type AgentTarget,
	type AgentTargetStatus,
	useAgentManagerStore,
} from "../../../stores/agent-manager.js";
import { useAuthStore } from "../../../stores/auth.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useToastStore } from "../../../stores/toast.js";
import { hubFetch } from "../../../utils/hub-fetch.js";
import { hubBaseUrl } from "../../../utils/hub-url.js";
import { EXTERNAL_LINKS } from "../../../utils/external-links.js";

const TARGET_ORDER: { os: HostOs; arch: HostArch }[] = [
	{ os: "linux", arch: "x64" },
	{ os: "linux", arch: "arm64" },
	{ os: "darwin", arch: "x64" },
	{ os: "darwin", arch: "arm64" },
	{ os: "windows", arch: "x64" },
	{ os: "windows", arch: "arm64" },
];

const props = defineProps<{
	desktopVersion?: string | undefined;
}>();

const injectedDesktopVersion = inject<string | undefined>("desktopVersion", undefined);
const store = useAgentManagerStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, value, parameters);
}

function detailOf(reason: unknown): string {
	return reason instanceof Error ? reason.message : String(reason);
}

class HubStatusError extends Error {
	constructor(readonly status: number) {
		super(String(status));
	}
}

function saveErrorText(reason: unknown): string {
	const detail = reason instanceof HubStatusError
		? text(copy.hubStatus, { status: reason.status })
		: detailOf(reason);
	return text(copy.saveFailed, { detail });
}

// ─── Terminals that outlive the connection ──────────────────────────────────

const remoteDaemon = ref(false);
const savingDaemon = ref(false);
const daemonError = ref<{ reason: unknown } | null>(null);
/** Set while loading, so the watcher does not save what it just read. */
let readingDaemon = true;

async function sshConfigFetch(init?: RequestInit): Promise<Response> {
	return hubFetch(`${hubBaseUrl()}/api/config/ssh`, {
		...init,
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${useAuthStore().token ?? ""}`,
			...(init?.headers ?? {}),
		},
	});
}

onMounted(async () => {
	try {
		const response = await sshConfigFetch();
		if (response.ok) {
			const config = (await response.json()) as { remoteDaemon?: boolean };
			remoteDaemon.value = config.remoteDaemon === true;
		}
	} catch {
		// Leaving the box as it reads, unchecked, says less than a wrong answer.
	} finally {
		readingDaemon = false;
	}
});

watch(remoteDaemon, async (wanted) => {
	if (readingDaemon) return;
	savingDaemon.value = true;
	daemonError.value = null;
	try {
		const response = await sshConfigFetch({
			method: "PUT",
			body: JSON.stringify({ remoteDaemon: wanted }),
		});
		if (!response.ok) throw new HubStatusError(response.status);
	} catch (error) {
		// A checkbox that silently failed would be read as a decision made.
		daemonError.value = { reason: error };
		readingDaemon = true;
		remoteDaemon.value = !wanted;
		readingDaemon = false;
	} finally {
		savingDaemon.value = false;
	}
});

// ─── Agent logs (#646) ───────────────────────────────────────────────────────

const filesKept = ref(DEFAULT_AGENT_LOG_FILES_KEPT);
const savingFilesKept = ref(false);
const filesKeptError = ref<{ invalid: true } | { reason: unknown } | null>(null);
const filesKeptErrorText = computed(() => {
	const error = filesKeptError.value;
	if (!error) return null;
	return "invalid" in error
		? text(copy.wholeNumber, { max: formatCount(language.formatLocale, MAX_AGENT_LOG_FILES_KEPT) })
		: saveErrorText(error.reason);
});

async function loggingConfigFetch(init?: RequestInit): Promise<Response> {
	return hubFetch(`${hubBaseUrl()}/api/config/logging`, {
		...init,
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${useAuthStore().token ?? ""}`,
			...(init?.headers ?? {}),
		},
	});
}

onMounted(async () => {
	try {
		const response = await loggingConfigFetch();
		if (response.ok) {
			const settings = (await response.json()) as Partial<LoggingSettings>;
			if (isAgentLogFilesKept(settings.agentFilesKept)) filesKept.value = settings.agentFilesKept;
		}
	} catch {
		// The default shown is the hub's own default: it says what applies.
	}
});

async function saveFilesKept(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const wanted = input.value.trim() === "" ? Number.NaN : Number(input.value);
	filesKeptError.value = null;
	if (!isAgentLogFilesKept(wanted)) {
		filesKeptError.value = { invalid: true };
		input.value = String(filesKept.value);
		return;
	}
	if (wanted === filesKept.value) return;
	savingFilesKept.value = true;
	try {
		const response = await loggingConfigFetch({
			method: "PUT",
			body: JSON.stringify({ agentFilesKept: wanted }),
		});
		if (!response.ok) throw new HubStatusError(response.status);
		const saved = (await response.json()) as LoggingSettings;
		filesKept.value = saved.agentFilesKept;
	} catch (error) {
		// A field that silently kept a value it never saved would be read as saved.
		filesKeptError.value = { reason: error };
		input.value = String(filesKept.value);
	} finally {
		savingFilesKept.value = false;
	}
}

const toastStore = useToastStore();

const showImport = ref(false);
const bulkFetching = ref(false);
const pruning = ref(false);

const effectiveDesktopVersion = computed(() => props.desktopVersion ?? injectedDesktopVersion);
const mismatchParts = computed(() => text(copy.versionMismatch).split("{issue}"));
const bundledAgentVersion = computed(
	() => store.targets.find((target) => target.status === "bundled")?.version,
);
const versionMismatch = computed(() => {
	const versions = [
		effectiveDesktopVersion.value,
		store.hubVersion ?? undefined,
		bundledAgentVersion.value,
	].filter((version): version is string => typeof version === "string" && version.length > 0);
	return new Set(versions).size > 1;
});

const sortedTargets = computed(() => {
	const byKey = new Map(
		store.targets.map((target) => [agentTargetKey(target.os, target.arch), target]),
	);
	return TARGET_ORDER.map((target) => byKey.get(agentTargetKey(target.os, target.arch))).filter(
		(target): target is AgentTarget => target !== undefined,
	);
});

const fetchAllTargets = computed(() =>
	sortedTargets.value.filter(
		(target) =>
			target.triple !== null &&
			(target.status === "missing" ||
				target.status === "stale" ||
				target.status === "untrusted") &&
			!store.isTargetInFlight(target.os, target.arch),
	),
);

async function refresh(): Promise<void> {
	try {
		await store.loadTargets();
	} catch (error) {
		toastStore.show("error", operationError(copy.loadFailed, detailOf(error)), 10_000);
	}
}

onMounted(() => {
	void refresh();
});

watch(
	() => store.lastFetchError,
	(error) => {
		if (!error) return;
		const summary = text(fetchErrorSummary(error.code));
		toastStore.show(
			"error",
			`${text(copy.errorWithDetail, { summary, code: error.code, detail: error.message })}\n\n${text(copy.offlineImport)}`,
			12_000,
		);
		store.clearLastFetchError();
	},
);

function fetchErrorSummary(code: string): LocalizedMessage {
	switch (code) {
		case "NETWORK":
			return copy.networkFailed;
		case "CHECKSUM_MISSING":
		case "CHECKSUM_MISMATCH":
			return copy.checksumFailed;
		case "UNSUPPORTED_TARGET":
		case "RELEASE_INCOMPLETE":
		case "NOT_FOUND":
			return copy.releaseMissing;
		default:
			return copy.genericFetchError;
	}
}

function operationError(action: LocalizedMessage, diagnostic: string): string {
	if (diagnostic === "Authentication token missing") return text(copy.authMissing);
	// The store prefixes HTTP failures before presenting them. Replace that
	// application's prefix while preserving the original cause and code.
	const prefix = action[0].split("{detail}")[0];
	const detail = prefix && diagnostic.startsWith(prefix)
		? diagnostic.slice(prefix.length)
		: diagnostic;
	return text(action, { detail });
}

const targetStatuses: Record<AgentTargetStatus, LocalizedMessage> = {
	bundled: copy.bundled,
	error: copy.error,
	cached: copy.cached,
	stale: copy.stale,
	missing: copy.missing,
	untrusted: copy.untrusted,
	unsupported: copy.unsupported,
};

function statusText(status: AgentTargetStatus): string {
	return Object.hasOwn(targetStatuses, status) ? text(targetStatuses[status]) : status;
}

function canFetchTarget(target: AgentTarget): boolean {
	return !["bundled", "error", "unsupported"].includes(target.status);
}

function progressFor(target: AgentTarget): AgentFetchJob | null {
	return store.progressFor(target.os, target.arch);
}

function progressPhase(progress: AgentFetchJob | null): string {
	if (!progress) return "";
	return text(progress.phase === "verify" ? copy.verify : copy.download);
}

function fetchButtonLabel(target: AgentTarget): string {
	if (store.isTargetInFlight(target.os, target.arch)) return text(copy.fetching);
	return text(target.status === "cached" ? copy.upToDate : copy.fetch);
}

async function onFetchTarget(target: AgentTarget): Promise<void> {
	try {
		await store.fetchTarget(target.os, target.arch);
	} catch (error) {
		toastStore.show("error", operationError(copy.fetchFailed, detailOf(error)), 10_000);
	}
}

async function onFetchAll(): Promise<void> {
	bulkFetching.value = true;
	try {
		await store.fetchAllMissing();
	} catch (error) {
		toastStore.show("error", operationError(copy.fetchFailed, detailOf(error)), 10_000);
	} finally {
		bulkFetching.value = false;
	}
}

async function onPruneStale(): Promise<void> {
	if (!window.confirm(text(copy.pruneConfirm))) return;

	pruning.value = true;
	try {
		const removed = await store.pruneStale();
		const result = isSingular(language.locale, removed) ? copy.removedOne : copy.removedMany;
		toastStore.show("info", text(result, { count: formatCount(language.formatLocale, removed) }));
	} catch (error) {
		toastStore.show("error", operationError(copy.pruneFailed, detailOf(error)), 10_000);
	} finally {
		pruning.value = false;
	}
}

function formatTarget(target: AgentTarget): string {
	return `${formatOs(target.os)} / ${target.arch}`;
}

function formatOs(os: HostOs): string {
	if (os === "darwin") return "macOS";
	if (os === "windows") return "Windows";
	return "Linux";
}

const sizeNumber = computed(() =>
	new Intl.NumberFormat(language.formatLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
);

function formatBytes(bytes: number): string {
	const [byteUnit, kiloUnit, megaUnit] = sizeUnits(language.formatLocale);
	if (bytes < 1024) return `${formatCount(language.formatLocale, bytes)} ${byteUnit}`;
	if (bytes < 1024 * 1024) return `${sizeNumber.value.format(bytes / 1024)} ${kiloUnit}`;
	return `${sizeNumber.value.format(bytes / (1024 * 1024))} ${megaUnit}`;
}

function progressPercent(progress: AgentFetchJob | null): number | null {
	if (!progress?.total) return null;
	return Math.max(0, Math.min(100, Math.round((progress.downloaded / progress.total) * 100)));
}

function progressStyle(progress: AgentFetchJob | null): Record<string, string> {
	const percent = progressPercent(progress);
	return percent === null ? {} : { width: `${percent}%` };
}

function formatProgress(progress: AgentFetchJob | null): string {
	if (!progress) return "";
	if (!progress.total) return formatBytes(progress.downloaded);
	return `${formatBytes(progress.downloaded)} / ${formatBytes(progress.total)}`;
}
</script>

<style scoped>
.agent-manager-category {
	display: flex;
	flex-direction: column;
}

.agent-section {
	margin-top: 24px;
	padding-top: 16px;
	border-top: 1px solid var(--nt-border);
}

.agent-section--first {
	margin-top: 0;
	padding-top: 0;
	border-top: none;
}

.section-heading {
	display: flex;
	align-items: flex-start;
	justify-content: space-between;
	gap: 12px;
	margin-bottom: 14px;
}

.section-title {
	margin: 0;
	font-size: 13px;
	font-weight: 600;
	color: var(--nt-fg);
	text-transform: uppercase;
	letter-spacing: 0.04em;
}

.section-note {
	margin: 4px 0 0;
	font-size: 12px;
	color: var(--nt-text-secondary);
}

.version-triplet {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	border: 1px solid var(--nt-border);
	border-radius: 6px;
	overflow: hidden;
}

.triplet-item {
	padding: 10px 12px;
	border-left: 1px solid var(--nt-border);
	background: var(--nt-bg-surface);
	min-width: 0;
}

.triplet-item:first-child {
	border-left: none;
}

.triplet-label,
.triplet-value {
	display: block;
	overflow-wrap: anywhere;
}

.triplet-label {
	font-size: 11px;
	color: var(--nt-text-secondary);
	margin-bottom: 3px;
}

.triplet-value {
	font-size: 13px;
	color: var(--nt-fg);
	font-family: ui-monospace, "SFMono-Regular", monospace;
}

.agent-warning,
.agent-error {
	margin-top: 12px;
	padding: 9px 11px;
	border-radius: 6px;
	font-size: 12px;
	line-height: 1.4;
}

.agent-warning {
	border: 1px solid var(--nt-yellow, #e5c07b);
	color: var(--nt-yellow, #e5c07b);
	background: rgba(229, 192, 123, 0.12);
}

.agent-warning a {
	color: inherit;
	font-weight: 600;
}

.agent-error {
	border: 1px solid var(--nt-red, #e06c75);
	color: var(--nt-red, #e06c75);
	background: rgba(224, 108, 117, 0.12);
}

.agent-toolbar {
	display: flex;
	align-items: center;
	gap: 8px;
	margin-bottom: 12px;
	flex-wrap: wrap;
}

.agent-button {
	padding: 6px 12px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 600;
	background: var(--nt-accent);
	border: 1px solid var(--nt-accent);
	border-radius: 6px;
	color: var(--nt-bg);
	cursor: pointer;
	transition:
		background 0.15s ease,
		border-color 0.15s ease,
		opacity 0.15s ease;
}

.agent-button:hover:not(:disabled) {
	filter: brightness(1.08);
}

.agent-button:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}

.agent-button--secondary {
	background: rgba(var(--nt-fg-rgb, 171, 178, 191), 0.06);
	border-color: var(--nt-border);
	color: var(--nt-fg);
}

.agent-button--compact {
	padding: 4px 9px;
	min-width: 68px;
}

.agent-empty {
	padding: 24px 0;
	text-align: center;
	color: var(--nt-text-secondary);
	font-size: 13px;
}

.targets-table-wrap {
	overflow-x: auto;
	border: 1px solid var(--nt-border);
	border-radius: 6px;
}

.targets-table {
	width: 100%;
	border-collapse: collapse;
	font-size: 12px;
	color: var(--nt-fg);
}

.targets-table th,
.targets-table td {
	padding: 9px 10px;
	border-bottom: 1px solid var(--nt-border);
	text-align: left;
	vertical-align: middle;
}

.targets-table th {
	color: var(--nt-text-secondary);
	background: var(--nt-bg-surface);
	font-weight: 600;
}

.targets-table tbody tr:last-child td {
	border-bottom: none;
}

.target-name {
	font-weight: 600;
}

.mono-cell {
	font-family: ui-monospace, "SFMono-Regular", monospace;
	color: var(--nt-text-secondary);
	white-space: nowrap;
}

.status-badge {
	display: inline-flex;
	align-items: center;
	padding: 2px 7px;
	border-radius: 999px;
	border: 1px solid currentColor;
	font-size: 11px;
	font-weight: 600;
	text-transform: capitalize;
	white-space: nowrap;
}

.status-badge--bundled,
.daemon-row {
	display: flex;
	align-items: flex-start;
	gap: 8px;
	font-size: 13px;
	cursor: pointer;
}

.daemon-note {
	display: block;
	margin-top: 4px;
	color: var(--nt-text-secondary);
	font-size: 12px;
}

.files-kept-row {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
	font-size: 13px;
}

.files-kept-row .daemon-note {
	margin-top: 0;
}

.files-kept-input {
	width: 80px;
	padding: 4px 8px;
	font-size: 12px;
	font-family: inherit;
	background: var(--nt-input-bg);
	color: var(--nt-fg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
}

.files-kept-input:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 1px;
}

.files-kept-input:disabled {
	opacity: 0.5;
}

.status-badge--cached {
	color: var(--nt-green, #98c379);
	background: rgba(152, 195, 121, 0.12);
}

.status-badge--stale {
	color: var(--nt-yellow, #e5c07b);
	background: rgba(229, 192, 123, 0.12);
}

.status-badge--missing {
	color: var(--nt-accent);
	background: rgba(var(--nt-accent-rgb, 97, 175, 239), 0.12);
}

.status-badge--untrusted,
.status-badge--error {
	color: var(--nt-red, #e06c75);
	background: rgba(224, 108, 117, 0.12);
}

.status-badge--unsupported {
	color: var(--nt-text-secondary);
	background: rgba(var(--nt-fg-rgb, 171, 178, 191), 0.06);
}

.version-cell {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 90px;
}

.expected-version {
	color: var(--nt-text-secondary);
	font-size: 11px;
}

.action-col {
	width: 86px;
	text-align: right;
}

.progress-row td {
	padding-top: 0;
	background: var(--nt-bg);
}

.target-progress {
	padding: 0 0 8px;
}

.progress-meta {
	display: flex;
	justify-content: space-between;
	gap: 12px;
	margin-bottom: 4px;
	font-size: 11px;
	color: var(--nt-text-secondary);
	text-transform: capitalize;
}

.progress-track {
	height: 6px;
	border-radius: 999px;
	background: var(--nt-bg-surface);
	overflow: hidden;
}

.progress-bar {
	height: 100%;
	width: 100%;
	border-radius: inherit;
	background: var(--nt-accent);
	transition: width 0.15s ease;
}

.progress-track--indeterminate .progress-bar {
	width: 35%;
	animation: progress-indeterminate 1.1s ease-in-out infinite;
}

@keyframes progress-indeterminate {
	0% {
		transform: translateX(-110%);
	}
	100% {
		transform: translateX(300%);
	}
}

@media (max-width: 720px) {
	.version-triplet {
		grid-template-columns: 1fr;
	}

	.triplet-item,
	.triplet-item:first-child {
		border-left: none;
		border-top: 1px solid var(--nt-border);
	}

	.triplet-item:first-child {
		border-top: none;
	}
}
</style>
