<template>
	<div class="logs-category">
		<section class="logs-section">
			<h3 :id="titleId" class="section-title">{{ text(copy.detailed) }}</h3>
			<p class="note">
				{{ text(copy.detailedHelp) }}
				<template v-if="state?.byHand === null">{{ text(copy.endsAlone) }}</template>
			</p>

			<p v-if="store.readError !== null" class="logs-error" role="alert">
				<span>{{ text(copy.readFailed, { detail: store.readError }) }}</span>
				<button class="logs-button" type="button" @click="store.read()">
					{{ text(copy.retry) }}
				</button>
			</p>
			<p v-else-if="state === null" class="note">{{ text(copy.loading) }}</p>

			<template v-if="state !== null">
				<p v-if="state.byHand !== null" class="by-hand">
					<b><WithFile :text="text(copy.byHand)" /></b>
					{{ text(copy.byHandHelp) }}
				</p>

				<div class="all-machines">
					<button
						ref="allOnEl"
						class="logs-button"
						type="button"
						:disabled="onCount === state.machines.length"
						@click="turnAll(true)"
					>
						{{ text(copy.allOn) }}
					</button>
					<button
						ref="allOffEl"
						class="logs-button"
						type="button"
						:disabled="onCount === 0 && state.byHand === null"
						@click="turnAll(false)"
					>
						{{ text(copy.allOff) }}
					</button>
					<span class="note" role="status">{{ countText }}</span>
				</div>
				<p v-if="EVERY_MACHINE in store.switchErrors" class="logs-error" role="alert">
					{{ text(copy.switchFailed, { detail: store.switchErrors[EVERY_MACHINE] ?? "" }) }}
				</p>

				<ul class="machines" :aria-labelledby="titleId">
					<li v-for="row in rows" :key="row.id" :data-machine="row.id">
						<HostBadge :host="row.badge" :size="20" />
						<div class="machine-text">
							<b :id="`${titleId}-${row.id}`">{{ row.name }}</b>
							<div :id="`${titleId}-${row.id}-state`">
								<p v-if="row.id === LOCAL_MACHINE" class="note">
									{{ text(copy.thisComputerHelp) }}
								</p>
								<p v-if="row.state !== null" class="note" :class="`note--${row.state}`">
									<WithFile :text="stateText(row)" />
								</p>
							</div>
							<p v-if="row.id in store.switchErrors" class="logs-error" role="alert">
								{{ text(copy.switchFailed, { detail: store.switchErrors[row.id] ?? "" }) }}
							</p>
						</div>
						<SettingControl
							type="toggle"
							:model-value="row.on"
							confirm-selection
							:label-ids="`${titleId} ${titleId}-${row.id}`"
							:description-ids="`${titleId}-${row.id}-state`"
							@update:model-value="store.turn($event === true, row.id)"
						/>
					</li>
				</ul>
			</template>
		</section>

		<section class="logs-section">
			<h3 :id="`${titleId}-files`" class="section-title">{{ text(copy.files) }}</h3>
			<p class="note">{{ text(copy.downloadHelp) }}</p>

			<ul v-if="rows.length > 0" class="machines" :aria-labelledby="`${titleId}-files`">
				<li v-for="row in rows" :key="row.id" :data-files="row.id">
					<HostBadge :host="row.badge" :size="20" />
					<div class="machine-text">
						<b :id="`${titleId}-${row.id}-files`">{{ row.name }}</b>
						<p v-if="row.id !== LOCAL_MACHINE && !row.agentConnected" class="note">
							{{ text(copy.notConnected) }}
						</p>
						<p v-else-if="row.logsDir !== null" class="note"><code>{{ row.logsDir }}</code></p>
						<p v-if="row.id in downloadFailures" class="logs-error" role="alert">
							{{ downloadFailures[row.id]?.message }}
						</p>
					</div>
					<button
						v-if="row.id === LOCAL_MACHINE && runsInTauri"
						class="logs-button"
						type="button"
						@click="openFolder"
					>
						{{ text(copy.openFolder) }}
					</button>
					<!-- While it waits it keeps the keyboard, which a disabled button loses. -->
					<button
						v-else
						:id="`${titleId}-${row.id}-download`"
						class="logs-button"
						type="button"
						:aria-labelledby="`${titleId}-${row.id}-download ${titleId}-${row.id}-files`"
						:disabled="row.id !== LOCAL_MACHINE && !row.agentConnected"
						:aria-disabled="downloading.has(row.id) || undefined"
						@click="download(row.id)"
					>
						{{ text(copy.download) }}
					</button>
				</li>
			</ul>
			<p v-if="folderError !== null" class="logs-error" role="alert">{{ folderError }}</p>

			<div class="files-kept">
				<div class="machine-text">
					<label for="agent-log-files-kept">{{ text(copy.filesKept) }}</label>
					<p id="agent-log-files-kept-help" class="note">{{ text(copy.filesKeptHelp) }}</p>
				</div>
				<input
					id="agent-log-files-kept"
					class="files-kept-input"
					type="number"
					min="0"
					:max="MAX_AGENT_LOG_FILES_KEPT"
					step="1"
					aria-describedby="agent-log-files-kept-help"
					:value="filesKept ?? ''"
					:disabled="filesKept === null || savingFilesKept"
					@change="saveFilesKept"
				/>
			</div>
			<p v-if="filesKeptUnread !== null" class="logs-error" role="alert">
				<span>{{ text(copy.filesKeptReadFailed, { detail: filesKeptUnread }) }}</span>
				<button class="logs-button" type="button" @click="readFilesKept">
					{{ text(copy.retry) }}
				</button>
			</p>
			<p v-if="filesKeptErrorText" class="logs-error" role="alert">{{ filesKeptErrorText }}</p>
		</section>
	</div>
