<template>
	<div
		v-show="isOpen"
		role="search"
		:aria-label="t(copy.landmark)"
		:class="['search-overlay', 'surface-float', `search-overlay--${position}`]"
		@keydown.stop
	>
		<div class="search-overlay__input-row">
			<div class="search-overlay__input-wrapper">
				<input
					ref="inputRef"
					type="text"
					:aria-label="t(copy.input)"
					class="search-overlay__input"
					:class="{ 'search-overlay__input--error': regexError }"
					:placeholder="t(copy.placeholder)"
					:value="query"
					@input="onInput"
					@keydown.enter.exact.prevent="onEnter"
					@keydown.enter.shift.prevent="onShiftEnter"
					@keydown.escape.prevent="$emit('close')"
					@keydown.tab.prevent
					@focus="inputFocused = true"
					@blur="onInputBlur"
				/>
				<span v-if="regexError" class="search-overlay__regex-error">{{ regexError }}</span>

				<!-- History dropdown (SC-15) -->
				<div
					v-if="showHistoryDropdown"
					class="search-overlay__history"
					@mousedown.prevent
				>
					<button
						v-for="entry in history"
						:key="entry.query + (entry.regex ? ':regex' : '')"
						class="search-overlay__history-item surface-row"
						@click="onSelectHistory(entry)"
					>
						<span class="search-overlay__history-query">{{ entry.query }}</span>
						<span v-if="entry.regex" class="search-overlay__history-badge">[.*]</span>
					</button>
				</div>
			</div>

			<span class="search-overlay__match-count">
				{{ displayedMatch }}
			</span>

			<AppButton
				kind="quiet"
				size="small"
				icon
				class="search-overlay__btn"
				:label="t(copy.previous)"
				:disabled="matchCount === 0"
				@click="$emit('find-previous')"
			>
				<AppIcon name="up" />
			</AppButton>
			<AppButton
				kind="quiet"
				size="small"
				icon
				class="search-overlay__btn"
				:label="t(copy.next)"
				:disabled="matchCount === 0"
				@click="$emit('find-next')"
			>
				<AppIcon name="down" />
			</AppButton>

			<span class="search-overlay__separator" />

			<!-- Scope toggle (SC-12): only visible when tab has multiple panes -->
			<AppButton
				v-if="showScopeToggle"
				kind="quiet"
				size="small"
				class="search-overlay__toggle"
				:aria-pressed="scope === 'all'"
				:title="t(scope === 'pane' ? copy.pane : copy.allPanes)"
				@click="$emit('update:scope', scope === 'pane' ? 'all' : 'pane')"
			>
				{{ scope === "pane" ? "1" : t(copy.all) }}
			</AppButton>

			<span v-if="showScopeToggle" class="search-overlay__separator" />

			<AppButton
				kind="quiet"
				size="small"
				class="search-overlay__toggle"
				:aria-pressed="options.caseSensitive"
				:title="t(copy.case)"
				@click="toggleOption('caseSensitive')"
			>
				Aa
			</AppButton>
			<AppButton
				kind="quiet"
				size="small"
				class="search-overlay__toggle"
				:aria-pressed="options.regex"
				:title="t(copy.regex)"
				@click="toggleOption('regex')"
			>
				.*
			</AppButton>
			<AppButton
				kind="quiet"
				size="small"
				class="search-overlay__toggle"
				:aria-pressed="options.wholeWord"
				:title="t(copy.word)"
				@click="toggleOption('wholeWord')"
			>
				W
			</AppButton>

			<span class="search-overlay__separator" />

			<AppButton
				kind="quiet"
				size="small"
				icon
				class="search-overlay__btn search-overlay__btn--close"
				:label="t(copy.close)"
				@click="$emit('close')"
			>
				<AppIcon name="close" />
			</AppButton>
		</div>

		<!-- Cross-pane match indicator (SC-11) -->
		<div
			v-if="matchPane && scope === 'all'"
			class="search-overlay__match-pane"
		>
			{{ t(copy.matchPane, { pane: matchPane }) }}
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, ref, watch, nextTick } from "vue";
import type { SearchHistoryEntry } from "../composables/useSearchHistory.js";
import type { SearchOptions } from "../composables/useTerminalSearch.js";
import type { SearchScope } from "../composables/useMultiPaneSearch.js";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { terminalSearchMessages as copy } from "../i18n/terminal-dialog-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";

