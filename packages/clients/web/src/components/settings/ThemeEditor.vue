<template>
	<div class="theme-editor">
		<div class="theme-editor-header">
			<h3 class="theme-editor-title">
				{{ t(isNew ? 'new' : 'edit') }}
			</h3>
			<AppButton
				kind="quiet"
				icon
				class="theme-editor-close"
				:label="t('close')"
				@click="handleCancel"
			>
				<AppIcon name="close" />
			</AppButton>
		</div>

		<div class="theme-editor-body">
			<!-- Based on -->
			<div class="theme-editor-field">
				<label class="theme-editor-label" for="te-based-on">{{ t('basedOn') }}</label>
				<select
					id="te-based-on"
					class="theme-editor-select app-field"
					:value="basedOnName"
					@change="handleBasedOnChange"
				>
					<option
						v-for="t in themeStore.availableThemes"
						:key="t.name"
						:value="t.name"
					>
						{{ t.name }}
					</option>
				</select>
			</div>

			<!-- Name -->
			<div class="theme-editor-field">
				<label class="theme-editor-label" for="te-name">{{ t('name') }}</label>
				<input
					id="te-name"
					ref="nameInput"
					v-model="draft.name"
					class="theme-editor-input app-field"
					:aria-invalid="nameError ? 'true' : undefined"
					:aria-describedby="nameError ? 'te-name-error' : undefined"
					type="text"
					placeholder="my-custom-theme"
					autocomplete="off"
					spellcheck="false"
				/>
				<span v-if="nameError" id="te-name-error" class="theme-editor-error text-error">{{ nameError }}</span>
			</div>

			<!-- Author -->
			<div class="theme-editor-field">
				<label class="theme-editor-label" for="te-author">{{ t('author') }}</label>
				<input
					id="te-author"
					v-model="draft.author"
					class="theme-editor-input app-field"
					type="text"
					:placeholder="t('optional')"
					autocomplete="off"
					spellcheck="false"
				/>
			</div>

			<!-- Type toggle -->
			<div class="theme-editor-field">
				<span id="te-type-label" class="theme-editor-label">{{ t('type') }}</span>
				<!-- Two buttons, one pressed: which one says so to the keyboard too (#637). -->
				<div class="theme-editor-toggle" role="group" aria-labelledby="te-type-label">
					<AppButton
						:aria-pressed="draft.type === 'dark'"
						@click="draft.type = 'dark'"
					>
						{{ t('dark') }}
					</AppButton>
					<AppButton
						:aria-pressed="draft.type === 'light'"
						@click="draft.type = 'light'"
					>
						{{ t('light') }}
					</AppButton>
				</div>
			</div>

			<!-- Terminal Colors -->
			<div class="theme-editor-section">
				<h4 class="theme-editor-section-label">{{ t('terminalColors') }}</h4>
				<div class="theme-editor-colors">
					<div
						v-for="[key, label] in terminalColorFields"
						:key="key"
						class="theme-editor-color"
					>
						<label class="theme-editor-color-label" :for="`te-color-${key}`">
							{{ message(language.locale, label) }}
						</label>
						<div class="theme-editor-color-controls">
							<input
								:id="`te-color-${key}`"
								type="color"
								class="theme-editor-color-picker app-field"
								:value="getColorValue(key)"
								@input="setColorValue(key, ($event.target as HTMLInputElement).value)"
							/>
							<input
								class="theme-editor-color-hex app-field"
								type="text"
								:aria-label="t('hexColor', { field: message(language.locale, label) })"
								:value="getColorValue(key)"
								maxlength="9"
								spellcheck="false"
								@change="setColorValue(key, ($event.target as HTMLInputElement).value)"
							/>
						</div>
					</div>
				</div>
			</div>

			<!-- UI Chrome Colors -->
			<div class="theme-editor-section">
				<h4 class="theme-editor-section-label">{{ t('uiChrome') }}</h4>
				<div class="theme-editor-colors">
					<div
						v-for="[key, label] in uiColorFields"
						:key="key"
						class="theme-editor-color"
					>
						<label class="theme-editor-color-label" :for="`te-ui-${key}`">
							{{ message(language.locale, label) }}
						</label>
						<div class="theme-editor-color-controls">
							<input
								:id="`te-ui-${key}`"
								type="color"
								class="theme-editor-color-picker app-field"
								:value="getUiValue(key)"
								@input="setUiValue(key, ($event.target as HTMLInputElement).value)"
							/>
							<input
								class="theme-editor-color-hex app-field"
								type="text"
								:aria-label="t('hexColor', { field: message(language.locale, label) })"
								:value="getUiValue(key)"
								maxlength="9"
								spellcheck="false"
								@change="setUiValue(key, ($event.target as HTMLInputElement).value)"
							/>
						</div>
					</div>
				</div>
			</div>
		</div>

		<!-- Actions -->
		<div class="theme-editor-actions">
			<AppButton size="large" @click="handleCancel">
				{{ message(language.locale, dialogActions.cancel) }}
			</AppButton>
			<AppButton size="large" @click="handleExport">
				{{ t('exportJson') }}
			</AppButton>
			<AppButton
				size="large"
				kind="main"
				class="theme-editor-btn--primary"
				:disabled="!!nameError || saving"
				@click="handleSave"
			>
				{{ t(saving || checkingName ? 'saving' : 'save') }}
			</AppButton>
		</div>

		<!-- Save error -->
		<div v-if="saveError" class="theme-editor-save-error text-error">{{ saveError }}</div>

		<ConfirmDialog
			:visible="askingToReplace"
			:title="t('replaceTitle')"
			:message="t('replaceAsk', { name: draft.name })"
			:confirm-label="t('replace')"
			@confirm="replaceOther"
			@cancel="askingToReplace = false"
		/>
	</div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, nextTick, watch, onUnmounted } from "vue";