</template>

<script setup lang="ts">
import {
	isAgentLogFilesKept,
	type LoggingSettings,
	MAX_AGENT_LOG_FILES_KEPT,
} from "@lasterm/shared";
import { computed, type FunctionalComponent, h, nextTick, onMounted, onUnmounted, ref, useId } from "vue";
import { agentManagerMessages } from "../../../i18n/agent-manager-messages.js";
import { logsMessages as copy } from "../../../i18n/logs-messages.js";
import { formatCount, type LocalizedMessage, message } from "../../../i18n/messages.js";
import { useAuthStore } from "../../../stores/auth.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useHostsStore } from "../../../stores/hosts.js";
import { EVERY_MACHINE, LOCAL_MACHINE, type MachineLogging, useLoggingStore } from "../../../stores/logging.js";
import { downloadMachineLogs } from "../../../utils/host-download.js";
import { hubFetch } from "../../../utils/hub-fetch.js";
import { hubBaseUrl, isTauriRuntime } from "../../../utils/hub-url.js";
import { hubRefusal } from "../../../utils/hub-answer.js";
import { runtimeDiagnostic } from "../../../utils/runtime-error.js";
import HostBadge from "../../HostBadge.vue";
import SettingControl from "../SettingControl.vue";

const store = useLoggingStore();
const hostsStore = useHostsStore();
const language = useDisplayLanguageStore();
const runsInTauri = isTauriRuntime();
const titleId = `logs-${useId()}`;

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, value, parameters);
}

/** A sentence that names config.toml, the file's name set as one. */
const WithFile: FunctionalComponent<{ text: string }> = (props) =>
	props.text
		.split("{file}")
		.flatMap((part, index) => (index === 0 ? [part] : [h("code", "config.toml"), part]));
WithFile.props = ["text"];

onMounted(() => store.show());
onUnmounted(() => store.hide());

// ─── Detailed logging (#1339) ────────────────────────────────────────────────

const state = computed(() => store.state);
const onCount = computed(() => state.value?.machines.filter((machine) => machine.on).length ?? 0);
const countText = computed(() => {
	const total = state.value?.machines.length ?? 0;
	if (onCount.value === 0) return text(copy.off);
	return text(total === 1 ? copy.countOne : copy.countMany, {
		on: formatCount(language.formatLocale, onCount.value),
		total: formatCount(language.formatLocale, total),
	});
});

/** This computer before the hub answered: the desktop opens its logs folder without it. */
const UNREAD: MachineLogging = {
	id: LOCAL_MACHINE,
	on: false,
	state: null,
	date: null,
	agentConnected: false,
	logsDir: null,
};

