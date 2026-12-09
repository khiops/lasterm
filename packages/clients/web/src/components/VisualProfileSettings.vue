<template>
	<div class="visual-profile-settings">
		<!-- Preset selector -->
		<div class="field">
			<label class="field-label">{{ t('preset') }}</label>
			<div class="preset-group" role="radiogroup" :aria-label="t('preset')">
				<label v-for="p in presetOptions" :key="p" class="preset-radio">
					<input
						type="radio"
						:value="p"
						:checked="modelValue.preset === p"
						name="visual-preset"
						@change="onPresetChange(p)"
					/>
					<span class="preset-label">{{ message(language.locale, visualPresetMessages[p]) }}</span>
				</label>
			</div>
		</div>

		<!-- Banner config -->
		<fieldset class="settings-group">
			<legend>{{ t('banner') }}</legend>
			<div class="field">
				<label class="field-label">
					<input
						type="checkbox"
						:checked="modelValue.banner.enabled"
						@change="onBannerField('enabled', ($event.target as HTMLInputElement).checked)"
					/>
					{{ t('showBanner') }}
				</label>
			</div>
			<template v-if="modelValue.banner.enabled">
				<div class="field">
					<label class="field-label">{{ t('text') }}</label>
					<input
						type="text"
						class="field-input"
						:value="modelValue.banner.text"
						placeholder="PRODUCTION - {host}"
						:aria-label="t('text')"
						maxlength="120"
						@input="onBannerField('text', ($event.target as HTMLInputElement).value)"
					/>
					<span class="field-hint">{{ t('tokens', { tokens: '{host}, {ip}, {user}, {group}' }) }}</span>
					<span v-if="bannerTextError" class="field-error">{{ bannerTextError }}</span>
				</div>
				<div class="form-row">
					<div class="field flex-1">
						<label class="field-label">{{ t('background') }}</label>
						<input
							type="color"
							:aria-label="t('background')"
							:value="modelValue.banner.bgColor"
							@input="onBannerField('bgColor', ($event.target as HTMLInputElement).value)"
						/>
					</div>
					<div class="field flex-1">
						<label class="field-label">{{ t('textColor') }}</label>
						<input
							type="color"
							:aria-label="t('textColor')"
							:value="modelValue.banner.textColor"
							@input="onBannerField('textColor', ($event.target as HTMLInputElement).value)"
						/>
					</div>
				</div>
			</template>
		</fieldset>

		<!-- Border config -->
		<fieldset class="settings-group">
			<legend>{{ t('border') }}</legend>
			<div class="field">
				<label class="field-label">{{ t('style') }}</label>
				<div class="preset-group" role="radiogroup" :aria-label="t('style')">
					<label v-for="s in borderOptions" :key="s" class="preset-radio">
						<input
							type="radio"
							:value="s"
							:checked="modelValue.border.style === s"
							name="border-style"
							@change="onBorderField('style', s)"
						/>
						<span class="preset-label">{{ message(language.locale, borderStyleMessages[s]) }}</span>
					</label>
				</div>
			</div>
			<div v-if="modelValue.border.style !== 'none'" class="field">
				<span class="field-label">{{ t('color') }}</span>
				<div class="inherit-row">
					<label class="inherit-toggle">
						<input
							type="checkbox"
							class="border-inherit"
							:checked="borderInherits"
							@change="onBorderInherit(($event.target as HTMLInputElement).checked)"
						/>
						{{ t('useHostColor') }}
					</label>
					<span
						v-if="borderInherits"
						class="host-swatch"
						role="img"
						:aria-label="t('hostColor', { color: hostColor })"
						:title="hostColor"
						:style="{ backgroundColor: hostColor }"
					/>
					<input
						v-else
						type="color"
						class="border-color"
						:aria-label="t('borderColor')"
						:value="modelValue.border.color"
						@input="onBorderField('color', ($event.target as HTMLInputElement).value)"
					/>
				</div>
			</div>
		</fieldset>

		<!-- Tint config -->
		<fieldset class="settings-group">
			<legend>{{ t('tint') }}</legend>
			<div class="field">
				<label class="field-label">
					<input
						type="checkbox"
						:checked="modelValue.tint.enabled"
						@change="onTintField('enabled', ($event.target as HTMLInputElement).checked)"
					/>
					{{ t('enableTint') }}
				</label>
			</div>
			<template v-if="modelValue.tint.enabled">
				<div class="field">
					<label class="field-label">{{ t('tintColor') }}</label>
					<input
						type="color"
						:aria-label="t('tintColor')"
						:value="modelValue.tint.color"
						@input="onTintField('color', ($event.target as HTMLInputElement).value)"
					/>
				</div>
				<div class="field">
					<label class="field-label">{{ t('opacity', { value: formatOpacity(modelValue.tint.opacity) }) }}</label>
					<input
						type="range"
						:aria-label="t('opacityControl')"
						:aria-valuetext="formatOpacity(modelValue.tint.opacity)"
						min="0"
						max="15"
						step="1"
						:value="modelValue.tint.opacity"
						@input="onTintField('opacity', Number(($event.target as HTMLInputElement).value))"
					/>
					<span v-if="opacityWarning" class="field-error">{{ opacityWarning }}</span>
				</div>
				<TintPreview :tint-color="modelValue.tint.color" :opacity="modelValue.tint.opacity" />
			</template>
		</fieldset>
	</div>
