<template>
	<div class="devices-page">
		<RemoteAccessSection
			:access="access"
			:read-error="accessError"
			:paired="devices?.some((device) => device.id !== DESKTOP) ?? false"
			:save="saveAccess"
		/>
		<section ref="rootEl" class="devices-category surface-card" tabindex="-1" :aria-labelledby="titleId">
			<div class="devices-head">
				<h3 :id="titleId" class="section-title">{{ text(settingsCategoryMessages.devices) }}</h3>
				<AppButton data-control="pair" @click="emit('pairDevice')">{{ text(appMessages.pairDevice) }}</AppButton>
			</div>
			<p class="note">{{ text(copy.help) }}</p>

			<p v-if="readError !== null" class="devices-error text-error" role="alert">
				{{ text(copy.readFailed, { detail: readError }) }}
			</p>
			<p v-else-if="devices === null" class="note">{{ text(copy.loading) }}</p>

			<template v-if="devices !== null">
				<div class="devices-bar" data-device="">
					<span class="note" role="status">{{ statusText }}</span>
					<template v-if="ticked.length > 0">
						<AppButton
							data-control="disconnect"
							:disabled="!ticked.some((device) => device.windows > 0)"
							:aria-disabled="acting || undefined"
							@click="disconnect(ticked)"
						>
							{{ text(copy.disconnect) }}
						</AppButton>
						<AppButton
							v-if="!ticked.some((device) => device.id === DESKTOP)"
							kind="danger"
							data-control="remove"
							:aria-disabled="acting || undefined"
							@click="askRemoval(ticked)"
						>
							{{ text(copy.remove) }}
						</AppButton>
						<AppButton kind="quiet" data-control="untick" @click="untickAll">{{ text(copy.untickAll) }}</AppButton>
					</template>
					<AppButton
						v-else-if="others.length > 0"
						data-control="disconnect-others"
						:aria-disabled="acting || undefined"
						@click="disconnect(others)"
					>
						{{ text(copy.disconnectOthers) }}
					</AppButton>
				</div>

				<template v-for="group in groups" :key="group.id">
					<h4 v-if="group.id === 'away'" :id="`${titleId}-away`" class="devices-group">
						{{ text(copy.notConnected) }}
					</h4>
					<ul class="devices" :aria-labelledby="group.id === 'away' ? `${titleId}-away` : titleId">
						<li v-for="device in group.devices" :key="device.id" :data-device="device.id">
							<label v-if="isChoosable(device)" class="app-check">
								<input
									type="checkbox"
									data-control="tick"
									:aria-label="text(copy.tick, { name: device.name })"
									:checked="tickedIds.has(device.id)"
									@change="tick(device.id, ($event.target as HTMLInputElement).checked)"
								/>
							</label>
							<span v-else class="devices-no-tick" />
							<div class="device-text">
								<b>{{ device.name }}</b>
								<span v-if="device.current" class="device-current">{{ text(copy.thisWindow) }}</span>
								<p class="note">{{ whenText(device) }}</p>
								<p v-if="device.id !== DESKTOP" class="note" data-part="pairing">{{ pairingText(device) }}</p>
								<p v-if="errors[device.id] !== undefined" class="devices-error text-error" role="alert">
									{{ errors[device.id] }}
								</p>
							</div>
							<div v-if="isChoosable(device)" class="device-actions">
								<AppButton
									v-if="device.windows > 0"
									kind="quiet"
									size="small"
									data-control="disconnect"
									:label="text(copy.disconnectNamed, { name: device.name })"
									:aria-disabled="acting || undefined"
									@click="disconnect([device])"
								>
									{{ text(copy.disconnect) }}
								</AppButton>
								<AppButton
									v-if="device.id !== DESKTOP"
									kind="quiet"
									size="small"
									data-control="remove"
									:label="text(copy.removeNamed, { name: device.name })"
									:aria-disabled="acting || undefined"
									@click="askRemoval([device])"
								>
									{{ text(copy.remove) }}
								</AppButton>
							</div>
						</li>
					</ul>
				</template>
			</template>

			<ConfirmDialog
				:visible="removing.length > 0"
				:title="removalTitle"
				:message="removalHelp"
				:confirm-label="text(copy.remove)"
				@confirm="confirmRemoval"
				@cancel="removing = []"
			/>
		</section>
	</div>