import { giveLostKeyboardBack } from "../../composables/useModalFocus.js";
import type { LastermTheme, LastermThemeColors, LastermThemeUi } from "@lasterm/shared";
import { BUNDLED_THEME_NAMES, THEME_NAME_REGEX } from "@lasterm/shared";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { message } from "../../i18n/messages.js";
import { settingsRuntimeMessages } from "../../i18n/settings-runtime-messages.js";
import { terminalColorMessages, themeEditorMessages, themeUiColorMessages } from "../../i18n/theme-editor-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useThemeStore } from "../../stores/theme.js";
import { useAuthStore } from "../../stores/auth.js";
import { hubBaseUrl } from "../../utils/hub-url.js";
import { hubFetch } from "../../utils/hub-fetch.js";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";
import ConfirmDialog from "../ConfirmDialog.vue";

const props = defineProps<{
	theme?: LastermTheme;
	baseTheme?: LastermTheme;
}>();

const emit = defineEmits<{
	saved: [theme: LastermTheme];
	close: [];
}>();

const themeStore = useThemeStore();
const authStore = useAuthStore();
const language = useDisplayLanguageStore();

function t(key: keyof typeof themeEditorMessages, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, themeEditorMessages[key], parameters);
}

const isNew = computed(() => props.theme === undefined);

// ── Draft state ─────────────────────────────────────────────────────

function getSourceTheme(): LastermTheme {
	const fallback = themeStore.availableThemes[0];
	if (fallback === undefined) {
		throw new Error(t("noTheme"));
	}
	return props.theme ?? props.baseTheme ?? fallback;
}

function cloneTheme(t: LastermTheme): {
	name: string;
	author: string;
	type: "dark" | "light";
	colors: LastermThemeColors;
	ui: LastermThemeUi;
} {
	return {
		name: t.name,
		author: t.author ?? "",
		type: t.type,
		colors: { ...t.colors },
		ui: { ...t.ui },
	};
}