</template>

<script setup lang="ts">
import type { BorderStyle, VisualPreset, VisualProfile } from "@lasterm/shared";
import { computed } from "vue";
import { message } from "../i18n/messages.js";
import { borderStyleMessages, visualPresetMessages, visualProfileMessages } from "../i18n/visual-profile-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { resolvePreset } from "../utils/visual-presets.js";
import TintPreview from "./TintPreview.vue";

const props = defineProps<{
	modelValue: VisualProfile;
	/**
	 * The colour of the host this profile belongs to, as its badge shows it: what a
	 * border with no colour of its own is drawn in (#663).
	 */
	hostColor: string;
}>();

const emit = defineEmits<{
	"update:modelValue": [value: VisualProfile];
}>();

const presetOptions: VisualPreset[] = ["none", "caution", "danger", "custom"];
const borderOptions: BorderStyle[] = ["none", "subtle", "strong"];
const language = useDisplayLanguageStore();
const opacityFormatter = computed(() => new Intl.NumberFormat(language.formatLocale, {
	style: "percent",
	maximumFractionDigits: 3,
}));

function t(key: keyof typeof visualProfileMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, visualProfileMessages[key], parameters);
}

function formatOpacity(opacity: number): string {
	return opacityFormatter.value.format(opacity / 100);
}

const bannerTextError = computed(() => {
	if (props.modelValue.banner.enabled && !props.modelValue.banner.text.trim()) {
		return t("bannerText");
	}
	return null;
});

const opacityWarning = computed(() => {
	if (props.modelValue.tint.opacity > 15) {
		return t("maximumOpacity", { limit: formatOpacity(15) });
	}
	return null;
});

function onPresetChange(preset: VisualPreset): void {
	const resolved = resolvePreset(preset);
	emit("update:modelValue", resolved);
}

function update(partial: Partial<VisualProfile>): void {
	const next: VisualProfile = { ...props.modelValue, ...partial, preset: "custom" };
	emit("update:modelValue", next);
}

function onBannerField(field: string, value: unknown): void {
	update({ banner: { ...props.modelValue.banner, [field]: value } });
}

function onBorderField(field: string, value: unknown): void {
	update({ border: { ...props.modelValue.border, [field]: value } });
}

/**
 * No border colour stored: the border follows the host's colour. A colour picker
 * cannot be emptied, so this box is the only way back to it (#663).
 */
const borderInherits = computed(() => !props.modelValue.border.color);

/** Checked stores no colour; unchecked starts the picker from the host's colour. */
function onBorderInherit(inherit: boolean): void {
	onBorderField("color", inherit ? "" : props.hostColor);
}

function onTintField(field: string, value: unknown): void {
	const tint = { ...props.modelValue.tint, [field]: value };
	// Clamp opacity
	if (typeof tint.opacity === "number" && tint.opacity > 15) {
		tint.opacity = 15;
	}
	update({ tint });
}
</script>

<style scoped>
.visual-profile-settings {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.settings-group {
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	padding: 8px 12px;
	margin: 0;
}

.settings-group legend {
	font-size: 11px;
	font-weight: 600;
	color: var(--nt-text-secondary);
	text-transform: uppercase;
	letter-spacing: 0.06em;
	padding: 0 4px;
}

.preset-group {
	display: flex;
	gap: 12px;
	flex-wrap: wrap;
}

.preset-radio,
.inherit-toggle {
	display: flex;
	align-items: center;
	gap: 4px;
	font-size: 12px;
	color: var(--nt-fg);
	cursor: pointer;
}

.inherit-row {
	display: flex;
	align-items: center;
	gap: 8px;
	min-height: 28px;
}

.host-swatch {
	width: 16px;
	height: 16px;
	border: 1px solid var(--nt-border);
	border-radius: 3px;
	flex-shrink: 0;
}

.preset-label {
	font-size: 12px;
}

.field {
	margin-bottom: 8px;
}

.field-label {
	display: block;
	font-size: 11px;
	font-weight: 600;
	color: var(--nt-text-secondary);
	text-transform: uppercase;
	letter-spacing: 0.06em;
	margin-bottom: 4px;
}

.field-label input[type="checkbox"] {
	margin-right: 4px;
}

.field-input {
	width: 100%;
	padding: 6px 8px;
	font-size: 12px;
	font-family: inherit;
	background: var(--nt-tab-bar);
	color: var(--nt-fg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	outline: none;
}

.field-input:focus {
	border-color: var(--nt-accent);
}

.field-hint {
	display: block;
	font-size: 10px;
	color: var(--nt-text-muted);
	margin-top: 2px;
}

.field-error {
	display: block;
	font-size: 11px;
	color: var(--nt-red, #e06c75);
	margin-top: 3px;
}

.form-row {
	display: flex;
	gap: 12px;
}

.flex-1 {
	flex: 1;
}

input[type="color"] {
	width: 40px;
	height: 28px;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	padding: 2px;
	cursor: pointer;
	background: var(--nt-tab-bar);
}

input[type="range"] {
	width: 100%;
}
</style>