</template>

<script setup lang="ts">
/**
 * Settings › Devices (#96): who is connected to this Lasterm, and who can come back. The hub holds
 * the list; the page reads it again every 5 s while it is shown and its window is connected, and
 * after each action. One request per device, as the routes take them.
 */
import { computed, nextTick, onUnmounted, ref, shallowRef, useId, watch } from "vue";
import {
	type RemoteAccessFailure,
	type RemoteAccessUpdate,
	useRemoteAccess,
} from "../../../composables/useRemoteAccess.js";
import { appMessages } from "../../../i18n/app-messages.js";
import { devicesMessages as copy } from "../../../i18n/devices-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../../../i18n/messages.js";
import { settingsCategoryMessages } from "../../../i18n/settings-navigation-messages.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useSessionStore } from "../../../stores/session.js";
import { askHub } from "../../../utils/ask-hub.js";
import { isFocusable } from "../../../utils/focusable.js";
import { hubRefusal } from "../../../utils/hub-answer.js";
import { runtimeDiagnostic } from "../../../utils/runtime-error.js";
import AppButton from "../../AppButton.vue";
import ConfirmDialog from "../../ConfirmDialog.vue";
import RemoteAccessSection from "../RemoteAccessSection.vue";

/** `pairDevice`: the dialog that gives a code is the window's own. */
const emit = defineEmits<{ pairDevice: [] }>();

/** A credential, as `GET /api/auth/tokens` gives it (PROTOCOL.md). */
interface Credential {
	id: string;
	label: string;
	created_at: string;
	expires_at: string | null;
	revoked_at: string | null;
	swept_at: string | null;
	last_used_at: string | null;
	windows: number;
	connected_since: string | null;
	current: boolean;
	/** The box "Trust this device" was ticked when it paired. */
	trusted: boolean;
}
type Device = Credential & { name: string };

/** The credential the desktop application holds: the hub's own, which cannot be removed. */
const DESKTOP = "primary";
const READ_EVERY_MS = 5_000;

const session = useSessionStore();
const language = useDisplayLanguageStore();
const titleId = `devices-${useId()}`;
const rootEl = ref<HTMLElement | null>(null);

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, value, parameters);
}

function counted(one: LocalizedMessage, other: LocalizedMessage, count: number): string {
	return text(isSingular(language.locale, count) ? one : other, {
		count: formatCount(language.formatLocale, count),
	});
}

function request<T>(
	path: string,
	method: string,
	take: (response: Response) => T | Promise<T>,
	giveUp?: AbortController,
): Promise<T> {
	return askHub(`/api/auth/tokens${path}`, method, take, giveUp === undefined ? {} : { giveUp });
}

// ─── The remote access ───────────────────────────────────────────────────────

const {
	access,
	readError: accessError,
	read: readAccess,
	giveUpReading: giveUpReadingAccess,
	save: changeAccess,
} = useRemoteAccess();

async function saveAccess(update: RemoteAccessUpdate): Promise<RemoteAccessFailure | null> {
	const failure = await changeAccess(update);
	// Without an answer, only a reading tells what the hub did.
	if (session.authenticated && !left) void readAccess();
	return failure;
}

// ─── The list ────────────────────────────────────────────────────────────────

/** Null until the hub gave it. */
const credentials = shallowRef<Credential[] | null>(null);
const readError = ref<string | null>(null);
/** The reading under way: one at most, and the only one whose answer is shown. */
let reading: AbortController | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
/** The page was left: an action still ends, and nothing more is read. */
let left = false;

