<template>
	<div class="theme-editor">
		<div class="theme-editor-header">
			<h3 class="theme-editor-title">
				{{ t(isNew ? 'new' : 'edit') }}
			</h3>
			<button
				class="theme-editor-close"
				type="button"
				:aria-label="t('close')"
				@click="handleCancel"
			>
				&#10005;
			</button>
		</div>

		<div class="theme-editor-body">
			<!-- Based on -->
			<div class="theme-editor-field">
				<label class="theme-editor-label" for="te-based-on">{{ t('basedOn') }}</label>
				<select
					id="te-based-on"
					class="theme-editor-select"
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
					v-model="draft.name"
					class="theme-editor-input"
					:class="{ 'theme-editor-input--error': nameError }"
					type="text"
					placeholder="my-custom-theme"
					autocomplete="off"
					spellcheck="false"
				/>
				<span v-if="nameError" class="theme-editor-error">{{ nameError }}</span>
			</div>

			<!-- Author -->
			<div class="theme-editor-field">
				<label class="theme-editor-label" for="te-author">{{ t('author') }}</label>
				<input
					id="te-author"
					v-model="draft.author"
					class="theme-editor-input"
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
					<button
						class="theme-editor-toggle-btn"
						:class="{ 'theme-editor-toggle-btn--active': draft.type === 'dark' }"
						type="button"
						:aria-pressed="draft.type === 'dark'"
						@click="draft.type = 'dark'"
					>
						{{ t('dark') }}
					</button>
					<button
						class="theme-editor-toggle-btn"
						:class="{ 'theme-editor-toggle-btn--active': draft.type === 'light' }"
						type="button"
						:aria-pressed="draft.type === 'light'"
						@click="draft.type = 'light'"
					>
						{{ t('light') }}
					</button>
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
								class="theme-editor-color-picker"
								:value="getColorValue(key)"
								@input="setColorValue(key, ($event.target as HTMLInputElement).value)"
							/>
							<input
								class="theme-editor-color-hex"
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
								class="theme-editor-color-picker"
								:value="getUiValue(key)"
								@input="setUiValue(key, ($event.target as HTMLInputElement).value)"
							/>
							<input
								class="theme-editor-color-hex"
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
			<button
				class="theme-editor-btn theme-editor-btn--secondary"
				type="button"
				@click="handleCancel"
			>
				{{ message(language.locale, dialogActions.cancel) }}
			</button>
			<button
				class="theme-editor-btn theme-editor-btn--secondary"
				type="button"
				@click="handleExport"
			>
				{{ t('exportJson') }}
			</button>
			<button
				class="theme-editor-btn theme-editor-btn--primary"
				type="button"
				:disabled="!!nameError || saving"
				@click="handleSave"
			>
				{{ t(saving ? 'saving' : 'save') }}
			</button>
		</div>

		<!-- Save error -->
		<div v-if="saveError" class="theme-editor-save-error">{{ saveError }}</div>
	</div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, onUnmounted } from "vue";
import type { LastermTheme, LastermThemeColors, LastermThemeUi } from "@lasterm/shared";
import { THEME_NAME_REGEX } from "@lasterm/shared";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { message } from "../../i18n/messages.js";
import { settingsRuntimeMessages } from "../../i18n/settings-runtime-messages.js";
import { terminalColorMessages, themeEditorMessages, themeUiColorMessages } from "../../i18n/theme-editor-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useThemeStore } from "../../stores/theme.js";
import { useAuthStore } from "../../stores/auth.js";
import { hubBaseUrl } from "../../utils/hub-url.js";
import { hubFetch } from "../../utils/hub-fetch.js";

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
const originalTheme = themeStore.currentTheme ?? source;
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

let previewRaf: number | null = null;
watch(
	() => ({ ...draft.colors, ...draft.ui, type: draft.type }),
	() => {
		if (previewRaf !== null) cancelAnimationFrame(previewRaf);
		previewRaf = requestAnimationFrame(() => {
			themeStore.applyTheme(buildThemeFromDraft());
			previewRaf = null;
		});
	},
	{ deep: true },
);

// ── Cancel: restore original theme ──────────────────────────────────

function handleCancel() {
	if (originalTheme) {
		themeStore.applyTheme(originalTheme);
	}
	emit("close");
}

// Restore theme on unmount if not saved
onUnmounted(() => {
	if (originalTheme) {
		themeStore.applyTheme(originalTheme);
	}
});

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

