<template>
	<Teleport to="body">
		<div
			v-if="palette.isOpen.value"
			class="palette-overlay"
			@mousedown.self="palette.close"
		>
			<div
				ref="cardRef"
				class="palette-card surface-float"
				role="dialog"
				:aria-label="t(copy.palette)"
				aria-modal="true"
				data-own-shortcut="palette.open"
				@keydown="onKeydown"
			>
				<!-- Search input -->
				<div class="palette-search">
					<AppIcon name="search" class="palette-search-icon" />
					<input
						ref="inputRef"
						v-model="localQuery"
						class="palette-input"
						type="text"
						:placeholder="t(copy.paletteSearch)"
						autocomplete="off"
						spellcheck="false"
						@input="palette.search(localQuery)"
						@keydown.up.prevent="palette.moveUp"
						@keydown.down.prevent="palette.moveDown"
						@keydown.enter.prevent="(e: KeyboardEvent) => palette.executeSelected({ switchOnly: e.shiftKey })"
						@keydown.esc.prevent="palette.close"
					/>
				</div>

				<!-- Results list -->
				<div
					v-if="palette.results.value.length > 0"
					class="palette-results"
					role="listbox"
				>
					<template v-for="row in displayRows" :key="row.key">
						<div
							v-if="row.kind === 'heading'"
							class="palette-group-label"
							:class="{ 'palette-group-label--sub': row.sub }"
						>{{ row.label }}</div>
						<button
							v-else
							class="palette-item surface-row"
							:class="{ 'surface-row--selected selected': row.index === palette.selectedIndex.value }"
							role="option"
							:aria-selected="row.index === palette.selectedIndex.value"
							type="button"
							@click="(e: MouseEvent) => palette.execute(row.item, { switchOnly: e.shiftKey })"
							@mouseenter="palette.selectedIndex.value = row.index"
						>
							<!-- A host: the empty pane's row, grouped as the rail groups it (#625). -->
							<HostPickRow
								v-if="row.host"
								:host="row.host"
								:status="hostRows.status(row.host.id)"
								:address="hostRows.address(row.host)"
								:count="hostRows.count(row.host.id)"
								:action="statusAction(hostRows.status(row.host.id), language.locale)"
								:hint="row.index === palette.selectedIndex.value ? t(copy.paletteHostKeys) : null"
							/>
							<template v-else>
								<span class="palette-item-icon" aria-hidden="true">
									<img v-if="row.item.iconUrl" :src="row.item.iconUrl" class="palette-icon-img" />
									<template v-else-if="row.item.emoji">{{ row.item.emoji }}</template>
									<AppIcon v-else :name="row.item.icon" />
								</span>
								<span class="palette-item-text">
									<span class="palette-item-label">{{ row.item.label }}</span>
									<span v-if="row.item.description" class="palette-item-desc">{{ row.item.description }}</span>
								</span>
								<span v-if="typeOf(row) !== null" class="palette-item-type">{{ typeOf(row) }}</span>
								<span v-if="row.item.shortcut" class="palette-item-shortcut">
									{{ row.item.shortcut }}
								</span>
							</template>
						</button>
					</template>
				</div>

				<!-- Empty state -->
				<div v-else class="palette-empty">{{ t(copy.paletteNoResults, { query: localQuery }) }}</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import type { Host } from "@lasterm/shared";
import { ref, watch, nextTick, computed } from "vue";
import { statusAction } from "../composables/hostPicker.js";
import {
	type PaletteRow,
	paletteRows,
	useCommandPalette,
} from "../composables/useCommandPalette.js";
import { useHostRows } from "../composables/useHostRows.js";
import { hostPickerMessages as copy } from "../i18n/host-picker-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { trapTab } from "../utils/focusable.js";
import AppIcon from "./AppIcon.vue";
import HostPickRow from "./HostPickRow.vue";

const palette = useCommandPalette();
const hostRows = useHostRows();

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);

const inputRef = ref<HTMLInputElement | null>(null);
const cardRef = ref<HTMLElement | null>(null);
const localQuery = ref("");

function onKeydown(event: KeyboardEvent): void {
	trapTab(event, cardRef.value);
}

// Auto-focus input whenever the palette opens
watch(
	() => palette.isOpen.value,
	async (open) => {
		if (open) {
			localQuery.value = "";
			await nextTick();
			inputRef.value?.focus();
		}
	},
);

// ── Grouping ──────────────────────────────────────────────────────────────────

type DisplayRow =
	| Extract<PaletteRow, { kind: "heading" }>
	| (Extract<PaletteRow, { kind: "item" }> & { host: Host | null });

