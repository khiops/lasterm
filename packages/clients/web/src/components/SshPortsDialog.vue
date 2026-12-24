<template>
	<Teleport to="body">
		<DialogFrame
			ref="frame"
			class="ports-dialog"
			role="dialog"
			aria-modal="true"
			:title="text(copyMessages.title, { host: hostLabel })"
			:close-label="text(copyMessages.close)"
			:layer="9000"
			:width="660"
			@close="emit('close')"
			@backdrop="emit('close')"
			@keydown.stop="onKeydown"
		>
			<div class="ports-content">
				<p class="text-soft">
					{{ text(copyMessages.description) }}
				</p>
				<p v-if="rules.some(rule => rule.status === 'reconnect_required')" class="ports-warning text-warning" role="status">
					<span v-if="unusableJump">{{ text(copyMessages.bastion) }} </span>
					{{ text(copyMessages.authorize, { action: connectionLabel }) }}
				</p>
				<p v-if="loading" role="status" class="text-soft">{{ text(copyMessages.loading) }}</p>
				<p v-else-if="rules.length === 0" class="text-soft">{{ text(copyMessages.empty) }}</p>
				<ul v-else class="ports-list">
					<li v-for="rule in rules" :key="rule.id" class="ports-rule">
						<div class="ports-rule-line">
							<label class="ports-enable app-check">
								<input type="checkbox" :checked="rule.enabled" :disabled="busy"
									:title="text(copyMessages.enable, { port: rule.local_port })" :aria-label="text(copyMessages.enable, { port: rule.local_port })"
									@change="toggle(rule, $event)" />
							</label>
							<div class="ports-endpoints">
								<code>127.0.0.1:{{ rule.local_port }}</code>
								<span class="text-soft">{{ text(copyMessages.to) }}</span>
								<code>{{ endpoint(rule) }}</code>
							</div>
							<span class="ports-state" :class="statusKinds[rule.status] ?? 'text-soft'" :data-status="rule.status">{{ text(statuses[rule.status]) }}</span>
							<div class="ports-rule-actions">
								<AppButton icon :label="text(copyMessages.copyAddress)"
									:disabled="busy || rule.status !== 'listening'" @click="copy(rule)">
									<svg class="ports-icon" viewBox="0 0 24 24" aria-hidden="true">
										<rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 4H6a2 2 0 0 0-2 2v10" />
									</svg>
								</AppButton>
								<AppButton icon :label="text(copyMessages.test)"
									:disabled="busy || rule.status === 'reconnect_required'" @click="test(rule)">
									<svg class="ports-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4" /></svg>
								</AppButton>
								<AppButton icon :label="text(copyMessages.edit)" :disabled="busy" @click="edit(rule)">
									<AppIcon name="write" />
								</AppButton>
								<AppButton icon :label="text(copyMessages.remove)" :disabled="busy" @click="remove(rule)">
									<AppIcon name="trash" />
								</AppButton>
							</div>
						</div>
						<p v-if="results[rule.id]" class="ports-result"
							:class="results[rule.id]!.result === 'connected' ? 'text-success' : 'text-error'" role="status">{{ resultLabel(results[rule.id]!) }}</p>
					</li>
				</ul>
				<form v-if="draft" id="ssh-port-form" class="ports-fields" @submit.prevent="save">
					<label>{{ text(copyMessages.remoteAddress) }}
						<input ref="remoteAddress" v-model="draft.remoteHost" class="app-field" required maxlength="254" />
					</label>
					<label>{{ text(copyMessages.remotePort) }}
						<input v-model="draft.remotePort" class="app-field" required type="number" min="1" max="65535"
							@input="remotePortChanged($event)" />
					</label>
					<label>{{ text(copyMessages.localPort) }}
						<input v-model="draft.localPort" class="app-field" required type="number" min="1" max="65535"
							@input="draft.followsRemote = false" />
					</label>
				</form>
			</div>
			<template #buttons>
				<p v-if="errorText" class="ports-warning ports-error text-error" role="alert">{{ errorText }}</p>
				<template v-if="draft">
					<AppButton key="cancel" size="large" @click="draft = null">{{ text(copyMessages.cancel) }}</AppButton>
					<AppButton key="save" size="large" kind="main" type="submit" form="ssh-port-form" :disabled="busy">
						{{ text(copyMessages.save) }}
					</AppButton>
				</template>
				<template v-else>
					<AppButton key="close" size="large" @click="emit('close')">{{ text(copyMessages.close) }}</AppButton>
					<AppButton key="add" size="large" class="ports-add" :disabled="busy" @click="add">
						<AppIcon name="plus" />{{ text(copyMessages.add) }}
					</AppButton>
				</template>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import type { SshPortInput, SshPortStatus, SshPortTestResult, SshPortView } from "@lasterm/shared";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { giveLostKeyboardBack, useModalFocus } from "../composables/useModalFocus.js";