async function handleSave() {
	if (nameError.value) return;
	saving.value = true;
	saveFailure.value = null;

	const theme = buildThemeFromDraft();

	try {
		const method = isNew.value ? "POST" : "PUT";
		const url = isNew.value
			? `${hubBaseUrl()}/api/themes`
			: `${hubBaseUrl()}/api/themes/${encodeURIComponent(theme.name)}`;

		const response = await hubFetch(url, {
			method,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${authStore.token ?? ""}`,
			},
			body: JSON.stringify(theme),
		});

		if (!response.ok) {
			const body = (await response.json().catch(() => null)) as {
				message?: string;
			} | null;
			saveFailure.value = body?.message == null ? { status: response.status } : { detail: body.message };
			return;
		}

		// Reload themes so the new/updated theme appears in the picker
		await themeStore.loadThemes();
		// Set as current theme
		await themeStore.setTheme(theme);
		emit("saved", theme);
	} catch (err) {
		saveFailure.value = err instanceof Error ? { detail: err.message } : { network: true };
	} finally {
		saving.value = false;
	}
}
</script>

<style scoped>
.theme-editor {
	display: flex;
	flex-direction: column;
	height: 100%;
}

.theme-editor-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding-bottom: 12px;
	border-bottom: 1px solid var(--nt-border);
	margin-bottom: 16px;
}

.theme-editor-title {
	margin: 0;
	font-size: 14px;
	font-weight: 700;
	color: var(--nt-fg);
}

.theme-editor-close {
	background: transparent;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 14px;
	cursor: pointer;
	padding: 4px;
	line-height: 1;
	border-radius: 4px;
}

.theme-editor-close:hover {
	color: var(--nt-fg);
	background: var(--nt-hover);
}

.theme-editor-body {
	flex: 1;
	overflow-y: auto;
	display: flex;
	flex-direction: column;
	gap: 14px;
	padding-bottom: 16px;
	scrollbar-width: thin;
	scrollbar-color: var(--nt-scrollbar-thumb) var(--nt-scrollbar-track);
}

.theme-editor-body::-webkit-scrollbar {
	width: 6px;
}

.theme-editor-body::-webkit-scrollbar-track {
	background: var(--nt-scrollbar-track);
}

.theme-editor-body::-webkit-scrollbar-thumb {
	background: var(--nt-scrollbar-thumb);
	border-radius: 3px;
}

.theme-editor-field {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.theme-editor-label {
	font-size: 11px;
	font-weight: 600;
	text-transform: uppercase;
	letter-spacing: 0.06em;
	color: var(--nt-text-secondary);
}

.theme-editor-input {
	padding: 6px 10px;
	background: var(--nt-input-bg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-fg);
	font-size: 13px;
	font-family: inherit;
	outline: none;
	caret-color: var(--nt-accent);
}

.theme-editor-input:focus {
	border-color: var(--nt-accent);
}

.theme-editor-input--error {
	border-color: var(--nt-danger);
}

.theme-editor-error {
	font-size: 11px;
	color: var(--nt-danger);
}

.theme-editor-select {
	padding: 6px 10px;
	background: var(--nt-input-bg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-fg);
	font-size: 13px;
	font-family: inherit;
	outline: none;
	cursor: pointer;
}

.theme-editor-select:focus {
	border-color: var(--nt-accent);
}

.theme-editor-toggle {
	display: flex;
	gap: 0;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	overflow: hidden;
	width: fit-content;
}

.theme-editor-toggle-btn {
	padding: 5px 16px;
	background: transparent;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 12px;
	font-family: inherit;
	cursor: pointer;
}

.theme-editor-toggle-btn--active {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.theme-editor-section {
	margin-top: 4px;
}

.theme-editor-section-label {
	margin: 0 0 10px 0;
	font-size: 11px;
	font-weight: 700;
	text-transform: uppercase;
	letter-spacing: 0.08em;
	color: var(--nt-text-secondary);
}

.theme-editor-colors {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 8px 16px;
}

.theme-editor-color {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}

.theme-editor-color-label {
	font-size: 12px;
	color: var(--nt-fg);
	white-space: nowrap;
	flex-shrink: 0;
	min-width: 80px;
}

.theme-editor-color-controls {
	display: flex;
	align-items: center;
	gap: 4px;
}

.theme-editor-color-picker {
	width: 24px;
	height: 24px;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	padding: 0;
	cursor: pointer;
	background: transparent;
	flex-shrink: 0;
}

.theme-editor-color-picker::-webkit-color-swatch-wrapper {
	padding: 2px;
}

.theme-editor-color-picker::-webkit-color-swatch {
	border: none;
	border-radius: 2px;
}

.theme-editor-color-hex {
	width: 76px;
	padding: 3px 6px;
	background: var(--nt-input-bg);
	border: 1px solid var(--nt-border);
	border-radius: 3px;
	color: var(--nt-fg);
	font-size: 11px;
	font-family: monospace;
	outline: none;
	text-transform: uppercase;
}

.theme-editor-color-hex:focus {
	border-color: var(--nt-accent);
}

.theme-editor-actions {
	display: flex;
	gap: 8px;
	justify-content: flex-end;
	padding-top: 12px;
	border-top: 1px solid var(--nt-border);
	flex-shrink: 0;
}

.theme-editor-btn {
	padding: 6px 16px;
	border-radius: 4px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 600;
	cursor: pointer;
	border: 1px solid var(--nt-border);
}

.theme-editor-btn:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}

.theme-editor-btn--secondary {
	background: transparent;
	color: var(--nt-fg);
}

.theme-editor-btn--secondary:hover:not(:disabled) {
	background: var(--nt-hover);
}

.theme-editor-btn--primary {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
	border-color: var(--nt-accent);
}

.theme-editor-btn--primary:hover:not(:disabled) {
	filter: brightness(1.1);
}

.theme-editor-save-error {
	margin-top: 8px;
	padding: 6px 10px;
	background: rgba(var(--nt-danger-rgb, 224, 108, 117), 0.08);
	border: 1px solid var(--nt-danger);
	border-radius: 4px;
	color: var(--nt-danger);
	font-size: 12px;
	text-align: center;
}
</style>
