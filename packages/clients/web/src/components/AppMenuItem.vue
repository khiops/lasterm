<template>
	<button
		type="button"
		class="app-menu-item"
		:class="{ 'app-menu-item--danger': danger }"
		:role="checked === undefined ? 'menuitem' : keepOpen ? 'menuitemcheckbox' : 'menuitemradio'"
		:aria-checked="checked"
		tabindex="-1"
		:disabled="disabled"
		@click="onClick"
	>
		<span v-if="checked !== undefined" class="app-menu-item__tick">
			<AppIcon v-if="checked" name="check" />
		</span>
		<span class="app-menu-item__text"><slot /></span>
		<span v-if="keys" class="app-menu-item__keys">{{ keys }}</span>
	</button>
</template>

<script setup lang="ts">
import { inject } from "vue";
import { MENU_KEY } from "../composables/openMenu.js";
import AppIcon from "./AppIcon.vue";

/**
 * An entry of an `AppMenu` (#1378), which it closes before it says `choose`.
 *
 * - `danger`: ends or deletes something.
 * - `checked`: one choice of several, ticked when it is the present one; with `keepOpen`, a choice
 *   of its own, ticked or not beside the others.
 * - `keys`: the shortcut that does the same, written after the text.
 * - `keepOpen`: leaves the menu open, for an entry that turns into something else in it, or that is
 *   ticked with others.
 */
const props = withDefaults(
	defineProps<{
		disabled?: boolean;
		danger?: boolean;
		checked?: boolean | undefined;
		keys?: string | null | undefined;
		keepOpen?: boolean;
	}>(),
	{ checked: undefined, keys: undefined },
);
const emit = defineEmits<{ choose: [] }>();
const menu = inject(MENU_KEY);

function onClick(): void {
	if (!props.keepOpen) menu?.choose();
	emit("choose");
}
</script>