/** Connected, or a paired browser that can still come back. */
function isListed(credential: Credential): boolean {
	if (credential.windows > 0) return true;
	if (credential.id === DESKTOP) return false;
	return (
		credential.revoked_at === null &&
		credential.swept_at === null &&
		(credential.expires_at === null || Date.parse(credential.expires_at) > Date.now())
	);
}

function nameOf({ id, label }: Credential): string {
	if (id === DESKTOP) return text(copy.desktop);
	if (label.trim() === "") return text(copy.unnamed);
	// The label the hub gives a pairing that came without a name.
	const address = /^Paired from (.+)$/.exec(label)?.[1];
	return address === undefined ? label : text(copy.pairedFrom, { address });
}

const devices = computed<Device[] | null>(
	() =>
		credentials.value?.filter(isListed).map((one) => Object.assign({ ...one }, { name: nameOf(one) })) ??
		null,
);
const connected = computed(() => devices.value?.filter((device) => device.windows > 0) ?? []);
const others = computed(() => connected.value.filter(isChoosable));

/**
 * What this page may disconnect or remove: not itself, nor the desktop application from a page of
 * the remote access, where the hub refuses it. Until the hub said which this page is, neither.
 */
function isChoosable(device: Device): boolean {
	return !device.current && (device.id !== DESKTOP || access.value?.may_change === true);
}

const groups = computed(() =>
	[
		{ id: "here", devices: connected.value },
		{ id: "away", devices: devices.value?.filter((device) => device.windows === 0) ?? [] },
	].filter((group) => group.devices.length > 0),
);

async function read(): Promise<void> {
	if (reading !== null) return;
	const mine = new AbortController();
	reading = mine;
	let list: Credential[] | null = null;
	let failure: string | null = null;
	try {
		await request(
			"",
			"GET",
			async (response) => {
				if (response.ok) list = ((await response.json()) as { tokens: Credential[] }).tokens;
				else failure = (await hubRefusal(response)).message;
			},
			mine,
		);
	} catch (error) {
		failure = runtimeDiagnostic(error).detail ?? "";
	}
	// Given up since: an action has changed what it would show, or the page is not shown any more.
	if (reading !== mine) return;
	reading = null;
	readError.value = failure;
	if (list !== null) await show(list);
}

function giveUpReading(): void {
	reading?.abort();
	reading = null;
}

/** What the hub says now, whatever a reading asked for earlier would have said. */
function readAgain(): void {
	giveUpReading();
	if (session.authenticated && !left) void read();
}

watch(
	() => session.authenticated,
	(isConnected) => {
		clearInterval(timer);
		giveUpReading();
		giveUpReadingAccess();
		if (!isConnected) return;
		const readAll = () => {
			void read();
			void readAccess();
		};
		readAll();
		timer = setInterval(readAll, READ_EVERY_MS);
	},
	{ immediate: true },
);
onUnmounted(() => {
	left = true;
	clearInterval(timer);
	giveUpReading();
	giveUpReadingAccess();
});

/** Show a new list, without what was ticked or refused on the rows that are gone. */
function show(list: Credential[]): Promise<void> {
	return keepingKeyboard(() => {
		credentials.value = list;
		const listed = new Set(devices.value?.map((device) => device.id));
		tickedIds.value = new Set([...tickedIds.value].filter((id) => listed.has(id)));
		errors.value = Object.fromEntries(Object.entries(errors.value).filter(([id]) => listed.has(id)));
	});
}

/**
 * Rows move and go, and their buttons with them, which leaves the keyboard nowhere: it goes back to
 * the same control of the same device, or, that one gone, to the page itself, where the next key
 * acts on nothing.
 */
async function keepingKeyboard(change: () => void): Promise<void> {
	const held = document.activeElement;
	const had = held instanceof HTMLElement && rootEl.value?.contains(held) === true ? held : null;
	const row = had?.closest<HTMLElement>("[data-device]")?.dataset.device;
	const control = had?.dataset.control;
	change();
	await nextTick();
	const active = document.activeElement;
	if (had === null || (active !== null && active !== document.body && isFocusable(active as HTMLElement)))
		return;
	const same = [...(rootEl.value?.querySelectorAll<HTMLElement>("[data-control]") ?? [])].find(
		(el) =>
			el.dataset.control === control && el.closest<HTMLElement>("[data-device]")?.dataset.device === row,
	);
	(same !== undefined && isFocusable(same) ? same : rootEl.value)?.focus({ preventScroll: true });
}

