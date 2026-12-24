<template>
	<div class="profile-form">
		<div class="form-header">
			<h3 class="form-title">{{ t(isEdit ? 'edit' : 'new') }}</h3>
			<div class="form-header-actions">
				<AppButton @click="emit('cancel')">{{ message(language.locale, dialogActions.cancel) }}</AppButton>
				<AppButton kind="main" :disabled="saving" @click="handleSave">
					{{ t(saving ? 'saving' : 'save') }}
				</AppButton>
			</div>
		</div>

		<div v-if="errorMessage" class="form-error text-error" role="alert">
			{{ errorMessage }}
		</div>

		<!-- ── Basic Info ─────────────────────────────────────────────────── -->
		<section class="form-section">
			<h4 class="section-title">{{ t('basic') }}</h4>

			<div class="form-row">
				<label class="form-label" for="pf-name">{{ t('name') }} <span class="text-error">*</span></label>
				<input
					id="pf-name"
					v-model="form.name"
					class="app-field"
					type="text"
					maxlength="100"
					:placeholder="t('nameExample')"
					:aria-invalid="refusedField === 'name' ? true : undefined"
					autocomplete="off"
				/>
			</div>

			<div class="form-row">
				<label class="form-label" for="pf-shell">{{ t('shell') }} <span class="text-error">*</span></label>
				<input
					id="pf-shell"
					v-model="form.shell"
					class="app-field"
					type="text"
					maxlength="512"
					placeholder="/bin/zsh"
					list="shell-suggestions"
					:aria-invalid="refusedField === 'shell' ? true : undefined"
					autocomplete="off"
				/>
				<datalist id="shell-suggestions">
					<option v-for="s in shellSuggestions" :key="s" :value="s" />
				</datalist>
			</div>

			<div class="form-row">
				<label class="form-label" for="pf-mode">{{ t('mode') }} <span class="text-error">*</span></label>
				<select id="pf-mode" v-model="form.mode" class="app-field">
					<option value="shell">{{ t('interactive') }}</option>
					<option value="process">{{ t('process') }}</option>
				</select>
			</div>

			<div class="form-row">
				<label class="form-label" for="pf-os">{{ t('os') }} <span class="text-error">*</span></label>
				<select id="pf-os" v-model="form.supportedOs" class="app-field">
					<option value="any">{{ t('any') }}</option>
					<option value="linux">Linux</option>
					<option value="darwin">macOS</option>
					<option value="windows">Windows</option>
				</select>
			</div>

			<div class="form-row">
				<label class="form-label" for="pf-cwd">{{ t('cwd') }}</label>
				<input
					id="pf-cwd"
					v-model="form.cwd"
					class="app-field"
					type="text"
					maxlength="1024"
					placeholder="/home/user"
					autocomplete="off"
				/>
			</div>

			<div class="form-row form-row-checkbox">
				<label class="app-check">
					<input v-model="form.elevated" type="checkbox" />
					{{ t('elevated') }}
				</label>
			</div>

			<div v-if="powerShell" class="form-row form-row-checkbox">
				<label class="app-check">
					<input
						id="pf-report-directory"
						v-model="form.reportDirectory"
						type="checkbox"
						aria-describedby="pf-report-directory-hint"
					/>
					{{ t('reportDirectory') }}
				</label>
				<p id="pf-report-directory-hint" class="field-hint">
					<InlineMessage :value="profileFormMessages.reportDirectoryHint">
						<template #profile><code>$PROFILE</code></template>
						<template #location><code>Set-Location</code></template>
						<template #help>
							<a :href="POWERSHELL_DIRECTORY_HELP_URL" target="_blank" rel="noopener noreferrer">
								<InlineMessage :value="profileFormMessages.reportDirectoryHelp">
									<template #profile><code>$PROFILE</code></template>
								</InlineMessage>
							</a>
						</template>
					</InlineMessage>
				</p>
			</div>
		</section>

		<!-- ── Arguments ─────────────────────────────────────────────────── -->
		<section class="form-section">
			<h4 class="section-title">{{ t('args') }}</h4>
			<div class="args-list">
				<div v-for="(arg, i) in form.args" :key="i" class="arg-chip">
					<span class="arg-text">{{ arg }}</span>
					<AppButton
						class="arg-remove"
						kind="quiet"
						size="small"
						icon
						:label="t('removeArg', { argument: arg })"
						@click="removeArg(i)"
					>
						<AppIcon name="close" />
					</AppButton>
				</div>
				<div class="arg-add-row">
					<input
						v-model="newArg"
						class="app-field arg-input"
						type="text"
						maxlength="1024"
						:placeholder="t('addArg')"
						:aria-label="t('addArg')"
						@keydown.enter.prevent="addArg"
					/>
					<AppButton @click="addArg">{{ t('add') }}</AppButton>
				</div>
			</div>
			<p class="field-hint">{{ t('argsHint') }}</p>
		</section>

		<!-- ── Icon & Color ───────────────────────────────────────────────── -->
		<section class="form-section">
			<h4 class="section-title">{{ t('iconAndColor') }}</h4>

			<div class="form-row">
				<label class="form-label" for="pf-icon-type">{{ t('iconType') }}</label>
				<select id="pf-icon-type" v-model="form.iconType" class="app-field">
					<option value="auto">{{ t('auto') }}</option>
					<option value="emoji">{{ t('emoji') }}</option>
					<option value="image">{{ t('imageUrl') }}</option>
				</select>
			</div>

			<div v-if="form.iconType !== 'auto'" class="form-row">
				<label class="form-label" for="pf-icon-value">
					{{ t(form.iconType === 'emoji' ? 'emoji' : 'imageUrl') }}
				</label>
				<input
					id="pf-icon-value"
					v-model="form.iconValue"
					class="app-field"
					type="text"
					maxlength="256"
					:placeholder="form.iconType === 'emoji' ? '🐚' : 'https://…'"
					autocomplete="off"
				/>
			</div>

			<div class="form-row">
				<span id="pf-color-label" class="form-label">{{ t('color') }}</span>
				<div class="color-row" role="group" aria-labelledby="pf-color-label">
					<label class="app-check">
						<input
							id="pf-no-color"
							type="checkbox"
							:checked="noColor"
							@change="onNoColor(($event.target as HTMLInputElement).checked)"
						/>
						{{ t('noColor') }}
					</label>
					<input
						v-if="!noColor"
						id="pf-color"
						type="color"
						class="app-field"
						:aria-label="t('profileColor')"
						:value="form.color"
						@input="form.color = ($event.target as HTMLInputElement).value"
					/>
				</div>
			</div>
		</section>

		<!-- ── Environment Variables ─────────────────────────────────────── -->
		<section class="form-section">
			<h4 class="section-title">{{ t('env') }}</h4>
			<div class="env-list">
				<div v-for="(entry, i) in envEntries" :key="i" class="env-row">
					<input
						v-model="entry.key"
						class="app-field env-key"
						type="text"
						placeholder="KEY"
						:aria-label="t('variableName')"
						autocomplete="off"
						@input="syncEnv"
					/>
					<span class="env-eq">=</span>
					<div class="env-value-wrap">
						<input
							v-model="entry.value"
							class="app-field env-value"
							:type="isSensitiveKey(entry.key) && !entry.revealed ? 'password' : 'text'"
							:placeholder="isSensitiveKey(entry.key) ? '••••••••' : t('value')"
							:aria-label="t('variableValue')"
							autocomplete="off"
							@input="syncEnv"
						/>
						<AppButton
							v-if="isSensitiveKey(entry.key)"
							class="env-reveal"
							kind="quiet"
							size="small"
							icon
							:label="t(entry.revealed ? 'hide' : 'reveal')"
							@click="entry.revealed = !entry.revealed"
						>
							<svg viewBox="0 0 24 24" aria-hidden="true">
								<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
								<path d="M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0" />
								<path v-if="entry.revealed" d="M4 4l16 16" />
							</svg>
						</AppButton>
					</div>
					<AppButton class="env-remove" kind="quiet" icon :label="t('removeVariable')" @click="removeEnvEntry(i)">
						<AppIcon name="close" />
					</AppButton>
				</div>
			</div>
			<AppButton @click="addEnvEntry">{{ t('addVariable') }}</AppButton>
			<p class="field-hint">{{ t('envHint') }}</p>
		</section>

		<!-- ── Profile Overrides ─────────────────────────────────────────── -->
		<section class="form-section">
			<AppButton
				class="collapsible-header"
				kind="quiet"
				:aria-expanded="showOverrides"
				@click="showOverrides = !showOverrides"
			>
				{{ t('overrides') }}
				<AppIcon :name="showOverrides ? 'up' : 'down'" />
			</AppButton>

			<div v-if="showOverrides" class="collapsible-content">
				<p class="field-hint">{{ t('overridesHint') }}</p>

				<div class="form-row">
					<label class="form-label" for="pf-font-family">{{ t('fontFamily') }}</label>
					<input
						id="pf-font-family"
						v-model="form.profileOverrides.fontFamily"
						class="app-field"
						type="text"
						:placeholder="t('inherited')"
						autocomplete="off"
					/>
				</div>

				<div class="form-row">
					<label class="form-label" for="pf-font-size">{{ t('fontSize') }}</label>
					<input
						id="pf-font-size"
						v-model.number="form.profileOverrides.fontSize"
						class="app-field"
						type="number"
						min="8"
						max="72"
						:placeholder="t('inherited')"
					/>
				</div>

				<div class="form-row">
					<label class="form-label" for="pf-cursor-style">{{ t('cursor') }}</label>
					<select id="pf-cursor-style" v-model="form.profileOverrides.cursorStyle" class="app-field">
						<option value="">{{ t('inherited') }}</option>
						<option value="block">{{ t('block') }}</option>
						<option value="underline">{{ t('underline') }}</option>
						<option value="bar">{{ t('bar') }}</option>
					</select>
				</div>

				<div class="form-row">
					<label class="form-label" for="pf-scrollback">{{ t('scrollback') }}</label>
					<input
						id="pf-scrollback"
						v-model.number="form.profileOverrides.scrollback"
						class="app-field"
						type="number"
						min="0"
						max="100000"
						:placeholder="t('inherited')"
					/>
				</div>

				<div class="form-row">
					<label class="form-label" for="pf-env-mode">{{ t('envInheritance') }}</label>
					<select id="pf-env-mode" v-model="form.profileOverrides.envMode" class="app-field">
						<option value="">{{ t('inherited') }}</option>
						<option value="inherit">{{ t('blocklist') }}</option>
						<option value="minimal">{{ t('minimal') }}</option>
					</select>
				</div>
			</div>
		</section>

		<!-- ── Host Overrides ─────────────────────────────────────────────── -->
		<HostOverridesTable v-if="isEdit && props.profile" :profile-id="props.profile.id" />
	</div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, nextTick, watch } from "vue";
