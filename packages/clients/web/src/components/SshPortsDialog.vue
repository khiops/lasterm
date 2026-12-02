<template>
	<Teleport to="body">
		<div class="ports-overlay" @click.self="emit('close')">
			<section ref="root" class="ports-dialog" role="dialog" aria-modal="true"
				aria-labelledby="ssh-ports-title" @keydown="onKeydown">
				<h2 id="ssh-ports-title">SSH Ports · {{ hostLabel }}</h2>
				<p class="ports-description">
					Enabled ports can be used by processes on the computer running this hub.
				</p>
				<p v-if="rules.some(rule => rule.status === 'reconnect_required')" class="ports-warning" role="status">
					<span v-if="unusableJump">Choose a working SSH bastion for this host first. </span>
					Use {{ connectionAction }} on this host to authorize forwarding on its saved SSH route.
				</p>
				<p v-if="error" class="ports-warning" role="alert">{{ error }}</p>
				<p v-if="loading" role="status">Loading saved ports…</p>
				<p v-else-if="rules.length === 0" class="ports-description">No saved SSH ports for this host.</p>
				<ul v-else class="ports-list">
					<li v-for="rule in rules" :key="rule.id" class="ports-rule">
						<div class="ports-rule-line">
							<label class="ports-enable">
								<input type="checkbox" :checked="rule.enabled" :disabled="busy"
									:aria-label="`Enable local port ${rule.local_port}`"
									@change="toggle(rule, $event)" />
								Enabled
							</label>
							<code>127.0.0.1:{{ rule.local_port }}</code>
							<span class="ports-description">to</span>
							<code>{{ endpoint(rule) }}</code>
							<span class="ports-state" :data-status="rule.status">{{ statuses[rule.status] }}</span>
						</div>
						<div class="ports-actions">
							<button type="button" class="btn btn-secondary" :disabled="busy || rule.status !== 'listening'"
								@click="copy(rule)">Copy local address</button>
							<button type="button" class="btn btn-secondary" :disabled="busy || rule.status === 'reconnect_required'"
								@click="test(rule)">Test connection</button>
							<button type="button" class="btn btn-secondary" :disabled="busy" @click="edit(rule)">Edit</button>
							<button type="button" class="btn btn-secondary" :disabled="busy" @click="remove(rule)">Remove</button>
						</div>
						<p v-if="results[rule.id]" class="ports-result" role="status">{{ resultLabel(results[rule.id]!) }}</p>
					</li>
				</ul>
				<form v-if="draft" class="ports-form" @submit.prevent="save">
					<div class="ports-fields">
						<label>Remote address
							<input v-model="draft.remoteHost" required maxlength="254" />
						</label>
						<label>Remote port
							<input v-model="draft.remotePort" required type="number" min="1" max="65535"
								@input="remotePortChanged($event)" />
						</label>
						<label>Local port
							<input v-model="draft.localPort" required type="number" min="1" max="65535"
								@input="draft.followsRemote = false" />
						</label>
					</div>
					<div class="ports-actions">
						<button class="btn btn-primary" type="submit" :disabled="busy">Save port</button>
						<button class="btn btn-secondary" type="button" @click="draft = null">Cancel</button>
					</div>
				</form>
				<footer class="ports-footer">
					<button class="btn btn-primary" type="button" :disabled="busy || Boolean(draft)" @click="add">Add port</button>
					<button class="btn btn-secondary" type="button" @click="emit('close')">Close</button>
				</footer>
			</section>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import type { SshPortInput, SshPortStatus, SshPortTestResult, SshPortView } from "@lasterm/shared";
import { onMounted, onUnmounted, ref } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { useAuthStore } from "../stores/auth.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";

const props = defineProps<{
	hostId: string;
	hostLabel: string;
	connectionAction: "Connect" | "Reconnect";
	unusableJump: boolean;
}>();
const emit = defineEmits<{ close: [] }>();
const auth = useAuthStore();
const root = ref<HTMLElement | null>(null);
const rules = ref<SshPortView[]>([]);
const results = ref<Record<string, SshPortTestResult>>({});
const loading = ref(true);
const busy = ref(false);
const error = ref("");
const draft = ref<{
	id?: string;
	remoteHost: string;
	remotePort: string | number;
	localPort: string | number;
	followsRemote: boolean;
} | null>(null);
let disposed = false;
let refreshTimer: ReturnType<typeof setTimeout>;
let revision = 0;
let readSequence = 0;
const { onKeydown } = useModalFocus({ open: () => true, root, close: () => emit("close") });

const statuses: Record<SshPortStatus, string> = {
	disabled: "Disabled",
	waiting: "Waiting for SSH",
	reconnect_required: "Reconnect required",
	starting: "Starting…",
	listening: "Listening",
	port_in_use: "Local port already in use",
	listen_failed: "Could not open the local port",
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
	const body: { error?: { message?: string } } = await response.json().catch(() => ({}));
	throw new Error(body.error?.message ?? "Could not update SSH ports.");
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
		for (const rule of rules.value) {
			const next = rows.find((row) => row.id === rule.id);
			if (!next || next.remote_host !== rule.remote_host || next.remote_port !== rule.remote_port ||
				next.local_port !== rule.local_port || next.status === "reconnect_required") {
				delete results.value[rule.id];
			}
		}
		rules.value = rows;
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
	error.value = reason instanceof Error ? reason.message : "Could not update SSH ports.";
}

async function act(action: () => Promise<void>): Promise<void> {
	if (busy.value) return;
	busy.value = true;
	error.value = "";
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
	void act(async () => { await check(await request(`/${rule.id}`, "PATCH", { enabled })); });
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
			await check(await request(`/${entry.id}`, "PATCH", input));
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
		delete results.value[rule.id];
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
	const at = new Date(result.checked_at).toLocaleTimeString();
	if (result.result === "connected") return `TCP connection succeeded at ${at}`;
	if (result.result === "unavailable") return `SSH unavailable at ${at}`;
	const descriptions = {
		forwarding_denied: "SSH server denied forwarding",
		destination_failed: "Destination connection failed",
		timeout: "Connection attempt timed out",
		busy: "SSH is busy. Try again.",
		other: "TCP connection failed",
		stale: "Rule changed",
		reconnect_required: "Reconnect required",
	};
	return `${descriptions[result.diagnostic ?? "other"]} · ${at}`;
}

async function copy(rule: SshPortView): Promise<void> {
	try {
		await navigator.clipboard.writeText(`127.0.0.1:${rule.local_port}`);
	} catch {
		error.value = "Could not copy the local address.";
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
.ports-rule-line, .ports-actions, .ports-footer, .ports-fields, .ports-enable {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
}
.ports-rule-line code { overflow-wrap: anywhere; }
.ports-state { font-size: 12px; margin-inline-start: auto; }
.ports-footer { justify-content: flex-end; }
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
</style>
