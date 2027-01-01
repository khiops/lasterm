<template>
	<section ref="rootEl" class="remote-access surface-card" tabindex="-1" :aria-labelledby="titleId">
		<h3 :id="titleId" class="section-title">{{ text(copy.title) }}</h3>
		<p v-if="readError !== null" class="remote-error text-error" role="alert">
			{{ text(copy.readFailed, { detail: readError }) }}
		</p>
		<p v-else-if="access === null" class="note">{{ text(copy.loading) }}</p>

		<p v-if="access !== null" class="remote-state" role="status" :data-state="access.state">
			<AppIcon v-if="access.state === 'open'" name="check" class="text-success" />
			<span :class="{ 'text-error': access.state === 'blocked' }">{{ stateText }}</span>
		</p>

		<form v-if="access !== null && draft !== null" class="remote-form" novalidate @submit.prevent="submit">
			<p class="note">{{ text(copy.way) }}</p>
			<p class="note">{{ text(copy.trustAdvice) }}</p>

			<div class="remote-field">
				<label :for="`${titleId}-port`">{{ text(copy.port) }}</label>
				<input
					:id="`${titleId}-port`"
					v-model="draft.port"
					class="app-field remote-port"
					data-control="port"
					inputmode="numeric"
					:readonly="saving"
					autocomplete="off"
					:aria-invalid="failure?.kind === 'port' || undefined"
					:aria-describedby="`${titleId}-port-note`"
					@input="failure = null"
				/>
				<div :id="`${titleId}-port-note`">
					<p v-if="failure?.kind === 'port'" class="remote-error text-error" role="alert">
						{{ text(copy.portRefused, { detail: failure.detail }) }}
					</p>
					<p v-if="access.address !== null && String(typedPort) !== String(access.port)" class="note">
						{{ text(copy.portChanged, { port: access.port }) }}
					</p>
				</div>
			</div>

			<div class="remote-field">
				<span>{{ text(copy.withTailscale) }}</span>
				<div v-if="isPort" class="remote-copied">
					<code>{{ tailscaleCommand }}</code>
					<CopyButton :text="tailscaleCommand" :label="text(copy.copyCommand)" />
				</div>
				<p class="note">
					{{ text(copy.tailscaleHelp) }}
					<a :href="EXTERNAL_LINKS.tailscaleServe" target="_blank" rel="noopener noreferrer">{{
						text(copy.tailscaleLink)
					}}</a>
				</p>
			</div>

			<div class="remote-field">
				<span>{{ text(copy.withProxy) }}</span>
				<div v-if="isPort" class="remote-copied">
					<code>{{ localAddress }}</code>
					<CopyButton :text="localAddress" :label="text(copy.copyLocalAddress)" />
				</div>
				<p class="note">{{ text(copy.proxyHelp) }}</p>
			</div>

			<div class="remote-field">
				<label :for="`${titleId}-address`">{{ text(copy.address) }}</label>
				<input
					:id="`${titleId}-address`"
					v-model="draft.address"
					class="app-field"
					data-control="address"
					inputmode="url"
					:readonly="saving"
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					placeholder="https://"
					:aria-invalid="failure?.kind === 'address' || undefined"
					:aria-describedby="`${titleId}-address-note`"
					@input="failure = null"
				/>
				<div :id="`${titleId}-address-note`">
					<p v-if="failure?.kind === 'address'" class="remote-error text-error" role="alert">
						{{ text(copy.addressRefused, { detail: failure.detail }) }}
					</p>
					<p v-if="paired && addressChanged" class="note">{{ text(copy.addressChanged) }}</p>
				</div>
			</div>

			<p v-if="generalFailure !== null" class="remote-error text-error" role="alert">{{ generalFailure }}</p>
			<div class="remote-actions">
				<AppButton type="submit" kind="main" data-control="save" :aria-disabled="saving || undefined">
					{{ text(access.state === "off" ? copy.turnOn : copy.save) }}
				</AppButton>
				<AppButton kind="quiet" data-control="cancel" :aria-disabled="saving || undefined" @click="closeForm">
					{{ text(copy.cancel) }}
				</AppButton>
			</div>
		</form>

		<template v-else-if="access !== null">
			<p v-if="access.address !== null && access.state !== 'off'" class="remote-address">
				<code>{{ access.address }}</code>
			</p>
			<p v-if="access.state === 'blocked'" class="note">{{ whatToDo }}</p>

			<p v-if="!access.may_change" class="note">{{ text(copy.changedOnComputer) }}</p>
			<template v-else>
				<template v-if="access.state === 'off'">
					<p class="note">{{ text(copy.what) }}</p>
					<p v-if="access.address !== null" class="note">{{ text(copy.takePortOut, { port: access.port }) }}</p>
					<p class="remote-risk">{{ text(copy.risk) }}</p>
				</template>
				<p v-if="generalFailure !== null" class="remote-error text-error" role="alert">{{ generalFailure }}</p>
				<div class="remote-actions">
					<AppButton v-if="access.state === 'off'" kind="main" data-control="turn-on" @click="openForm">
						{{ text(copy.turnOnAsk) }}
					</AppButton>
					<template v-else>
						<CopyButton v-if="access.address !== null && access.state === 'open'" :text="access.address" :label="text(copy.copyAddress)" />
						<AppButton data-control="change" :aria-disabled="saving || undefined" @click="openForm">
							{{ text(copy.change) }}
						</AppButton>
						<AppButton data-control="turn-off" :aria-disabled="saving || undefined" @click="turnOff">
							{{ text(copy.turnOff) }}
						</AppButton>
					</template>
				</div>
			</template>
		</template>
	</section>
