<template>
	<div class="agent-manager-category surface-card">
		<section class="agent-section agent-section--first">
			<div class="section-heading">
				<div>
					<h3 class="section-title">{{ text(copy.persistentTerminals) }}</h3>
					<p class="section-note">{{ text(copy.sshDefault) }}</p>
				</div>
			</div>

			<label class="daemon-row app-check">
				<input v-model="remoteDaemon" type="checkbox" :disabled="savingDaemon" />
				<span>
					{{ text(copy.keepRemoteAgent) }}
					<span class="daemon-note">{{ text(copy.daemonLifetime) }}</span>
				</span>
			</label>
			<p v-if="daemonError" class="agent-error text-error">{{ saveErrorText(daemonError.reason) }}</p>
		</section>

		<section class="agent-section">
			<div class="section-heading">
				<div>
					<h3 class="section-title">{{ text(copy.agents) }}</h3>
					<p class="section-note">{{ text(copy.cachedForTargets) }}</p>
				</div>
				<AppButton @click="refresh">{{ text(copy.refresh) }}</AppButton>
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

			<div v-if="versionMismatch" class="agent-warning text-warning">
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
				<AppButton
					kind="main"
					:disabled="bulkFetching || fetchAllTargets.length === 0"
					@click="onFetchAll"
				>
					{{ text(bulkFetching ? copy.fetching : copy.fetchAll) }}
				</AppButton>
				<AppButton class="agent-prune" :aria-disabled="pruning || undefined" @click="askToPrune">
					{{ text(pruning ? copy.pruning : copy.prune) }}
				</AppButton>
				<AppButton @click="showImport = true">{{ text(copy.import) }}</AppButton>
			</div>

			<p v-if="store.lastError" class="agent-error text-error">{{ operationError(copy.loadFailed, store.lastError) }}</p>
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
										:class="[`status-badge--${target.status}`, STATUS_TONES[target.status]]"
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
									<AppButton
										v-if="canFetchTarget(target)"
										size="small"
										:disabled="store.isTargetInFlight(target.os, target.arch) || target.status === 'cached'"
										@click="onFetchTarget(target)"
									>
										{{ fetchButtonLabel(target) }}
									</AppButton>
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
		<ConfirmDialog
			:visible="askingToPrune"
			:title="text(copy.prune)"
			:message="text(copy.pruneConfirm)"
			:confirm-label="text(copy.prune)"
			@confirm="onPruneStale"
			@cancel="askingToPrune = false"
		/>
	</div>
</template>

<script setup lang="ts">
import type { HostArch, HostOs } from "@lasterm/shared";
import { computed, inject, onMounted, ref, watch } from "vue";
import { agentManagerMessages as copy } from "../../../i18n/agent-manager-messages.js";
import { formatSize } from "../../../utils/files-panel.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../../../i18n/messages.js";
import AppButton from "../../AppButton.vue";
import ConfirmDialog from "../../ConfirmDialog.vue";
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

const toastStore = useToastStore();

const showImport = ref(false);
const bulkFetching = ref(false);
const askingToPrune = ref(false);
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

/** Each state's colour, beside its name. */
const STATUS_TONES: Partial<Record<AgentTargetStatus, string>> = {
	bundled: "text-soft",
	cached: "text-success",
	stale: "text-warning",
	untrusted: "text-error",
	error: "text-error",
	unsupported: "text-soft",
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

function askToPrune(): void {
	if (!pruning.value) askingToPrune.value = true;
}

async function onPruneStale(): Promise<void> {
	// A second press before the question is gone asks for nothing more.
	if (!askingToPrune.value) return;
	askingToPrune.value = false;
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
	if (!progress.total) return formatSize(progress.downloaded, language.formatLocale);
	return `${formatSize(progress.downloaded, language.formatLocale)} / ${formatSize(progress.total, language.formatLocale)}`;
}
</script>

<style scoped>
.agent-manager-category {
	display: flex;
	flex-direction: column;
	color: var(--s-text);
}

.agent-section {
	margin-top: 24px;
	padding-top: 16px;
	border-top: 1px solid var(--s-line);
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
}

.section-note {
	margin: 4px 0 0;
	font-size: 12px;
	color: var(--s-soft);
}

.daemon-row {
	align-items: flex-start;
	font-size: 13px;
}

.daemon-note {
	display: block;
	margin-top: 4px;
	color: var(--s-soft);
	font-size: 12px;
}

.version-triplet {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	border: 1px solid var(--s-line);
	border-radius: 8px;
}

.triplet-item {
	padding: 10px 12px;
	border-left: 1px solid var(--s-line);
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
	color: var(--s-soft);
	margin-bottom: 3px;
}

.triplet-value {
	font-size: 13px;
	font-family: ui-monospace, "SFMono-Regular", monospace;
}

.agent-warning,
.agent-error {
	margin: 12px 0 0;
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.agent-warning a {
	color: inherit;
	font-weight: 600;
}

.agent-toolbar {
	display: flex;
	align-items: center;
	gap: 8px;
	margin-bottom: 12px;
	flex-wrap: wrap;
}

/* While it works it keeps the keyboard, which a disabled button loses. */
.agent-toolbar .agent-prune[aria-disabled="true"] {
	background: transparent;
	color: var(--s-disabled);
	cursor: default;
}

.agent-empty {
	padding: 24px 0;
	text-align: center;
	color: var(--s-soft);
	font-size: 13px;
}

.targets-table-wrap {
	overflow-x: auto;
}

.targets-table {
	width: 100%;
	border-collapse: collapse;
	font-size: 12px;
}

.targets-table th,
.targets-table td {
	padding: 9px 10px;
	border-bottom: 1px solid var(--s-line);
	text-align: left;
	vertical-align: middle;
}

.targets-table th:first-child,
.targets-table td:first-child {
	padding-left: 0;
}

.targets-table th {
	color: var(--s-soft);
	font-weight: 500;
}

.targets-table tbody tr:last-child td {
	border-bottom: none;
}

.target-name {
	font-weight: 600;
}

.mono-cell {
	font-family: ui-monospace, "SFMono-Regular", monospace;
	color: var(--s-soft);
	white-space: nowrap;
}

.status-badge {
	display: inline-flex;
	align-items: center;
	padding: 1px 7px;
	border: 1px solid currentColor;
	border-radius: 10px;
	font-size: 11px;
	white-space: nowrap;
}

.version-cell {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 90px;
}

.expected-version {
	color: var(--s-soft);
	font-size: 11px;
}

.targets-table .action-col {
	width: 86px;
	padding-right: 2px;
	text-align: right;
}

.progress-row td {
	padding-top: 0;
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
	color: var(--s-soft);
}

.progress-track {
	height: 6px;
	border-radius: 3px;
	background: var(--s-selected);
	overflow: hidden;
}

.progress-bar {
	height: 100%;
	width: 100%;
	border-radius: inherit;
	background: var(--s-mark);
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

	.triplet-item {
		border-left: none;
		border-top: 1px solid var(--s-line);
	}

	.triplet-item:first-child {
		border-top: none;
	}
}
</style>
