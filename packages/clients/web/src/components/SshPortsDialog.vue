<template>
	<Teleport to="body">
		<div class="ports-overlay" @click.self="emit('close')">
			<section ref="root" class="ports-dialog" role="dialog" aria-modal="true"
				aria-labelledby="ssh-ports-title" @keydown.stop="onKeydown">
				<header class="ports-header">
					<h2 id="ssh-ports-title">{{ text(copyMessages.title, { host: hostLabel }) }}</h2>
					<div class="ports-actions">
						<button class="btn btn-primary" type="button" :title="text(copyMessages.add)" :aria-label="text(copyMessages.add)"
							:disabled="busy || Boolean(draft)" @click="add">
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
						</button>
						<button class="btn" type="button" :title="text(copyMessages.close)" :aria-label="text(copyMessages.close)" @click="emit('close')">
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
						</button>
					</div>
				</header>
				<p class="ports-description">
					{{ text(copyMessages.description) }}
				</p>
				<p v-if="rules.some(rule => rule.status === 'reconnect_required')" class="ports-warning" role="status">
					<span v-if="unusableJump">{{ text(copyMessages.bastion) }} </span>
					{{ text(copyMessages.authorize, { action: connectionLabel }) }}
				</p>
				<p v-if="errorText" class="ports-warning" role="alert">{{ errorText }}</p>
				<p v-if="loading" role="status">{{ text(copyMessages.loading) }}</p>
				<p v-else-if="rules.length === 0" class="ports-description">{{ text(copyMessages.empty) }}</p>
				<ul v-else class="ports-list">
					<li v-for="rule in rules" :key="rule.id" class="ports-rule">
						<div class="ports-rule-line">
							<input class="ports-enable" type="checkbox" :checked="rule.enabled" :disabled="busy"
								:title="text(copyMessages.enable, { port: rule.local_port })" :aria-label="text(copyMessages.enable, { port: rule.local_port })"
								@change="toggle(rule, $event)" />
							<div class="ports-endpoints">
								<code>127.0.0.1:{{ rule.local_port }}</code>
								<span class="ports-description">{{ text(copyMessages.to) }}</span>
								<code>{{ endpoint(rule) }}</code>
							</div>
							<span class="ports-state" :data-status="rule.status">{{ text(statuses[rule.status]) }}</span>
							<div class="ports-actions ports-rule-actions">
								<button type="button" class="btn" :title="text(copyMessages.copyAddress)" :aria-label="text(copyMessages.copyAddress)"
									:disabled="busy || rule.status !== 'listening'" @click="copy(rule)">
									<svg viewBox="0 0 24 24" aria-hidden="true">
										<rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 4H6a2 2 0 0 0-2 2v10" />
									</svg>
								</button>
								<button type="button" class="btn" :title="text(copyMessages.test)" :aria-label="text(copyMessages.test)"
									:disabled="busy || rule.status === 'reconnect_required'" @click="test(rule)">
									<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4" /></svg>
								</button>
								<button type="button" class="btn" :title="text(copyMessages.edit)" :aria-label="text(copyMessages.edit)" :disabled="busy" @click="edit(rule)">
									<svg viewBox="0 0 24 24" aria-hidden="true">
										<path d="m13.5 6.5 4 4M4 20l5-.9L20 8l-4-4L4.9 15Z" />
									</svg>
								</button>
								<button type="button" class="btn btn-remove" :title="text(copyMessages.remove)" :aria-label="text(copyMessages.remove)" :disabled="busy"
									@click="remove(rule)">
									<svg viewBox="0 0 24 24" aria-hidden="true">
										<path d="M3 6h18M9 6V3h6v3M5 6l1 14h12l1-14M10 10v6m4-6v6" />
									</svg>
								</button>
							</div>
						</div>
						<p v-if="results[rule.id]" class="ports-result" role="status">{{ resultLabel(results[rule.id]!) }}</p>
					</li>
				</ul>
				<form v-if="draft" class="ports-form" @submit.prevent="save">
					<div class="ports-fields">
						<label>{{ text(copyMessages.remoteAddress) }}
							<input ref="remoteAddress" v-model="draft.remoteHost" required maxlength="254" />
						</label>
						<label>{{ text(copyMessages.remotePort) }}
							<input v-model="draft.remotePort" required type="number" min="1" max="65535"
								@input="remotePortChanged($event)" />
						</label>
						<label>{{ text(copyMessages.localPort) }}
							<input v-model="draft.localPort" required type="number" min="1" max="65535"
								@input="draft.followsRemote = false" />
						</label>
					</div>
					<div class="ports-actions">
						<button class="btn btn-primary" type="submit" :title="text(copyMessages.save)" :aria-label="text(copyMessages.save)" :disabled="busy">
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
						</button>
						<button class="btn" type="button" :title="text(copyMessages.cancel)" :aria-label="text(copyMessages.cancel)" @click="draft = null">
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
						</button>
					</div>
				</form>
			</section>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import type { SshPortInput, SshPortStatus, SshPortTestResult, SshPortView } from "@lasterm/shared";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { hostContextMessages } from "../i18n/host-context-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { sshPortsMessages as copyMessages } from "../i18n/ssh-ports-messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { topModalDialog } from "../utils/focusable.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { type RuntimeDiagnostic, runtimeDiagnostic, runtimeErrorText, runtimeException } from "../utils/runtime-error.js";