import type { LaunchProfile, LaunchProfileMode, SupportedOs, IconType } from "@lasterm/shared";
import type { TerminalProfile } from "@lasterm/shared";
import { isPowerShell, POWERSHELL_DIRECTORY_HELP_URL } from "@lasterm/shared";
import { giveLostKeyboardBack } from "../../composables/useModalFocus.js";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { message } from "../../i18n/messages.js";
import { profileFormMessages } from "../../i18n/profile-form-messages.js";
import { settingsRuntimeMessages } from "../../i18n/settings-runtime-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { type LaunchProfileBody, useProfilesStore } from "../../stores/profiles.js";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";
import InlineMessage from "../InlineMessage.vue";
import HostOverridesTable from "./HostOverridesTable.vue";

// ── Props & emits ───────────────────────────────────────────────────────────

const props = defineProps<{
	profile?: LaunchProfile;
}>();

const emit = defineEmits<{
	saved: [profile: LaunchProfile];
	cancel: [];
}>();

const isEdit = computed(() => props.profile !== undefined);
const language = useDisplayLanguageStore();

function t(key: keyof typeof profileFormMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, profileFormMessages[key], parameters);
}

// ── Form state ──────────────────────────────────────────────────────────────

interface FormState {
	name: string;
	shell: string;
	args: string[];
	cwd: string;
	mode: LaunchProfileMode;
	supportedOs: SupportedOs;
	elevated: boolean;
	reportDirectory: boolean;
	iconType: IconType;
	iconValue: string;
	color: string;
	profileOverrides: Partial<TerminalProfile> & { cursorStyle?: string; envMode?: string };
}