</template>

<script setup lang="ts">
/**
 * Settings › Devices, "Remote access" (#96): turning it on, changing it and turning it off, and the
 * state the hub answers. The page that holds it reads the access, with its list.
 */
import { computed, nextTick, ref, useId } from "vue";
import type {
	RemoteAccess,
	RemoteAccessFailure,
	RemoteAccessUpdate,
} from "../../composables/useRemoteAccess.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { remoteAccessMessages as copy } from "../../i18n/remote-access-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { EXTERNAL_LINKS } from "../../utils/external-links.js";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";
import CopyButton from "../CopyButton.vue";

const props = defineProps<{
	access: RemoteAccess | null;
	readError: string | null;
	/** A browser is paired, or may be: the list is not read yet. A change of address concerns it. */
	paired: boolean;
	save: (update: RemoteAccessUpdate) => Promise<RemoteAccessFailure | null>;
}>();

const language = useDisplayLanguageStore();
const titleId = `remote-access-${useId()}`;
const rootEl = ref<HTMLElement | null>(null);

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, value, parameters);
}

const stateText = computed(() => {
	const { access } = props;
	if (access === null) return "";
	if (access.state === "off") return text(copy.off);
	if (access.state === "open")
		return access.may_change ? text(copy.openOnPort, { port: access.port }) : text(copy.open);
	return access.reason?.code === "INVALID_SETTING"
		? text(copy.blockedSetting, { setting: access.reason.field, detail: access.reason.message })
		: text(copy.blockedPort, { port: access.port, detail: access.reason?.message ?? "" });
});
const whatToDo = computed(() => {
	const reason = props.access?.reason;
	if (reason?.code !== "INVALID_SETTING") return text(copy.blockedPortHelp, { change: text(copy.change) });
	return reason.field === "access"
		? text(copy.blockedFileHelp)
		: text(copy.blockedSettingHelp, { change: text(copy.change) });
});

// ─── The form ────────────────────────────────────────────────────────────────

/** What the person types; null while the form is closed. */
const draft = ref<{ port: string; address: string } | null>(null);
const port = computed(() => draft.value?.port.trim() ?? "");
/** The number typed, written as a number is; anything else as typed. */
const typedPort = computed(() => (/^\d+$/.test(port.value) ? Number(port.value) : port.value));
/** What is typed is a port: nothing else goes in a command to copy. */
const isPort = computed(
	() => typeof typedPort.value === "number" && typedPort.value >= 1 && typedPort.value <= 65535,
);
const tailscaleCommand = computed(() => `tailscale serve --bg ${typedPort.value}`);
const localAddress = computed(() => `http://127.0.0.1:${typedPort.value}`);
const addressChanged = computed(() => {
	const kept = props.access?.address ?? null;
	return kept !== null && draft.value !== null && originOf(draft.value.address) !== originOf(kept);
});