const props = defineProps<{
	hostId: string;
	hostLabel: string;
	connectionAction: "Connect" | "Reconnect";
	unusableJump: boolean;
}>();
const emit = defineEmits<{ close: [] }>();
const auth = useAuthStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, value, parameters);
}

const connectionLabel = computed(() =>
	text(props.connectionAction === "Connect" ? hostContextMessages.connect : hostContextMessages.reconnect),
);

const root = ref<HTMLElement | null>(null);
const rules = ref<SshPortView[]>([]);
const results = ref<Record<string, SshPortTestResult>>({});
const loading = ref(true);
const busy = ref(false);
const error = ref<{ key: "updateFailed" | "copyFailed"; diagnostic?: RuntimeDiagnostic } | null>(null);
const errorText = computed(() => {
	const failure = error.value;
	if (!failure) return "";
	return failure.diagnostic
		? runtimeErrorText(language.locale, failure.diagnostic, copyMessages[failure.key])
		: text(copyMessages[failure.key]);
});
const remoteAddress = ref<HTMLInputElement | null>(null);
const draft = ref<{
	id?: string;
	remoteHost: string;
	remotePort: string | number;
	localPort: string | number;
	followsRemote: boolean;
} | null>(null);
watch(remoteAddress, (input) => {
	if (input && topModalDialog() === root.value) input.focus();
}, { flush: "post" });
let disposed = false;
let refreshTimer: ReturnType<typeof setTimeout>;
let revision = 0;
let readSequence = 0;
const { onKeydown } = useModalFocus({
	open: () => true,
	root,
	inertRoot: () => root.value?.parentElement ?? null,
	close: () => emit("close"),
});

const statuses: Record<SshPortStatus, LocalizedMessage> = {
	disabled: copyMessages.disabled,
	waiting: copyMessages.waiting,
	reconnect_required: copyMessages.reconnect,
	starting: copyMessages.starting,
	listening: copyMessages.listening,
	port_in_use: copyMessages.inUse,
	listen_failed: copyMessages.listenFailed,
};

function request(suffix = "", method = "GET", data?: Partial<SshPortInput>): Promise<Response> {
	const headers: Record<string, string> = {};
	if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
	if (data) headers["Content-Type"] = "application/json";
	return hubFetch(`${hubBaseUrl()}/api/hosts/${encodeURIComponent(props.hostId)}/ssh-ports${suffix}`, {
		method, headers, ...(data && { body: JSON.stringify(data) }),
	});
}

async function check(response: Response): Promise<Response> {
	if (response.ok) return response;
	const body: { error?: { code?: string; message?: string } } = await response.json().catch(() => ({}));
	throw runtimeException(body.error?.code ?? "", body.error?.message ?? "");
}