// ---------------------------------------------------------------------------
// Props + emits
// ---------------------------------------------------------------------------

const props = withDefaults(
	defineProps<{
		isOpen: boolean;
		matchCount: number;
		currentMatch: number;
		regexError: string | null;
		query: string;
		options: SearchOptions;
		position?: "top-right" | "bottom-right" | "bottom-bar";
		/** Show scope toggle when tab has multiple panes (SC-12). */
		showScopeToggle?: boolean;
		/** Current search scope. */
		scope?: SearchScope;
		/** Name of the pane where the current match is (cross-pane indicator). */
		matchPane?: string | null;
		/** Search history entries for dropdown (SC-15). */
		history?: SearchHistoryEntry[];
	}>(),
	{
		position: "top-right",
		showScopeToggle: false,
		scope: "pane",
		matchPane: null,
		history: () => [],
	},
);

const emit = defineEmits<{
	(e: "search", query: string): void;
	(e: "find-next"): void;
	(e: "find-previous"): void;
	(e: "close"): void;
	(e: "update:options", options: SearchOptions): void;
	(e: "update:scope", scope: SearchScope): void;
	(e: "select-history", entry: SearchHistoryEntry): void;
	(e: "add-to-history", query: string, regex: boolean): void;
}>();

// ---------------------------------------------------------------------------
// Refs
// ---------------------------------------------------------------------------

const inputRef = ref<HTMLInputElement | null>(null);
const inputFocused = ref(false);
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const displayedMatch = computed(() => {
	const match = props.matchCount > 0 ? props.currentMatch : 0;
	return `${formatCount(language.formatLocale, match)}/${formatCount(language.formatLocale, props.matchCount)}`;
});

/** Show history dropdown when input is focused, empty, and history exists. */
const showHistoryDropdown = computed(
	() => inputFocused.value && !props.query && props.history.length > 0,
);

// ---------------------------------------------------------------------------
// Auto-focus when opened
// ---------------------------------------------------------------------------

watch(
	() => props.isOpen,
	async (open) => {
		if (open) {
			await nextTick();
			inputRef.value?.focus();
			inputRef.value?.select();
		}
	},
);

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function onInput(event: Event): void {
	const value = (event.target as HTMLInputElement).value;
	emit("search", value);
}

function onEnter(): void {
	if (props.query) {
		emit("add-to-history", props.query, props.options.regex);
	}
	emit("find-next");
}

function onShiftEnter(): void {
	if (props.query) {
		emit("add-to-history", props.query, props.options.regex);
	}
	emit("find-previous");
}

function onInputBlur(): void {
	inputFocused.value = false;
}

function onSelectHistory(entry: SearchHistoryEntry): void {
	emit("select-history", entry);
	inputFocused.value = false;
}

function toggleOption(key: keyof SearchOptions): void {
	emit("update:options", {
		...props.options,
		[key]: !props.options[key],
	});
}
</script>

<style scoped>
/* ------------------------------------------------------------------ */
/* Base overlay                                                        */
/* ------------------------------------------------------------------ */

.search-overlay {
	position: absolute;
	z-index: 10;
	background: var(--s-ground);
	color: var(--s-text);
	border: 1px solid var(--s-line);
	border-radius: 8px;
	box-shadow: var(--nt-shadow);
	padding: 4px 6px;
	font-size: 12px;
	font-family: inherit;
}

/* ------------------------------------------------------------------ */
/* Position variants                                                   */
/* ------------------------------------------------------------------ */

.search-overlay--top-right {
	top: 4px;
	right: 20px;
}

.search-overlay--bottom-right {
	bottom: 4px;
	right: 20px;
}