function buildInitialForm(p?: LaunchProfile): FormState {
	return {
		name: p?.name ?? "",
		shell: p?.shell ?? "",
		args: p?.args ? [...p.args] : [],
		cwd: p?.cwd ?? "",
		mode: p?.mode ?? "shell",
		supportedOs: p?.supportedOs ?? "any",
		elevated: p?.elevated ?? false,
		reportDirectory: p?.reportDirectory ?? false,
		iconType: p?.iconType ?? "auto",
		iconValue: p?.iconValue ?? "",
		color: p?.color ?? "",
		profileOverrides: {
			...(p?.profileOverrides?.fontFamily !== undefined && { fontFamily: p.profileOverrides.fontFamily }),
			...(p?.profileOverrides?.fontSize !== undefined && { fontSize: p.profileOverrides.fontSize }),
			...(p?.profileOverrides?.cursorStyle !== undefined && { cursorStyle: p.profileOverrides.cursorStyle }),
			...(p?.profileOverrides?.scrollback !== undefined && { scrollback: p.profileOverrides.scrollback }),
			...(p?.profileOverrides?.envMode !== undefined && { envMode: p.profileOverrides.envMode }),
		},
	};
}

const form = reactive<FormState>(buildInitialForm(props.profile));

// Reset form when profile prop changes
watch(
	() => props.profile,
	(p) => {
		const next = buildInitialForm(p);
		Object.assign(form, next);
		syncEnvFromProfile(p);
	},
	{ immediate: false },
);