// ─── What a row says ─────────────────────────────────────────────────────────

/** The time alone today, then the day, with its time where `withTime`. */
function dateText(iso: string, withTime: boolean): string {
	const date = new Date(iso);
	const now = new Date();
	const time = { hour: "2-digit", minute: "2-digit" } as const;
	if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString(language.formatLocale, time);
	return dayText(date, withTime ? time : {});
}

function dayText(date: Date, time: Intl.DateTimeFormatOptions = {}): string {
	return date.toLocaleString(language.formatLocale, {
		...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
		day: "numeric",
		month: "long",
		...time,
	});
}

function whenText(device: Device): string {
	if (device.connected_since !== null) {
		const date = dateText(device.connected_since, true);
		return device.windows > 1
			? text(copy.connectedWindows, { date, count: formatCount(language.formatLocale, device.windows) })
			: text(copy.connectedSince, { date });
	}
	return device.last_used_at === null
		? text(copy.pairedOn, { date: dayText(new Date(device.created_at)) })
		: text(copy.lastSeen, { date: dateText(device.last_used_at, false) });
}

/** How long the pairing lasts. */
function pairingText({ trusted, expires_at }: Device): string {
	if (!trusted) return text(copy.untilRestart);
	return expires_at === null
		? text(copy.trustedUntilRemoved)
		: text(copy.trustedUntil, { date: dayText(new Date(expires_at)) });
}

// ─── Choosing several ────────────────────────────────────────────────────────

const tickedIds = ref<ReadonlySet<string>>(new Set());
const ticked = computed(() => devices.value?.filter((device) => tickedIds.value.has(device.id)) ?? []);
/** What the last action did, until the next one or a tick. */
const done = ref<string | null>(null);

const statusText = computed(() => {
	if (ticked.value.length > 0) return counted(copy.tickedOne, copy.tickedOther, ticked.value.length);
	return done.value ?? counted(copy.connectedOne, copy.connectedOther, connected.value.length);
});

function tick(id: string, on: boolean): void {
	done.value = null;
	const ids = new Set(tickedIds.value);
	if (on) ids.add(id);
	else ids.delete(id);
	tickedIds.value = ids;
}