.search-overlay--bottom-bar {
	position: sticky;
	bottom: 0;
	left: 0;
	right: 0;
	width: 100%;
	border-radius: 0;
	border-left: none;
	border-right: none;
	border-bottom: none;
}

/* ------------------------------------------------------------------ */
/* Input row layout                                                    */
/* ------------------------------------------------------------------ */

.search-overlay__input-row {
	display: flex;
	/* A pane too narrow for one line takes two: no button is cut. */
	flex-wrap: wrap;
	align-items: center;
	gap: 4px;
}

.search-overlay__input-wrapper {
	position: relative;
	flex: 1;
	min-width: 160px;
}

.search-overlay__input {
	width: 100%;
	padding: 3px 6px;
	font-size: 12px;
	font-family: inherit;
	color: var(--s-text);
	background: transparent;
	border: 1px solid var(--s-line);
	border-radius: 6px;
	outline: none;
	box-sizing: border-box;
}

.search-overlay__input::placeholder {
	color: var(--s-soft);
}

/* Round its line, which tells an error too. */
.search-overlay__input:focus {
	outline: 2px solid var(--s-mark);
	outline-offset: 0;
}

.search-overlay__input--error {
	border-color: var(--s-danger);
}

/* ------------------------------------------------------------------ */
/* Regex error tooltip                                                 */
/* ------------------------------------------------------------------ */

.search-overlay__regex-error {
	position: absolute;
	top: 100%;
	left: 0;
	right: 0;
	margin-top: 2px;
	padding: 3px 6px;
	font-size: 11px;
	color: var(--s-danger);
	background: var(--s-ground);
	border: 1px solid var(--s-danger);
	border-radius: 3px;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	z-index: 11;
}

/* ------------------------------------------------------------------ */
/* Match count                                                         */
/* ------------------------------------------------------------------ */

.search-overlay__match-count {
	color: var(--s-soft);
	font-size: 11px;
	min-width: 36px;
	text-align: center;
	flex-shrink: 0;
	user-select: none;
}

/* ------------------------------------------------------------------ */
/* Cross-pane match indicator                                          */
/* ------------------------------------------------------------------ */

.search-overlay__match-pane {
	padding: 2px 6px;
	font-size: 10px;
	color: var(--s-soft);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

/* Toggles: Aa, .*, W, scope. */
.search-overlay__toggle {
	min-width: 24px;
	padding: 0 4px;
	flex-shrink: 0;
}

/* ------------------------------------------------------------------ */
/* Separator                                                           */
/* ------------------------------------------------------------------ */

.search-overlay__separator {
	width: 1px;
	height: 16px;
	background: var(--s-line);
	flex-shrink: 0;
}

/* ------------------------------------------------------------------ */
/* History dropdown (SC-15)                                            */
/* ------------------------------------------------------------------ */

.search-overlay__history {
	position: absolute;
	top: 100%;
	left: 0;
	right: 0;
	margin-top: 2px;
	/* Within the terminal area (TerminalPane.vue), less a bar of two lines. */
	max-height: min(200px, calc(100cqh - 72px));
	overflow-y: auto;
	background: var(--s-ground);
	border: 1px solid var(--s-line);
	border-radius: 3px;
	box-shadow: var(--nt-shadow);
	z-index: 12;
}

/* A bar at the bottom of the pane opens them above it, where the pane shows them. */
.search-overlay--bottom-right :is(.search-overlay__regex-error, .search-overlay__history),
.search-overlay--bottom-bar :is(.search-overlay__regex-error, .search-overlay__history) {
	top: auto;
	bottom: 100%;
	margin: 0 0 2px;
}

.search-overlay__history-item {
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
	padding: 4px 6px;
	border: none;
	font-size: 11px;
	font-family: inherit;
	text-align: left;
	cursor: pointer;
	transition: background 0.1s;
}

.search-overlay__history-query {
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.search-overlay__history-badge {
	flex-shrink: 0;
	font-size: 9px;
	font-weight: 700;
	color: var(--s-soft);
	padding: 0 3px;
	border: 1px solid var(--s-soft);
	border-radius: 2px;
	line-height: 1.4;
}
</style>
