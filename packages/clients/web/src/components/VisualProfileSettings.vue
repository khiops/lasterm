<template>
	<div class="visual-profile-settings">
		<!-- Preset selector -->
		<div class="field">
			<div class="field-label">{{ t('preset') }}</div>
			<div class="app-segments" role="radiogroup" :aria-label="t('preset')">
				<label v-for="p in presetOptions" :key="p">
					<input
						type="radio"
						:value="p"
						:checked="modelValue.preset === p"
						name="visual-preset"
						@change="onPresetChange(p)"
					/>
					{{ message(language.locale, visualPresetMessages[p]) }}
				</label>
			</div>
		</div>

		<TintPreview class="preview" :profile="modelValue" :host="host" :group-name="groupName" />

		<!-- Banner config -->
		<fieldset class="settings-group">
			<legend>{{ t('banner') }}</legend>
			<label class="app-check">
				<input
					type="checkbox"
					:checked="modelValue.banner.enabled"
					@change="onBannerField('enabled', ($event.target as HTMLInputElement).checked)"
				/>
				{{ t('showBanner') }}
			</label>
			<template v-if="modelValue.banner.enabled">
				<div class="field">
					<label for="banner-text">{{ t('text') }}</label>
					<input
						id="banner-text"
						type="text"
						class="field-input app-field"
						:value="modelValue.banner.text"
						placeholder="Production - {host}"
						maxlength="120"
						:aria-invalid="bannerTextError !== null"
						@input="onBannerField('text', ($event.target as HTMLInputElement).value)"
					/>
					<span class="field-hint text-soft">{{ t('tokens', { tokens: '{host}, {ip}, {user}, {group}' }) }}</span>
					<span v-if="bannerTextError" class="field-error text-error">{{ bannerTextError }}</span>
				</div>
				<div class="form-row">
					<div class="field">
						<label for="banner-background">{{ t('background') }}</label>
						<input
							id="banner-background"
							type="color"
							class="app-field"
							:value="modelValue.banner.bgColor"
							@input="onBannerField('bgColor', ($event.target as HTMLInputElement).value)"
						/>
					</div>
					<div class="field">
						<label for="banner-text-color">{{ t('textColor') }}</label>
						<input
							id="banner-text-color"
							type="color"
							class="app-field"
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
				<div class="field-label">{{ t('style') }}</div>
				<div class="app-segments" role="radiogroup" :aria-label="t('style')">
					<label v-for="s in borderOptions" :key="s">
						<input
							type="radio"
							:value="s"
							:checked="modelValue.border.style === s"
							name="border-style"
							@change="onBorderField('style', s)"
						/>
						{{ message(language.locale, borderStyleMessages[s]) }}
					</label>
				</div>
			</div>
			<div v-if="modelValue.border.style !== 'none'" class="field">
				<div class="field-label">{{ t('color') }}</div>
				<div class="inherit-row">
					<label class="app-check">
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
						class="border-color app-field"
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
			<label class="app-check">
				<input
					type="checkbox"
					:checked="modelValue.tint.enabled"
					@change="onTintField('enabled', ($event.target as HTMLInputElement).checked)"
				/>
				{{ t('enableTint') }}
			</label>
			<div v-if="modelValue.tint.enabled" class="form-row">
				<div class="field">
					<label for="tint-color">{{ t('tintColor') }}</label>
					<input
						id="tint-color"
						type="color"
						class="app-field"
						:value="modelValue.tint.color"
						@input="onTintField('color', ($event.target as HTMLInputElement).value)"
					/>
				</div>
				<div class="field tint-opacity">
					<label for="tint-opacity">{{ t('opacity', { value: formatOpacity(modelValue.tint.opacity) }) }}</label>
					<input
						id="tint-opacity"
						type="range"
						class="app-range"
						:aria-label="t('opacityControl')"
						:aria-valuetext="formatOpacity(modelValue.tint.opacity)"
						min="0"
						max="15"
						step="1"
						:value="modelValue.tint.opacity"
						@input="onTintField('opacity', Number(($event.target as HTMLInputElement).value))"
					/>
					<span v-if="opacityWarning" class="field-error text-error">{{ opacityWarning }}</span>
				</div>
			</div>
		</fieldset>
	</div>
</template>

<script setup lang="ts">
import type { BorderStyle, Host, VisualPreset, VisualProfile } from "@lasterm/shared";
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
	/** The host as a save would leave it, and its group's name: what the preview's banner says. */
	host: Host;
	groupName: string | null;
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
	display: grid;
	gap: 14px;
}

/* In view while what it shows is being changed, whichever part of the form that is in; a banner
   of many lines is cut, for the fields to keep their room. */
.preview {
	position: sticky;
	top: 0;
	z-index: 1;
	max-height: 130px;
}

.visual-profile-settings :is(input, label) {
	scroll-margin-top: 140px;
}

.settings-group {
	display: grid;
	gap: 12px;
	min-width: 0;
	margin: 0;
	padding: 10px 14px 14px;
	border: 1px solid var(--s-line);
	border-radius: 10px;
}

.settings-group legend {
	padding: 0 4px;
	font-size: 13px;
	font-weight: 600;
}

.field {
	display: grid;
	justify-items: start;
	gap: 5px;
	min-width: 0;
	font-size: 12px;
}

.field-input,
.app-range {
	width: 100%;
}

.form-row,
.inherit-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px 20px;
}

.form-row {
	align-items: flex-start;
}

.tint-opacity {
	flex: 1 1 10em;
}

.inherit-row {
	min-height: 30px;
}

.host-swatch {
	width: 18px;
	height: 18px;
	flex-shrink: 0;
	box-sizing: border-box;
	border: 1px solid var(--s-edge);
	border-radius: 5px;
}
</style>