// ── Report its directory (#839) ─────────────────────────────────────────────

/**
 * Whether the shell is a PowerShell, by file name as the agent tells: only then
 * is the switch shown, and saved on. For any other shell it is saved off, so
 * that it does not come back on, unseen, with a later PowerShell.
 */
const powerShell = computed(() => isPowerShell(form.shell.trim()));

// ── Color ───────────────────────────────────────────────────────────────────

/** The colour the picker starts from once No color is unchecked. */
const FIRST_PICKED_COLOR = "#3b82f6";

/**
 * No colour stored. A colour picker cannot be emptied, and it showed a colour when
 * none was set, so this box is how a profile goes back to none (#665).
 */
const noColor = computed(() => form.color === "");

/** Checked clears the colour; unchecked starts the picker from one to change. */
function onNoColor(none: boolean): void {
	form.color = none ? "" : FIRST_PICKED_COLOR;
}

// ── Args handling ───────────────────────────────────────────────────────────

const newArg = ref("");

function addArg(): void {
	const trimmed = newArg.value.trim();
	if (trimmed === "" || form.args.length >= 64) return;
	form.args.push(trimmed);
	newArg.value = "";
}

function removeArg(index: number): void {
	form.args.splice(index, 1);
}

// ── Env handling ────────────────────────────────────────────────────────────

interface EnvEntry {
	key: string;
	value: string;
	revealed: boolean;
}

const SENSITIVE_PATTERNS = /password|secret|token|key|credential/i;

function isSensitiveKey(key: string): boolean {
	return SENSITIVE_PATTERNS.test(key);
}

const envEntries = ref<EnvEntry[]>([]);

function syncEnvFromProfile(p?: LaunchProfile): void {
	if (!p?.env) {
		envEntries.value = [];
		return;
	}
	envEntries.value = Object.entries(p.env).map(([key, value]) => ({
		key,
		value,
		revealed: false,
	}));
}

// Initialize env entries from profile
syncEnvFromProfile(props.profile);

function addEnvEntry(): void {
	if (envEntries.value.length >= 100) return;
	envEntries.value.push({ key: "", value: "", revealed: false });
}

function removeEnvEntry(index: number): void {
	envEntries.value.splice(index, 1);
	syncEnv();
}

function syncEnv(): void {
	// Rebuild form env from entries (no-op — we read envEntries on save)
}

function buildEnvRecord(): Record<string, string> | undefined {
	const entries = envEntries.value.filter((e) => e.key.trim() !== "");
	if (entries.length === 0) return undefined;
	return Object.fromEntries(entries.map((e) => [e.key.trim(), e.value]));
}