const source = getSourceTheme();
const draft = reactive(cloneTheme(source));
const basedOnName = ref(source.name);
const saving = ref(false);
type SaveFailure = { detail: string } | { status: number } | { network: true };
const saveFailure = ref<SaveFailure | null>(null);
const saveError = computed(() => {
	const failure = saveFailure.value;
	if (failure === null) return "";
	if ("detail" in failure) {
		return language.locale === "en-US" ? failure.detail
			: message(language.locale, settingsRuntimeMessages.themeSave, { detail: failure.detail });
	}
	if ("status" in failure) return t("saveFailed", { status: failure.status });
	return t("network");
});

// ── Name validation ─────────────────────────────────────────────────

const nameError = computed(() => {
	if (draft.name === "") return t("nameRequired");
	if (!THEME_NAME_REGEX.test(draft.name))
		return t("nameSyntax");
	if (!isNew.value && BUNDLED_THEME_NAMES.has(draft.name)) return t("nameBundled");
	return "";
});

// ── "Based on" change ───────────────────────────────────────────────

function handleBasedOnChange(event: Event) {
	const name = (event.target as HTMLSelectElement).value;
	const base = themeStore.availableThemes.find((t: LastermTheme) => t.name === name);
	if (!base) return;
	basedOnName.value = name;
	const cloned = cloneTheme(base);
	draft.colors = cloned.colors;
	draft.ui = cloned.ui;
	draft.type = cloned.type;
	if (isNew.value) {
		draft.name = `${name}-custom`;
	}
}

// ── Color field definitions ─────────────────────────────────────────

const terminalColorFields = Object.entries(terminalColorMessages);
const uiColorFields = Object.entries(themeUiColorMessages);

// ── Color getters/setters ───────────────────────────────────────────

function getColorValue(key: string): string {
	const colors = draft.colors as Record<string, string | undefined>;
	return colors[key] ?? "#000000";
}

function setColorValue(key: string, value: string) {
	const colors = draft.colors as Record<string, string | undefined>;
	colors[key] = value;
}

function getUiValue(key: string): string {
	const ui = draft.ui as Record<string, string>;
	return ui[key] ?? "#000000";
}

function setUiValue(key: string, value: string) {
	const ui = draft.ui as Record<string, string>;
	ui[key] = value;
}

// ── Live preview ────────────────────────────────────────────────────

function buildThemeFromDraft(): LastermTheme {
	return {
		name: draft.name,
		...(draft.author !== "" && { author: draft.author }),
		type: draft.type,
		colors: { ...draft.colors },
		ui: { ...draft.ui },
	};
}

watch(
	() => ({ ...draft.colors, ...draft.ui, type: draft.type }),
	() => themeStore.previewHover(buildThemeFromDraft()),
	{ deep: true },
);

// ── Cancel, or leave: the draft stops showing ───────────────────────

function handleCancel() {
	emit("close");
}

onUnmounted(() => themeStore.clearPreview());

// ── Export ───────────────────────────────────────────────────────────

