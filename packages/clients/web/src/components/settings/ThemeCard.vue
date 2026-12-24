<template>
	<!-- The card and its edit button side by side: a button inside a button is not one the
	     keyboard can reach (#637). -->
	<div class="theme-card-wrapper" :class="{ 'theme-card-wrapper--active': isActive }">
		<!-- A surface of its own, in the theme it shows. -->
		<div class="theme-card-face surface-card" :style="faceStyle">
			<button
				class="theme-card"
				type="button"
				:title="theme.name"
				:aria-pressed="isActive"
				@mouseenter="$emit('preview', theme)"
				@mouseleave="$emit('preview-clear')"
				@focus="$emit('preview', theme)"
				@blur="$emit('preview-clear')"
				@click="$emit('select', theme)"
			>
				<span class="theme-card-name">{{ theme.name }}</span>
				<span class="theme-card-swatches" aria-hidden="true">
					<span
						v-for="color in swatchColors"
						:key="color"
						class="theme-card-swatch"
						:style="{ backgroundColor: color }"
					></span>
				</span>
				<AppIcon v-if="isActive" name="check" class="theme-card-check" aria-hidden="true" />
			</button>
			<AppButton
				v-if="isCustom"
				kind="quiet"
				size="small"
				icon
				class="theme-card-edit"
				:label="message(language.locale, copy.editNamed, { name: theme.name })"
				:title="message(language.locale, copy.edit)"
				@click="$emit('edit', theme)"
			>
				<AppIcon name="write" />
			</AppButton>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount } from "vue";
import type { LastermTheme } from "@lasterm/shared";
import { message } from "../../i18n/messages.js";
import { themeCardMessages as copy } from "../../i18n/theme-card-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { surfaceVariables } from "../../utils/surface-colours.js";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";

const props = defineProps<{
	theme: LastermTheme;
	isActive: boolean;
	isCustom?: boolean;
}>();

const emit = defineEmits<{
	preview: [theme: LastermTheme];
	"preview-clear": [];
	select: [theme: LastermTheme];
	edit: [theme: LastermTheme];
}>();

// A card gone from under the pointer, or with the focus, says neither mouseleave nor blur.
onBeforeUnmount(() => emit("preview-clear"));

const language = useDisplayLanguageStore();

/** The card's own colours: its theme's, worked out as the window's would be, opaque and readable. */
const faceStyle = computed(() =>
	Object.fromEntries(
		Object.entries(surfaceVariables(props.theme)).filter(([name]) => name.startsWith("--nt-card")),
	),
);

const swatchColors = computed(() => [
	props.theme.colors.black,
	props.theme.colors.red,
	props.theme.colors.green,
	props.theme.colors.yellow,
	props.theme.colors.blue,
	props.theme.colors.magenta,
	props.theme.colors.cyan,
	props.theme.colors.white,
]);
</script>

<style scoped>
.theme-card-wrapper {
	border: 1px solid var(--s-line);
	border-radius: 10px;
}

.theme-card-wrapper--active {
	outline: 2px solid var(--s-mark);
	outline-offset: 1px;
}

.theme-card-face {
	position: relative;
	border-radius: 9px;
	background: var(--s-ground);
	color: var(--s-text);
}

.theme-card {
	position: relative;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 8px;
	box-sizing: border-box;
	width: 100%;
	padding: 24px 8px 12px;
	border: none;
	border-radius: inherit;
	background: transparent;
	color: inherit;
	font: inherit;
	font-size: 12px;
	font-weight: 500;
	line-height: 1.25;
	text-align: center;
	cursor: pointer;
	user-select: none;
}

.theme-card:hover {
	background: var(--s-hover);
}

.theme-card:active,
.theme-card-wrapper--active .theme-card:hover {
	background: var(--s-pressed);
}

.theme-card:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -3px;
}

.theme-card-name {
	max-width: 100%;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.theme-card-swatches {
	display: flex;
	gap: 3px;
}

.theme-card-swatch {
	flex-shrink: 0;
	width: 10px;
	height: 10px;
	border-radius: 3px;
}

.theme-card-check {
	position: absolute;
	top: 6px;
	right: 7px;
}

.theme-card-edit {
	position: absolute;
	top: 1px;
	left: 1px;
	opacity: 0;
	transition: opacity 0.12s;
}

/* Shown with the card under the mouse, and whenever the keyboard is on the card or on it. */
.theme-card-wrapper:hover .theme-card-edit,
.theme-card-wrapper:focus-within .theme-card-edit {
	opacity: 1;
}
</style>