// ── Profile overrides ───────────────────────────────────────────────────────

const showOverrides = ref(false);

// ── Shell suggestions ────────────────────────────────────────────────────────

const shellSuggestions = computed<string[]>(() => {
	const defaults = ["/bin/bash", "/bin/zsh", "/bin/sh", "/bin/fish", "/usr/bin/fish", "/bin/tcsh"];
	return defaults;
});

// ── Error state ──────────────────────────────────────────────────────────────

type FormError =
	| { key: "nameRequired" | "shellRequired" | "duplicate"; value: string }
	| { detail: string };
const error = ref<FormError | null>(null);
const errorMessage = computed(() => {
	const current = error.value;
	if (current === null) return null;
	if ("key" in current) return t(current.key);
	return language.locale === "en-US"
		? current.detail
		: message(language.locale, settingsRuntimeMessages.profileSave, { detail: current.detail });
});
/** The field that still holds the value refused, outlined with it. */
const refusedField = computed(() => {
	const current = error.value;
	if (current === null || !("key" in current)) return null;
	const field = current.key === "shellRequired" ? "shell" : "name";
	return form[field].trim() === current.value ? field : null;
});
const saving = ref(false);

// ── Save ─────────────────────────────────────────────────────────────────────

const profilesStore = useProfilesStore();

/** The fields of a profile that may be empty. */
type ClearableKey = "args" | "cwd" | "env" | "icon_value" | "color" | "profile_overrides";

/**
 * A field that may be empty, as the save sends it: its value; null once the user
 * emptied one the profile had, which is how the hub clears it (an empty field used
 * to be left out, and the hub kept the old value, #665); nothing when it was empty
 * and still is, so a save never clears what the form did not load.
 */
function clearable<K extends ClearableKey>(
	key: K,
	value: NonNullable<LaunchProfileBody[K]> | undefined,
	stored: unknown,
): Pick<LaunchProfileBody, K> {
	if (value !== undefined) return { [key]: value } as Pick<LaunchProfileBody, K>;
	return (stored === undefined ? {} : { [key]: null }) as Pick<LaunchProfileBody, K>;
}

async function handleSave(): Promise<void> {
	error.value = null;

	// Validate
	if (form.name.trim() === "") {
		error.value = { key: "nameRequired", value: "" };
		return;
	}
	if (form.shell.trim() === "") {
		error.value = { key: "shellRequired", value: "" };
		return;
	}

	// "Save", disabled meanwhile, loses the keyboard.
	const had = document.activeElement;
	saving.value = true;
	const name = form.name.trim();
	try {
		// Build profile overrides (omit undefined/empty values)
		const overrides: Partial<TerminalProfile> = {};
		if (form.profileOverrides.fontFamily?.trim()) {
			overrides.fontFamily = form.profileOverrides.fontFamily.trim();
		}
		// A number field emptied holds "", which is not a number to send.
		const { fontSize, scrollback } = form.profileOverrides;
		if (typeof fontSize === "number" && fontSize > 0) {
			overrides.fontSize = fontSize;
		}
		if (form.profileOverrides.cursorStyle) {
			overrides.cursorStyle = form.profileOverrides.cursorStyle;
		}
		if (typeof scrollback === "number" && scrollback >= 0) {
			overrides.scrollback = scrollback;
		}
		if (form.profileOverrides.envMode) {
			overrides.envMode = form.profileOverrides.envMode as 'minimal' | 'inherit';
		}

		// What the form loaded: a field it shows empty is cleared only if this had one.
		const stored = props.profile;
		const body: LaunchProfileBody = {
			name,
			shell: form.shell.trim(),
			mode: form.mode,
			supported_os: form.supportedOs,
			elevated: form.elevated,
			report_directory: powerShell.value && form.reportDirectory,
			icon_type: form.iconType,
			...clearable("args", form.args.length > 0 ? [...form.args] : undefined, stored?.args),
			...clearable("cwd", form.cwd.trim() || undefined, stored?.cwd),
			...clearable("icon_value", form.iconValue.trim() || undefined, stored?.iconValue),
			...clearable("color", form.color || undefined, stored?.color),
			...clearable("env", buildEnvRecord(), stored?.env),
			...clearable(
				"profile_overrides",
				Object.keys(overrides).length > 0 ? overrides : undefined,
				stored?.profileOverrides,
			),
		};

		let saved: LaunchProfile;
		if (isEdit.value && props.profile) {
			saved = await profilesStore.updateProfile(props.profile.id, body);
		} else {
			saved = await profilesStore.createProfile(body);
		}
		emit("saved", saved);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes("409") || msg.toLowerCase().includes("duplicate")) {
			error.value = { key: "duplicate", value: name };
		} else {
			error.value = { detail: msg };
		}
		void nextTick(() => giveLostKeyboardBack(had));
	} finally {
		saving.value = false;
	}
}
</script>

