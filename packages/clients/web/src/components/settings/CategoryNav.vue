<template>
	<nav ref="navEl" class="category-nav" :aria-label="message(language.locale, settingsNavigationMessages.categories)">
		<div
			v-for="group in groups"
			:key="group.id"
			class="category-group"
			role="group"
			:aria-labelledby="`${headingId}-${group.id}`"
		>
			<h3 :id="`${headingId}-${group.id}`" class="category-heading">
				{{ message(language.locale, settingsGroupMessages[group.id]) }}
			</h3>
			<button
				v-for="cat in group.categories"
				:key="cat.id"
				type="button"
				class="category-item surface-row"
				:class="{ 'surface-row--selected': modelValue === cat.id }"
				:data-category-id="cat.id"
				:tabindex="cat.id === modelValue ? 0 : -1"
				:aria-current="modelValue === cat.id ? 'page' : undefined"
				@click="emit('update:modelValue', cat.id)"
				@keydown="onKeydown($event, cat.id)"
			>
				{{ message(language.locale, settingsCategoryMessages[cat.id]) }}
			</button>
		</div>
	</nav>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { message } from "../../i18n/messages.js";
import {
	settingsCategoryMessages,
	settingsGroupMessages,
	settingsNavigationMessages,
} from "../../i18n/settings-navigation-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import type { Scope } from "../../stores/settings.js";
import { listMove } from "../../utils/focus-zones.js";
import { getVisibleSettingsCategories, groupedSettingsCategories } from "./settingsCategories.js";

const props = defineProps<{
	modelValue: string;
	scope: Scope;
	showDesktop?: boolean;
}>();

const emit = defineEmits<{
	"update:modelValue": [value: string];
	/** → or Enter on a category: the keyboard goes into its detail (#637). */
	"enter-detail": [];
}>();

const language = useDisplayLanguageStore();
const navEl = ref<HTMLElement | null>(null);
const headingId = `settings-group-${useId()}`;

const visibleCategories = computed(() =>
	getVisibleSettingsCategories(props.scope, props.showDesktop === true),
);
const groups = computed(() => groupedSettingsCategories(visibleCategories.value));

// Auto-select first visible category if the active one becomes hidden after scope change
watch(
	visibleCategories,
	(cats) => {
		if (cats.length > 0 && !cats.some((c) => c.id === props.modelValue)) {
			emit("update:modelValue", cats[0]!.id);
		}
	},
	{ immediate: true },
);

/** Give the keyboard to a category's item. */
function focusCategory(id: string): void {
	const items = navEl.value?.querySelectorAll<HTMLElement>("[data-category-id]") ?? [];
	[...items].find((item) => item.dataset.categoryId === id)?.focus();
}

/**
 * The menu from the keyboard (#637): one category takes Tab, and ↑ and ↓ move between them,
 * showing each one as they go; Home and End go to the first and the last. → or Enter goes into
 * the category's detail.
 */
function onKeydown(event: KeyboardEvent, id: keyof typeof settingsCategoryMessages): void {
	if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
	if (event.key === "ArrowRight" || event.key === "Enter") {
		event.preventDefault();
		emit("enter-detail");
		return;
	}
	const ids = visibleCategories.value.map((cat) => cat.id);
	const next = listMove(ids.length, ids.indexOf(id), event.key, "vertical");
	if (next === null) return;
	event.preventDefault();
	const target = ids[next];
	if (target === undefined) return;
	emit("update:modelValue", target);
	void nextTick(() => focusCategory(target));
}
</script>

<style scoped>
.category-nav {
	flex: 1;
	min-height: 0;
	padding: 0 8px 8px;
	overflow-y: auto;
	scrollbar-width: thin;
	scrollbar-color: var(--s-edge) transparent;
}

.category-heading {
	margin: 0;
	padding: 11px 10px 3px;
	color: var(--s-soft);
	font-size: 12px;
	font-weight: 600;
}

.category-group:first-child .category-heading {
	padding-top: 6px;
}

.category-item {
	position: relative;
	display: block;
	width: 100%;
	min-height: 28px;
	padding: 4px 10px;
	border: none;
	border-radius: 8px;
	font: inherit;
	text-align: left;
	overflow-wrap: anywhere;
	cursor: pointer;
}

.category-item.surface-row--selected {
	font-weight: 500;
}

.category-item.surface-row--selected::before {
	content: "";
	position: absolute;
	top: 7px;
	bottom: 7px;
	left: 2px;
	width: 3px;
	border-radius: 2px;
	background: var(--s-mark);
}

/* Inside: the list scrolls, and would cut a ring drawn outside. */
.category-item:focus-visible {
	outline-offset: -2px;
}
</style>