function handleExport() {
	const theme = buildThemeFromDraft();
	const json = JSON.stringify(theme, null, 2);
	const blob = new Blob([json], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = `${theme.name || "theme"}.json`;
	a.click();
	URL.revokeObjectURL(url);
}

// ── Save ────────────────────────────────────────────────────────────

const nameInput = ref<HTMLInputElement | null>(null);
/** Whether the hub is being asked if the name typed is another theme's. */
const checkingName = ref(false);
const askingToReplace = ref(false);
let closed = false;
onUnmounted(() => {
	closed = true;
});

function hubRequest(path: string, method: string, body?: LastermTheme): Promise<Response> {
	return hubFetch(`${hubBaseUrl()}${path}`, {
		method,
		headers: {
			...(body !== undefined && { "Content-Type": "application/json" }),
			Authorization: `Bearer ${authStore.token ?? ""}`,
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

async function failureOf(response: Response): Promise<SaveFailure> {
	const body = (await response.json().catch(() => null)) as { message?: string } | null;
	return body?.message == null ? { status: response.status } : { detail: body.message };
}

const failureFrom = (err: unknown): SaveFailure =>
	err instanceof Error ? { detail: err.message } : { network: true };

/**
 * An edit is saved under the name typed, so the name of another theme would replace that one. The
 * hub says whether there is one: the list read before may be out of date. What it says counts for
 * nothing if the editor is closed by then, or shows another name.
 */
async function handleSave() {
	if (nameError.value || checkingName.value) return;
	const name = draft.name;
	if (!isNew.value && name !== source.name) {
		saveFailure.value = null;
		checkingName.value = true;
		let taken = false;
		let failure: SaveFailure | null = null;
		try {
			const response = await hubRequest(`/api/themes/${encodeURIComponent(name)}`, "GET");
			taken = response.ok;
			if (!taken && response.status !== 404) failure = await failureOf(response);
			// Left unread, the answer would hold the desktop's relay.
			else await response.body?.cancel().catch(() => {});
		} catch (err) {
			failure = failureFrom(err);
		} finally {
			checkingName.value = false;
		}
		if (closed || draft.name !== name) return;
		saveFailure.value = failure;
		askingToReplace.value = taken;
		if (failure !== null || taken) return;
	}
	await save();
}

function replaceOther() {
	askingToReplace.value = false;
	// Save is off while the hub answers, and the keyboard would leave the editor with it.
	nameInput.value?.focus();
	void save();
}

async function save() {
	const theme = buildThemeFromDraft();
	// The button, disabled meanwhile, loses the keyboard.
	const had = document.activeElement;
	saving.value = true;
	saveFailure.value = null;

	try {
		const response = isNew.value
			? await hubRequest("/api/themes", "POST", theme)
			: await hubRequest(`/api/themes/${encodeURIComponent(theme.name)}`, "PUT", theme);

		if (!response.ok) {
			saveFailure.value = await failureOf(response);
			return;
		}

		// Reload themes so the new/updated theme appears in the picker
		await themeStore.loadThemes();
		// Set as current theme
		await themeStore.setTheme(theme);
		emit("saved", theme);
	} catch (err) {
		saveFailure.value = failureFrom(err);
	} finally {
		saving.value = false;
		if (saveFailure.value !== null) void nextTick(() => giveLostKeyboardBack(had));
	}
}
</script>

<style scoped>
.theme-editor {
	display: flex;
	flex-direction: column;
	color: var(--s-text);
}

.theme-editor-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	margin-bottom: 8px;
}

.theme-editor-title {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
}

.theme-editor-body {
	display: flex;
	flex-direction: column;
	gap: 14px;
	padding-bottom: 16px;
}

.theme-editor-field {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.theme-editor-label {
	color: var(--s-soft);
	font-size: 12px;
	font-weight: 500;
}

.theme-editor-error {
	font-size: 12px;
}

/* Two buttons, the pressed one lit. */
.theme-editor-toggle {
	display: flex;
	gap: 6px;
}

.theme-editor-section {
	padding-top: 14px;
	border-top: 1px solid var(--s-line);
}

.theme-editor-section-label {
	margin: 0 0 10px;
	font-size: 13px;
	font-weight: 600;
}

.theme-editor-colors {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr));
	gap: 8px 20px;
}

.theme-editor-color {
	display: flex;
	align-items: center;
	gap: 8px;
}

.theme-editor-color-label {
	flex: 1;
	min-width: 0;
	font-size: 12px;
	line-height: 1.3;
	overflow-wrap: break-word;
}

.theme-editor-color-controls {
	display: flex;
	flex-shrink: 0;
	align-items: center;
	gap: 4px;
}

.theme-editor-color-hex {
	width: 88px;
	font-family: ui-monospace, "SFMono-Regular", monospace;
}

.theme-editor-actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 8px;
	padding-top: 14px;
	border-top: 1px solid var(--s-line);
}

.theme-editor-save-error {
	margin-top: 8px;
	font-size: 12px;
	text-align: right;
	overflow-wrap: anywhere;
}
</style>
