<template>
	<div @mouseenter="show" @mouseleave="onLeave">
		<button
			ref="entry"
			type="button"
			class="app-menu-item"
			role="menuitem"
			aria-haspopup="menu"
			:aria-expanded="open"
			tabindex="-1"
			@click="onClick"
			@keydown.right.stop.prevent="enter"
		>
			<span class="app-menu-item__text">{{ label }}</span>
			<AppIcon name="right" />
		</button>
		<div
			v-if="open"
			ref="submenu"
			class="app-menu app-float"
			:class="{ 'app-menu--inline': placement.inline.value }"
			role="menu"
			:aria-label="label"
			:style="placement.style.value"
			@keydown.left.stop.prevent="leave"
			@keydown.esc.stop.prevent="leave"
		>
			<slot />
		</div>
	</div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { usableEntries } from "../composables/openMenu.js";
import { useSubmenuPlacement } from "../composables/useMenuPlacement.js";
import AppIcon from "./AppIcon.vue";

/**
 * An entry of an `AppMenu` that opens more entries (#1378): under the pointer, or with Right,
 * Enter or Space, the keyboard then going in it; Left and Escape come back out. The pointer
 * leaving closes it, but while the keyboard is in it.
 */
defineProps<{ label: string }>();

const open = ref(false);
const entry = ref<HTMLElement | null>(null);
const submenu = ref<HTMLElement | null>(null);
const placement = useSubmenuPlacement({ open: () => open.value, entry, submenu });
let placed = Promise.resolve();

function show(): Promise<void> {
	if (!open.value) {
		open.value = true;
		placed = placement.place();
	}
	return placed;
}

async function enter(): Promise<void> {
	await show();
	if (submenu.value !== null) usableEntries(submenu.value)[0]?.focus();
}

/** A key on the entry clicks it without a pointer. */
function onClick(event: MouseEvent): void {
	if (event.detail === 0) void enter();
	else void show();
}

function leave(): void {
	open.value = false;
	entry.value?.focus();
}

function onLeave(): void {
	if (submenu.value?.contains(document.activeElement) !== true) open.value = false;
}
</script>