/** The machines in the order of the rail, this computer first. */
const rows = computed(() => {
	const known = new Map(hostsStore.hosts.map((host, index) => [host.id, { host, index }]));
	const localHost = hostsStore.hosts.find((host) => host.type === "local");
	const place = (id: string): number =>
		id === LOCAL_MACHINE ? -1 : (known.get(id)?.index ?? known.size);
	return (state.value?.machines ?? (runsInTauri ? [UNREAD] : []))
		.map((machine) => {
			const local = machine.id === LOCAL_MACHINE;
			const host = local ? localHost : known.get(machine.id)?.host;
			const name = local
				? text(runsInTauri ? copy.thisComputer : copy.hubComputer)
				: (host?.label ?? machine.id);
			return { ...machine, name, badge: host ?? { label: name } };
		})
		.sort((a, b) => place(a.id) - place(b.id));
});

function dateText(iso: string): string {
	const date = new Date(iso);
	return date.toLocaleString(language.formatLocale, {
		...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function stateText(machine: MachineLogging): string {
	const date = machine.date === null ? "" : dateText(machine.date);
	switch (machine.state) {
		case "not_connected":
			return machine.date === null
				? text(copy.notConnectedNoEnd)
				: text(copy.notConnectedUntil, { date });
		case "older_agent":
			return machine.date === null
				? text(copy.olderAgentNoEnd)
				: text(copy.olderAgentUntil, { date });
		case "until":
			return text(copy.until, { date });
		case "no_end":
			return text(copy.noEnd);
		case "exception":
			return text(copy.exception);
		case "ended":
			return text(copy.ended, { date });
		default:
			return "";
	}
}

const allOnEl = ref<HTMLButtonElement | null>(null);
const allOffEl = ref<HTMLButtonElement | null>(null);

async function turnAll(on: boolean): Promise<void> {
	const [pressed, other] = on ? [allOnEl.value, allOffEl.value] : [allOffEl.value, allOnEl.value];
	const focused = document.activeElement === pressed;
	await store.turn(on);
	await nextTick();
	// The button is disabled once it did its work: the keyboard goes to the other one.
	const active = document.activeElement;
	if (focused && pressed?.disabled && (active === pressed || active === document.body)) other?.focus();
}

// ─── The logs folder of this computer ────────────────────────────────────────

const folderError = ref<string | null>(null);

async function openFolder(): Promise<void> {
	folderError.value = null;
	try {
		const { invoke } = await import("@tauri-apps/api/core");
		await invoke("open_logs_folder");
	} catch (error) {
		folderError.value = runtimeDiagnostic(error).detail ?? "";
	}
}

// ─── The logs of a machine as one ZIP ────────────────────────────────────────

/** The machines asked for their logs, until the hub answered and the desktop's dialog closed. */
const downloading = ref<ReadonlySet<string>>(new Set());
/** Why a machine gave none, by its id, until its button is pressed again. */
const downloadFailures = ref<Readonly<Record<string, { readonly message: string }>>>({});

async function download(id: string): Promise<void> {
	if (downloading.value.has(id)) return;
	downloading.value = new Set([...downloading.value, id]);
	const { [id]: _, ...others } = downloadFailures.value;
	downloadFailures.value = others;
	const started = await downloadMachineLogs(id);
	downloading.value = new Set([...downloading.value].filter((other) => other !== id));
	if (started.kind === "failed") downloadFailures.value = { ...downloadFailures.value, [id]: started };
}

// ─── Log files kept (#646) ───────────────────────────────────────────────────

/** Null until the hub gave it: a number of the page's own would pass for the one in force. */
const filesKept = ref<number | null>(null);
const filesKeptUnread = ref<string | null>(null);
const savingFilesKept = ref(false);
const filesKeptError = ref<{ invalid: true } | { status: number } | { reason: unknown } | null>(null);
const filesKeptErrorText = computed(() => {
	const error = filesKeptError.value;
	if (!error) return null;
	if ("invalid" in error)
		return text(copy.wholeNumber, { max: formatCount(language.formatLocale, MAX_AGENT_LOG_FILES_KEPT) });
	const detail = "status" in error
		? text(agentManagerMessages.hubStatus, { status: error.status })
		: (runtimeDiagnostic(error.reason).detail ?? "");
	return text(agentManagerMessages.saveFailed, { detail });
});

async function loggingConfigFetch(init?: RequestInit): Promise<Response> {
	return hubFetch(`${hubBaseUrl()}/api/config/logging`, {
		...init,
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${useAuthStore().token ?? ""}`,
		},
	});
}

async function readFilesKept(): Promise<void> {
	filesKeptUnread.value = null;
	try {
		const response = await loggingConfigFetch();
		if (response.ok) filesKept.value = ((await response.json()) as LoggingSettings).agentFilesKept;
		else filesKeptUnread.value = (await hubRefusal(response)).message;
	} catch (error) {
		filesKeptUnread.value = runtimeDiagnostic(error).detail ?? "";
	}
}
onMounted(readFilesKept);

async function saveFilesKept(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const wanted = input.value.trim() === "" ? Number.NaN : Number(input.value);
	filesKeptError.value = null;
	if (!isAgentLogFilesKept(wanted)) {
		filesKeptError.value = { invalid: true };
		input.value = String(filesKept.value ?? "");
		return;
	}
	if (wanted === filesKept.value) return;
	savingFilesKept.value = true;
	try {
		const response = await loggingConfigFetch({
			method: "PUT",
			body: JSON.stringify({ agentFilesKept: wanted }),
		});
		if (response.ok) {
			filesKept.value = ((await response.json()) as LoggingSettings).agentFilesKept;
			return;
		}
		filesKeptError.value = { status: response.status };
	} catch (error) {
		filesKeptError.value = { reason: error };
	} finally {
		savingFilesKept.value = false;
	}
}
</script>

<style scoped>
.logs-section + .logs-section {
	margin-top: 24px;
	padding-top: 16px;
	border-top: 1px solid var(--nt-border);
}

.section-title {
	margin: 0;
	font-size: 13px;
	font-weight: 600;
	color: var(--nt-fg);
	text-transform: uppercase;
	letter-spacing: 0.04em;
}

.note {
	margin: 2px 0 0;
	font-size: 12px;
	line-height: 1.45;
	color: var(--nt-text-secondary);
}

.section-title + .note {
	margin-top: 4px;
}

/* The switch says on or off; the light themes' green and yellow are too pale to read. */
.note--until,
.note--no_end,
.note--not_connected,
.note--older_agent {
	color: var(--nt-fg);
}

code {
	font-family: ui-monospace, "SFMono-Regular", monospace;
	overflow-wrap: anywhere;
}

.by-hand {
	margin: 10px 0;
	padding: 10px 12px;
	border: 1px solid var(--nt-border);
	border-radius: 6px;
	background: var(--nt-bg-surface);
	color: var(--nt-text-secondary);
	font-size: 12px;
	line-height: 1.45;
}

.by-hand b {
	color: var(--nt-fg);
}

.all-machines {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	margin: 12px 0;
}

.all-machines .note {
	margin: 0 0 0 4px;
}

.logs-button {
	flex-shrink: 0;
	padding: 6px 12px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 600;
	color: var(--nt-fg);
	background: rgba(var(--nt-fg-rgb, 171, 178, 191), 0.06);
	border: 1px solid var(--nt-border);
	border-radius: 6px;
	cursor: pointer;
	transition: background 0.15s ease;
}

.logs-button:hover:not(:disabled, [aria-disabled="true"]) {
	background: var(--nt-hover);
}

.logs-button:disabled,
.logs-button[aria-disabled="true"] {
	opacity: 0.5;
	cursor: not-allowed;
}

.machines {
	margin: 10px 0 0;
	padding: 0;
	list-style: none;
	border: 1px solid var(--nt-border);
	border-radius: 6px;
}

.machines li {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 9px 12px;
	font-size: 12px;
	color: var(--nt-fg);
}

.machines li + li {
	border-top: 1px solid var(--nt-border);
}

.machine-text {
	flex: 1;
	min-width: 0;
	overflow-wrap: anywhere;
}

.logs-error {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	margin: 12px 0;
	padding: 9px 11px;
	border: 1px solid var(--nt-red);
	border-radius: 6px;
	color: var(--nt-fg);
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.machine-text .logs-error {
	margin: 6px 0 0;
}

.files-kept {
	display: flex;
	align-items: center;
	gap: 16px;
	margin-top: 14px;
	font-size: 13px;
	color: var(--nt-fg);
}

.files-kept-input {
	width: 80px;
	padding: 4px 8px;
	font: inherit;
	font-size: 12px;
	color: var(--nt-fg);
	background: var(--nt-input-bg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
}
</style>