/**
 * The list as shown, in the order ↑ and ↓ walk: recent items first under
 * "Recent" (SC-21), then each type under its heading, the hosts under their
 * rail headings as well (#625).
 */
const displayRows = computed((): DisplayRow[] =>
	paletteRows(palette.results.value, palette.recentResults.value.length, language.locale).map((row) =>
		row.kind === "heading"
			? row
			: {
					...row,
					host:
						row.item.type === "host" ? (hostRows.host(row.item.payload as string) ?? null) : null,
				},
	),
);

/** What a row is, where its heading does not say it: under "Recent", save for an action. */
function typeOf(row: Extract<DisplayRow, { kind: "item" }>): string | null {
	if (row.index >= palette.recentResults.value.length || row.item.type === "action") return null;
	return t(copy[row.item.type]);
}
</script>

<style scoped>
/* ── Overlay ──────────────────────────────────────────────────────────────── */
.palette-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay);
	display: flex;
	align-items: flex-start;
	justify-content: center;
	padding-top: 80px;
	z-index: 1000;
}

/* ── Card ─────────────────────────────────────────────────────────────────── */
.palette-card {
	background: var(--s-ground);
	color: var(--s-text);
	border: 1px solid var(--s-line);
	border-radius: 12px;
	box-shadow: var(--nt-shadow);
	width: 560px;
	max-width: calc(100vw - 32px);
	overflow: hidden;
	display: flex;
	flex-direction: column;
}

/* ── Search row ───────────────────────────────────────────────────────────── */
.palette-search {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 12px 16px;
	border-bottom: 1px solid var(--s-line);
}

/* The field is the whole row: its ring goes round it, inside the card's corners. */
.palette-search:focus-within {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
	border-radius: 11px 11px 0 0;
}

.palette-search-icon {
	flex-shrink: 0;
	color: var(--s-soft);
}

.palette-input {
	flex: 1;
	background: transparent;
	border: none;
	outline: none;
	color: var(--s-text);
	font-size: 15px;
	font-family: inherit;
	caret-color: var(--s-text);
}

.palette-input::placeholder {
	color: var(--s-soft);
}

/* ── Results list ─────────────────────────────────────────────────────────── */
.palette-results {
	max-height: 360px;
	overflow-y: auto;
	padding: 4px 6px 6px;
	scrollbar-width: thin;
	scrollbar-color: var(--nt-scrollbar-thumb) transparent;
}

.palette-results::-webkit-scrollbar {
	width: 6px;
}

.palette-results::-webkit-scrollbar-track {
	background: transparent;
}

.palette-results::-webkit-scrollbar-thumb {
	background: var(--nt-scrollbar-thumb);
	border-radius: 3px;
}

/* ── Group label ──────────────────────────────────────────────────────────── */
.palette-group-label {
	padding: 8px 10px 2px;
	font-size: 12px;
	font-weight: 600;
	color: var(--s-soft);
	user-select: none;
}

/* A host's rail heading, under "Hosts" (#625). */
.palette-group-label--sub {
	padding: 4px 10px 2px 18px;
	font-size: 11px;
}

/* ── Result item ──────────────────────────────────────────────────────────── */
.palette-item {
	display: flex;
	align-items: center;
	gap: 10px;
	width: 100%;
	padding: 7px 10px;
	border: none;
	border-radius: 8px;
	cursor: pointer;
	text-align: left;
	font-size: 13px;
	font-family: inherit;
	transition: background 0.08s;
}

.palette-item.selected {
	box-shadow: inset 0 0 0 1px var(--s-mark);
}

.palette-item-icon {
	font-size: 14px;
	flex-shrink: 0;
	width: 20px;
	height: 20px;
	text-align: center;
	display: flex;
	align-items: center;
	justify-content: center;
}

.palette-icon-img {
	width: 18px;
	height: 18px;
	border-radius: 4px;
	object-fit: cover;
}

.palette-item-text {
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
}

.palette-item-label {
	color: var(--s-text);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.palette-item-desc {
	font-size: 11px;
	color: var(--s-soft);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.palette-item-type {
	font-size: 11px;
	color: var(--s-soft);
	flex-shrink: 0;
}

/* ── Shortcut hint ────────────────────────────────────────────────────────── */
.palette-item-shortcut {
	font-size: 11px;
	color: var(--s-soft);
	font-family: ui-monospace, monospace;
	flex-shrink: 0;
}

/* ── Empty state ──────────────────────────────────────────────────────────── */
.palette-empty {
	padding: 24px 16px;
	text-align: center;
	color: var(--s-soft);
	font-size: 13px;
}
</style>