function untickAll(): void {
	void keepingKeyboard(() => {
		tickedIds.value = new Set();
	});
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/** The buttons then do nothing, but keep the keyboard, which a disabled one loses. */
const acting = ref(false);
/** Why the hub did not do what was asked of a device, by its id. */
const errors = ref<Readonly<Record<string, string>>>({});

type Action = {
	/** Why it failed, or null. */
	send: (id: string) => Promise<string | null>;
	failed: LocalizedMessage;
	one: LocalizedMessage;
	other: LocalizedMessage;
};
/** 404 is none: the device is already gone. */
async function refusal(response: Response): Promise<string | null> {
	return response.ok || response.status === 404 ? null : (await hubRefusal(response)).message;
}
const DISCONNECT: Action = {
	send: (id) => request(`/${encodeURIComponent(id)}/disconnect`, "POST", refusal),
	failed: copy.disconnectFailed,
	one: copy.disconnectedOne,
	other: copy.disconnectedOther,
};
const REMOVE: Action = {
	send: (id) => request(`/${encodeURIComponent(id)}`, "DELETE", refusal),
	failed: copy.removeFailed,
	one: copy.removedOne,
	other: copy.removedOther,
};

/**
 * One request per device, each in its turn: one that fails keeps its row ticked with the error, and
 * stops none. The rows not chosen keep their tick and their error.
 */
async function act(action: Action, chosen: readonly Device[], targets = chosen): Promise<void> {
	if (acting.value || targets.length === 0) return;
	acting.value = true;
	done.value = null;
	const acted: string[] = [];
	const failures: Record<string, string> = {};
	const asked = new Set(chosen.map(({ id }) => id));
	const othersErrors = () => Object.entries(errors.value).filter(([id]) => !asked.has(id));
	errors.value = Object.fromEntries(othersErrors());
	for (const [index, { id, name }] of targets.entries()) {
		// The hub answered for the one before: a reading asked for earlier may show it as it was.
		if (index > 0) readAgain();
		try {
			const failure = await action.send(id);
			if (failure === null) acted.push(name);
			else failures[id] = text(action.failed, { detail: failure });
		} catch (error) {
			// Without an answer, the hub may have done it all the same.
			failures[id] = text(copy.unconfirmed, { detail: runtimeDiagnostic(error).detail ?? "" });
		}
	}
	await keepingKeyboard(() => {
		errors.value = { ...Object.fromEntries(othersErrors()), ...failures };
		tickedIds.value = new Set([
			...[...tickedIds.value].filter((id) => !asked.has(id)),
			...Object.keys(failures),
		]);
		if (acted.length > 0)
			done.value = text(isSingular(language.locale, acted.length) ? action.one : action.other, {
				names: namesText(acted),
			});
		acting.value = false;
	});
	readAgain();
}

function namesText(names: readonly string[]): string {
	return new Intl.ListFormat(language.locale).format(names);
}

function disconnect(chosen: readonly Device[]): void {
	void act(
		DISCONNECT,
		chosen,
		chosen.filter((device) => device.windows > 0),
	);
}

// ─── Removing, once confirmed ────────────────────────────────────────────────

/** The devices the question is about; none while it is not asked. */
const removing = shallowRef<readonly Device[]>([]);
const removalTitle = computed(() => {
	const [first] = removing.value;
	return removing.value.length === 1 && first !== undefined
		? text(copy.removeOneQuestion, { name: first.name })
		: text(copy.removeManyQuestion, { count: formatCount(language.formatLocale, removing.value.length) });
});
const removalHelp = computed(() =>
	removing.value.length === 1
		? text(copy.removeOneHelp)
		: text(copy.removeManyHelp, { names: namesText(removing.value.map((device) => device.name)) }),
);

function askRemoval(targets: readonly Device[]): void {
	if (!acting.value) removing.value = targets;
}

function confirmRemoval(): void {
	const targets = removing.value;
	removing.value = [];
	void act(REMOVE, targets);
}
</script>

<style scoped>
.devices-page {
	display: flex;
	flex-direction: column;
	gap: 26px;
}

.devices-category {
	color: var(--s-text);
}

.devices-head {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}

.section-title,
.devices-group {
	margin: 0;
	font-size: 13px;
	font-weight: 600;
}

.devices-group {
	margin-top: 18px;
	color: var(--s-soft);
	font-size: 12px;
}

.note {
	margin: 2px 0 0;
	font-size: 12px;
	line-height: 1.45;
	color: var(--s-soft);
}

.devices-head + .note {
	margin-top: 4px;
}

.devices-bar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	min-height: 30px;
	margin-top: 12px;
}

.devices-bar .note {
	margin: 0 4px 0 0;
	overflow-wrap: anywhere;
}

.devices-category .app-button[aria-disabled="true"] {
	color: var(--s-disabled);
	cursor: default;
}

.devices {
	margin: 6px 0 0;
	padding: 0;
	list-style: none;
}

.devices li {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px;
	padding: 9px 0;
	font-size: 12px;
}

.devices li + li {
	border-top: 1px solid var(--s-line);
}

.devices-no-tick {
	width: 16px;
}

.device-text {
	flex: 1 1 180px;
	min-width: 0;
	overflow-wrap: anywhere;
}

.device-current {
	margin-left: 8px;
	color: var(--s-soft);
}

.device-actions {
	display: flex;
	gap: 2px;
}

.devices-error {
	margin: 4px 0 0;
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}
</style>