/** An address as browsers write it, or as it was typed when it is none. */
function originOf(typed: string): string {
	const address = typed.trim();
	return URL.canParse(address) ? new URL(address).origin : address;
}

const failure = ref<RemoteAccessFailure | null>(null);
/** What is said beside the buttons, and not at a field. */
const generalFailure = computed(() => {
	switch (failure.value?.kind) {
		case "file":
			return text(copy.fileDamaged);
		case "failed":
			return text(copy.saveFailed, { detail: failure.value.detail });
		case "unconfirmed":
			return text(copy.unconfirmed, { detail: failure.value.detail });
		default:
			return null;
	}
});

async function focusControl(...names: string[]): Promise<void> {
	await nextTick();
	const control = names
		.map((name) => rootEl.value?.querySelector<HTMLElement>(`[data-control="${name}"]`))
		.find((one) => one != null);
	(control ?? rootEl.value)?.focus();
}

function openForm(): void {
	if (saving.value || props.access === null) return;
	failure.value = null;
	draft.value = { port: String(props.access.port), address: props.access.address ?? "" };
	void focusControl("port");
}

function closeForm(): void {
	if (saving.value) return;
	hideForm();
	void focusControl("change", "turn-on");
}

function hideForm(): void {
	failure.value = null;
	draft.value = null;
}

/** The buttons then do nothing, but keep the keyboard, which a disabled one loses. */
const saving = ref(false);

/** True once the change is made. `holdsKeyboard` says whether the person is still here. */
async function send(update: RemoteAccessUpdate): Promise<{ made: boolean; holdsKeyboard: boolean }> {
	failure.value = null;
	saving.value = true;
	failure.value = await props.save(update);
	saving.value = false;
	const active = document.activeElement;
	return {
		made: failure.value === null,
		// On nothing in particular counts too: Safari does not focus the button clicked.
		holdsKeyboard:
			active === null || active === document.body || rootEl.value?.contains(active) === true,
	};
}

async function submit(): Promise<void> {
	if (saving.value || draft.value === null) return;
	const { made, holdsKeyboard } = await send({
		enabled: true,
		address: draft.value.address.trim(),
		// Anything else is sent as typed: the hub says what is wrong with it.
		port: typedPort.value,
	});
	const refused = failure.value?.kind;
	if (made) hideForm();
	// Elsewhere by then, in the dialog that gives a code for one: the keyboard stays there.
	if (!holdsKeyboard) return;
	if (made) void focusControl("change", "turn-on");
	else if (refused === "port" || refused === "address") void focusControl(refused);
}

async function turnOff(): Promise<void> {
	if (saving.value) return;
	const { made, holdsKeyboard } = await send({ enabled: false });
	if (made && holdsKeyboard) void focusControl("turn-on");
}
</script>

<style scoped>
.remote-access {
	color: var(--s-text);
	font-size: 12px;
	line-height: 1.45;
}

.section-title {
	margin: 0;
	font-size: 13px;
	font-weight: 600;
}

.note,
.remote-error,
.remote-risk,
.remote-state,
.remote-address {
	max-width: 66ch;
	margin: 6px 0 0;
	overflow-wrap: anywhere;
}

.note {
	color: var(--s-soft);
}

.note a {
	color: inherit;
	text-decoration: underline;
}

.remote-state {
	display: flex;
	align-items: center;
	gap: 6px;
}

.remote-address code {
	font-size: 13px;
	user-select: text;
}

.remote-field {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 4px;
	margin-top: 14px;
}

.remote-field > label,
.remote-field > span {
	font-weight: 500;
}

.remote-field .note,
.remote-field .remote-error {
	margin-top: 2px;
}

.remote-field > .app-field {
	width: 100%;
	max-width: 380px;
}

.remote-field > .remote-port {
	width: 110px;
}

.remote-copied {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	max-width: 100%;
}

.remote-copied code {
	min-width: 0;
	overflow-wrap: anywhere;
	user-select: text;
}

.remote-actions {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	margin-top: 12px;
}

.remote-access .app-button[aria-disabled="true"] {
	color: var(--s-disabled);
	cursor: default;
}
</style>