<style scoped>
.profile-form {
	display: flex;
	flex-direction: column;
}

.form-header {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 20px;
	padding-bottom: 12px;
	border-bottom: 1px solid var(--s-line);
}

.form-title {
	margin: 0;
	font-size: 15px;
	font-weight: 600;
}

.form-header-actions {
	display: flex;
	gap: 8px;
}

.form-error {
	padding: 10px 14px;
	margin-bottom: 16px;
	border: 1px solid currentColor;
	border-radius: 8px;
	font-size: 13px;
	overflow-wrap: anywhere;
}

.form-section {
	margin-bottom: 20px;
	padding-bottom: 4px;
}

.section-title {
	margin: 0 0 12px 0;
	font-size: 13px;
	font-weight: 600;
}

.form-row {
	display: flex;
	align-items: center;
	gap: 12px;
	margin-bottom: 10px;
}

.form-row-checkbox {
	flex-wrap: wrap;
}

.form-label {
	width: 120px;
	min-width: 120px;
	font-size: 13px;
}

.form-row > .app-field {
	flex: 1;
}

.field-hint {
	margin: 4px 0 0;
	font-size: 12px;
	color: var(--s-soft);
}

.field-hint a {
	color: var(--s-text);
}

/* ── Args ─────────────────────────────────────────────────────────────────── */

.args-list {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin-bottom: 8px;
}

.arg-chip {
	display: flex;
	align-items: center;
	gap: 4px;
	min-width: 0;
	padding: 1px 2px 1px 10px;
	border: 1px solid var(--s-line);
	border-radius: 8px;
	font-size: 12px;
	font-family: monospace;
}

.arg-text {
	min-width: 0;
	overflow-wrap: anywhere;
}

.arg-add-row {
	display: flex;
	align-items: center;
	gap: 8px;
	width: 100%;
}

.arg-input {
	flex: 1;
}

/* ── Color ────────────────────────────────────────────────────────────────── */

.color-row {
	display: flex;
	align-items: center;
	gap: 8px;
	flex: 1;
	/* The picker's height: the row keeps it while the picker is hidden. */
	min-height: 30px;
}

/* ── Env ──────────────────────────────────────────────────────────────────── */

.env-list {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin-bottom: 8px;
}

.env-row {
	display: flex;
	align-items: center;
	gap: 6px;
}

.env-key {
	flex: 0 1 120px;
	font-family: monospace;
}

.env-eq {
	flex-shrink: 0;
	color: var(--s-soft);
}

.env-value-wrap {
	position: relative;
	display: flex;
	flex: 1;
	align-items: center;
	min-width: 0;
}

.env-value {
	flex: 1;
	font-family: monospace;
}

/* Room for the button that shows the value. */
.env-value-wrap:has(.env-reveal) .env-value {
	padding-right: 32px;
}

.env-reveal {
	position: absolute;
	right: 3px;
}

.env-reveal svg {
	width: 14px;
	height: 14px;
	fill: none;
	stroke: currentColor;
	stroke-width: 2;
	stroke-linecap: round;
	stroke-linejoin: round;
}

/* ── Collapsible overrides ────────────────────────────────────────────────── */

.collapsible-header {
	justify-content: space-between;
	width: calc(100% + 16px);
	margin: 0 -8px 8px;
	padding: 0 8px;
	color: var(--s-text);
	font-size: 13px;
	font-weight: 600;
}

.collapsible-content {
	padding-top: 4px;
}

.collapsible-content > .field-hint {
	margin-bottom: 10px;
}
</style>