import { hostContextMessages } from "../i18n/host-context-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { sshPortsMessages as copyMessages } from "../i18n/ssh-ports-messages.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { topModalDialog } from "../utils/focusable.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { type RuntimeDiagnostic, runtimeDiagnostic, runtimeErrorText, runtimeException } from "../utils/runtime-error.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import DialogFrame from "./DialogFrame.vue";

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

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => frame.value?.card ?? null);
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
// A draft cancelled or saved takes its buttons with it: on to the next port, once one can be
// added, unless the keyboard has gone elsewhere.
let draftEnded = false;
watch(draft, (now) => (draftEnded = now === null), { flush: "sync" });
watch([draft, busy], () => {
	if (!draftEnded || busy.value) return;
	draftEnded = false;
	if (topModalDialog() !== root.value || root.value?.contains(document.activeElement)) return;
	root.value?.querySelector<HTMLElement>(".ports-add")?.focus();
}, { flush: "post" });
let disposed = false;
let refreshTimer: ReturnType<typeof setTimeout>;
let revision = 0;
let readSequence = 0;
const { onKeydown } = useModalFocus({
	open: () => true,
	root,
	inertRoot: () => root.value?.parentElement ?? null,
	initial: () => root.value?.querySelector<HTMLElement>(".ports-add") ?? null,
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

/** The colour of a state that is good news, or asks for something; any other is soft. */
const statusKinds: Partial<Record<SshPortStatus, string>> = {
	reconnect_required: "text-warning",
	listening: "text-success",
	port_in_use: "text-error",
	listen_failed: "text-error",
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
	// Disabled meanwhile, it loses the keyboard.
	const had = document.activeElement;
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
		void nextTick(() => {
			if (!disposed) giveLostKeyboardBack(had);
		});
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
.ports-content {
	display: grid;
	gap: 12px;
}

p {
	margin: 0;
}

.ports-content > p,
.ports-warning,
.ports-state,
.ports-result {
	font-size: 12px;
}

.ports-list {
	list-style: none;
	margin: 0;
	padding: 0;
}

.ports-rule {
	display: grid;
	gap: 6px;
	padding: 10px 0;
	border-top: 1px solid var(--s-line);
}

.ports-rule-line {
	display: grid;
	grid-template-columns: max-content minmax(0, 1fr) 8rem max-content;
	grid-template-areas: "enable endpoints status actions";
	align-items: center;
	gap: 8px 12px;
}

.ports-enable {
	grid-area: enable;
	justify-self: start;
}

.ports-endpoints {
	grid-area: endpoints;
	overflow-wrap: anywhere;
}

.ports-endpoints span {
	margin-inline: 5px;
}

.ports-state {
	grid-area: status;
}

.ports-rule-actions {
	grid-area: actions;
	display: flex;
	justify-self: end;
	gap: 4px;
}

.ports-result {
	text-align: end;
}

@media (max-width: 580px) {
	.ports-rule-line {
		grid-template-columns: minmax(0, 1fr) max-content;
		grid-template-areas:
			"enable status"
			"endpoints endpoints"
			"actions actions";
	}

	.ports-state {
		justify-self: end;
	}
}

.ports-fields {
	display: flex;
	flex-wrap: wrap;
	align-items: flex-end;
	gap: 8px 12px;
	padding-top: 12px;
	border-top: 1px solid var(--s-line);
}

.ports-fields label {
	display: grid;
	gap: 5px;
	font-size: 12px;
}

.ports-fields label:first-child {
	flex: 1 1 14em;
}

.ports-fields input[type="number"] {
	width: 8em;
}

/* Why the last change was refused, beside the buttons, whatever the list has scrolled to. */
.ports-error {
	flex: 1 0 100%;
	max-height: 9em;
	overflow: auto;
	overflow-wrap: anywhere;
}

.ports-icon {
	width: 14px;
	height: 14px;
	fill: none;
	stroke: currentColor;
	stroke-width: 2;
	stroke-linecap: round;
	stroke-linejoin: round;
}
</style>
