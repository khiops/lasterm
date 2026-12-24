<template>
	<button
		type="button"
		class="app-button"
		:class="[`app-button--${kind}`, `app-button--${size}`, { 'app-button--icon': icon }]"
		:disabled="disabled"
		:aria-label="label"
		:title="icon ? label : undefined"
	>
		<slot />
	</button>
</template>

<script setup lang="ts">
/**
 * The one button of the window (#1378). It takes the colours of the surface it sits on
 * (`surface-*`, base.css), so it needs none of its own.
 *
 * - `main`: the action to take, at most one per card or dialog; `quiet`: nothing until hovered;
 *   `danger`: destroys something; `ordinary`: any other.
 * - `small`, `medium` and `large` are 24, 30 and 36 px high.
 * - `icon`: a square holding a drawing alone, which `label` then names and explains on hover.
 * - `aria-pressed="true"` keeps it lit, outlined in the accent.
 */
type Base = {
	kind?: "main" | "ordinary" | "quiet" | "danger";
	size?: "small" | "medium" | "large";
	disabled?: boolean;
};

withDefaults(defineProps<Base & ({ icon: true; label: string } | { icon?: false; label?: string | undefined })>(), {
	kind: "ordinary",
	size: "medium",
	disabled: false,
	label: undefined,
});
</script>

<style scoped>
.app-button {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 6px;
	flex-shrink: 0;
	box-sizing: border-box;
	height: 30px;
	padding: 0 12px;
	/* Seen in forced colours only, where the system draws every border. */
	border: 1px solid transparent;
	border-radius: 8px;
	background: var(--s-hover);
	color: var(--s-text);
	font: inherit;
	font-size: 12px;
	font-style: normal;
	font-weight: 500;
	line-height: 1;
	letter-spacing: normal;
	white-space: nowrap;
	cursor: pointer;
	transition: background 0.1s;
}

.app-button:hover {
	background: var(--s-selected);
}

.app-button:active {
	background: var(--s-pressed);
}

.app-button--small {
	height: 24px;
	padding: 0 8px;
	border-radius: 6px;
	font-size: 11px;
}

.app-button--large {
	height: 36px;
	padding: 0 16px;
	font-size: 13px;
}

.app-button--main {
	background: var(--s-main);
	color: var(--s-main-text);
}

.app-button--main:hover {
	background: var(--s-main-hover);
}

.app-button--main:active {
	background: var(--s-main-pressed);
}

.app-button--quiet {
	background: transparent;
	color: var(--s-soft);
}

.app-button--quiet:hover {
	background: var(--s-hover);
	color: var(--s-text);
}

.app-button--quiet:active {
	background: var(--s-pressed);
}

/* In a row that shows a wash of its own, the button takes the ground first: washes never add up. */
.surface-row .app-button--quiet:hover {
	background: linear-gradient(var(--s-selected), var(--s-selected)) var(--s-ground);
}

.surface-row .app-button--quiet:active {
	background: linear-gradient(var(--s-pressed), var(--s-pressed)) var(--s-ground);
}

.app-button--danger {
	background: var(--s-danger-rest);
	color: var(--s-danger);
}

.app-button--danger:hover {
	background: var(--s-danger-hover);
}

.app-button--danger:active {
	background: var(--s-danger-pressed);
}

.app-button[aria-pressed="true"] {
	background: var(--s-selected);
	color: var(--s-text);
	border-color: var(--s-mark);
}

.app-button[aria-pressed="true"]:hover,
.app-button[aria-pressed="true"]:active {
	background: var(--s-pressed);
}

.app-button--icon {
	width: 30px;
	padding: 0;
}

.app-button--icon.app-button--small {
	width: 24px;
}

.app-button--icon.app-button--large {
	width: 36px;
}

.app-button:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 0;
}

.app-button:disabled {
	background: transparent;
	color: var(--s-disabled);
	cursor: default;
}
</style>