async function refresh(): Promise<void> {
	const before = revision;
	const sequence = ++readSequence;
	try {
		const response = await request();
		if (before !== revision || disposed || sequence !== readSequence) return;
		if (response.status === 404 || response.status === 409) {
			emit("close");
			return;
		}
		const rows = (await (await check(response)).json()) as SshPortView[];
		if (before !== revision || disposed || sequence !== readSequence) return;
		const byId = new Map(rows.map((row) => [row.id, row]));
		for (const rule of rules.value) {
			const next = byId.get(rule.id);
			if (!next || next.remote_host !== rule.remote_host || next.remote_port !== rule.remote_port ||
				next.local_port !== rule.local_port || next.status === "reconnect_required") {
				delete results.value[rule.id];
			}
		}
		rules.value = rows;
		const editingId = draft.value?.id;
		if (editingId && !byId.has(editingId)) draft.value = null;
	} catch (reason) {
		if (!disposed && loading.value) showError(reason);
	} finally {
		loading.value = false;
	}
}

async function refreshWhileOpen(): Promise<void> {
	if (!busy.value) await refresh();
	if (!disposed) refreshTimer = setTimeout(() => void refreshWhileOpen(), 1500);
}

onMounted(() => void refreshWhileOpen());
onUnmounted(() => {
	disposed = true;
	clearTimeout(refreshTimer);
});

function endpoint(rule: SshPortView): string {
	const host = rule.remote_host.includes(":") ? `[${rule.remote_host}]` : rule.remote_host;
	return `${host}:${rule.remote_port}`;
}

function showError(reason: unknown): void {
	error.value = { key: "updateFailed", diagnostic: runtimeDiagnostic(reason) };
}

async function act(action: () => Promise<void>): Promise<void> {
	if (busy.value) return;
	busy.value = true;
	error.value = null;
	revision++;
	try {
		await action();
	} catch (reason) {
		if (!disposed) showError(reason);
	} finally {
		revision++;
		busy.value = false;
		if (!disposed) await refresh();
	}
}

function toggle(rule: SshPortView, event: Event): void {
	const control = event.target as HTMLInputElement;
	const enabled = control.checked;
	control.checked = rule.enabled;
	void act(() => updateRule(rule.id, { enabled }));
}

async function updateRule(id: string, patch: Partial<SshPortInput>): Promise<void> {
	const response = await check(await request(`/${id}`, "PATCH", patch));
	const updated = (await response.json()) as SshPortView;
	if (!disposed) rules.value = rules.value.map((row) => row.id === id ? updated : row);
}

function add(): void {
	draft.value = { remoteHost: "127.0.0.1", remotePort: "", localPort: "", followsRemote: true };
}

function edit(rule: SshPortView): void {
	draft.value = {
		id: rule.id, remoteHost: rule.remote_host, remotePort: rule.remote_port,
		localPort: rule.local_port, followsRemote: false,
	};
}

function remotePortChanged(event: Event): void {
	if (draft.value?.followsRemote) draft.value.localPort = (event.target as HTMLInputElement).value;
}

function save(): void {
	const entry = draft.value;
	if (!entry) return;
	const input = {
		local_port: Number(entry.localPort), remote_host: entry.remoteHost.trim(),
		remote_port: Number(entry.remotePort),
	};
	void act(async () => {
		if (entry.id) {
			await updateRule(entry.id, input);
			delete results.value[entry.id];
		} else {
			await check(await request("", "POST", { ...input, enabled: false }));
		}
		draft.value = null;
	});
}

function remove(rule: SshPortView): void {
	void act(async () => {
		await check(await request(`/${rule.id}`, "DELETE"));
		if (!disposed) rules.value = rules.value.filter((row) => row.id !== rule.id);
		delete results.value[rule.id];
		if (draft.value?.id === rule.id) draft.value = null;
	});
}

function test(rule: SshPortView): void {
	void act(async () => {
		const response = await check(await request(`/${rule.id}/test`, "POST"));
		const result = (await response.json()) as SshPortTestResult;
		delete results.value[rule.id];
		if (result.diagnostic !== "stale") results.value[rule.id] = result;
	});
}

function resultLabel(result: SshPortTestResult): string {
	const time = new Date(result.checked_at).toLocaleTimeString(language.formatLocale);
	if (result.result === "connected") return text(copyMessages.connected, { time });
	if (result.result === "unavailable") return text(copyMessages.unavailable, { time });
	const descriptions = {
		forwarding_denied: copyMessages.forwardingDenied,
		destination_failed: copyMessages.destinationFailed,
		timeout: copyMessages.timeout,
		busy: copyMessages.busy,
		other: copyMessages.tcpFailed,
		stale: copyMessages.stale,
		reconnect_required: copyMessages.reconnect,
	};
	return text(copyMessages.timestampedDiagnostic, { detail: text(descriptions[result.diagnostic ?? "other"]), time });
}

async function copy(rule: SshPortView): Promise<void> {
	try {
		await navigator.clipboard.writeText(`127.0.0.1:${rule.local_port}`);
	} catch {
		error.value = { key: "copyFailed" };
	}
}
</script>

<style scoped>
.ports-overlay {
	position: fixed;
	inset: 0;
	z-index: 9000;
	display: grid;
	place-items: center;
	background: var(--nt-overlay-heavy);
}
.ports-dialog {
	width: min(660px, calc(100vw - 32px));
	max-height: calc(100vh - 48px);
	overflow: auto;
	padding: 20px;
	display: grid;
	gap: 12px;
	background: var(--nt-bg);
	color: var(--nt-fg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	box-shadow: var(--nt-shadow);
}
h2, p { margin: 0; }
h2 { font-size: 15px; }
.ports-description, .ports-result { font-size: 12px; }
.ports-warning { font-size: 12px; padding: 8px 0; }
.ports-list { list-style: none; padding: 0; margin: 0; }
.ports-rule { display: grid; gap: 8px; padding: 12px 0; border-top: 1px solid var(--nt-border); }
.ports-header, .ports-actions, .ports-fields {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
}
.ports-header { justify-content: space-between; }
.ports-rule-line {
	display: grid;
	grid-template-columns: max-content minmax(0, 1fr) 8rem max-content;
	grid-template-areas: "enable endpoints status actions";
	align-items: center;
	gap: 8px 12px;
}
.ports-enable { grid-area: enable; justify-self: start; }
.ports-endpoints { grid-area: endpoints; overflow-wrap: anywhere; }
.ports-endpoints span { margin-inline: 5px; }
.ports-state { grid-area: status; font-size: 12px; }
.ports-rule-actions { grid-area: actions; justify-self: end; flex-wrap: nowrap; gap: 4px; }
.ports-result { text-align: end; }
@media (max-width: 580px) {
	.ports-rule-line {
		grid-template-columns: minmax(0, 1fr) max-content;
		grid-template-areas: "enable status" "endpoints actions";
	}
	.ports-state { justify-self: end; }
}
.ports-form { display: grid; gap: 12px; }
.ports-fields { align-items: flex-end; }
.ports-fields label { display: grid; gap: 4px; font-size: 12px; }
.ports-fields label:first-child { flex: 1; }
.ports-fields input {
	background: var(--nt-bg);
	color: var(--nt-fg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	padding: 6px 8px;
	width: 100%;
}
.ports-fields input[type="number"] { width: 7em; }
.btn {
	display: inline-grid;
	place-items: center;
	width: 30px;
	height: 30px;
	padding: 0;
	border: 0;
	border-radius: 4px;
	background: transparent;
	color: var(--nt-fg);
	cursor: pointer;
}
.btn svg {
	width: 16px;
	height: 16px;
	fill: none;
	stroke: currentColor;
	stroke-width: 1.8;
	stroke-linecap: round;
	stroke-linejoin: round;
}
.btn-primary { background: var(--nt-accent); color: var(--nt-accent-fg); }
.btn:not(.btn-primary, :disabled):hover { background: var(--nt-tab-hover); }
.btn-remove:not(:disabled):hover { color: var(--nt-danger); }
.btn-primary:not(:disabled):hover { box-shadow: inset 0 0 0 1px currentColor; }
.btn:focus-visible { outline: 2px solid var(--nt-accent); outline-offset: 2px; }
.btn:disabled { opacity: 0.5; cursor: default; }
</style>
