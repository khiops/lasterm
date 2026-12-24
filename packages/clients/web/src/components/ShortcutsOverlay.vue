<template>
	<Teleport to="body">
		<!-- Above Settings (900), the palette (1000), and modal questions or Host (10000): when this
		     help owns the keyboard, it must also be the one on screen. -->
		<DialogFrame
			v-if="overlay.isOpen.value"
			ref="frame"
			class="shortcuts-dialog"
			role="dialog"
			aria-modal="true"
			:title="copy(shortcutMessages.title)"
			:layer="10100"
			:width="560"
			:close-label="copy(shortcutMessages.close)"
			@close="overlay.close"
			@backdrop="overlay.close"
			@keydown="onKeydown"
		>
			<template #top>
				<div class="shortcuts-search">
					<input
						ref="searchEl"
						v-model="query"
						type="search"
						class="shortcuts-search-input app-field"
						:placeholder="copy(shortcutMessages.search)"
						:aria-label="copy(shortcutMessages.search)"
						autocomplete="off"
						spellcheck="false"
					/>
				</div>
			</template>

			<!-- Focusable, so that the keyboard can scroll it. -->
			<div class="shortcuts-list" tabindex="0" role="region" :aria-label="copy(shortcutMessages.list)">
				<section v-for="group in shownGroups" :key="group.name" class="shortcuts-group">
					<h3 class="shortcuts-group-title">{{ group.name }}</h3>
					<dl class="shortcuts-rows">
						<div
							v-for="row in group.rows"
							:key="row.key"
							class="shortcuts-row"
							:data-shortcut-id="row.kind === 'chord' ? row.id : undefined"
						>
							<dt class="shortcuts-name">{{ row.name }}</dt>
							<dd class="shortcuts-keys">
								<template v-if="row.kind === 'chord'">
									<kbd v-for="cap in row.chord" :key="cap" class="shortcuts-cap">{{ cap }}</kbd>
									<span v-if="row.outsideTerminal" class="shortcuts-alias">
										(<kbd v-for="cap in row.outsideTerminal" :key="cap" class="shortcuts-cap">{{ cap }}</kbd>
										{{ copy(shortcutMessages.outside) }})
									</span>
								</template>
								<KeyHints v-else :hints="row.hints" :locale="language.locale" class="shortcuts-hints" />
							</dd>
						</div>
					</dl>
				</section>
				<p v-if="shownGroups.length === 0" class="shortcuts-empty">
					{{ message(language.locale, shortcutMessages.empty, { query }) }}
				</p>
			</div>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
/**
 * Every shortcut in one place (#639): the actions of the shortcut table (utils/app-shortcuts.ts),
 * grouped General, Tabs, Panes, Areas and Settings, and the keys that work inside the zones and
 * inside Settings, from the same source as the key hints (utils/key-hints.ts). A search field
 * filters the list. A modal dialog: the keyboard goes into it, Esc closes it, and the keyboard
 * goes back where it was.
 */
import { computed, ref, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { useShortcutsOverlay } from "../composables/useShortcutsOverlay.js";
import { message, type LocalizedMessage } from "../i18n/messages.js";
import { shortcutMessages } from "../i18n/shortcut-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import {
	filterShortcutGroups,
	localizedShortcutGroups,
} from "../utils/key-hints.js";
import DialogFrame from "./DialogFrame.vue";
import KeyHints from "./KeyHints.vue";

const overlay = useShortcutsOverlay();
const language = useDisplayLanguageStore();
const copy = (key: LocalizedMessage) => message(language.locale, key);

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const searchEl = ref<HTMLInputElement | null>(null);
const query = ref("");

// An action behind a switch that is off (the files panel's, #835) is not listed.
const shownGroups = computed(() =>
	filterShortcutGroups(localizedShortcutGroups(language.locale), query.value, language.locale),
);

// Each opening starts from the whole list.
watch(overlay.isOpen, (open) => {
	if (open) query.value = "";
});

const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => overlay.isOpen.value,
	root: dialogEl,
	close: overlay.close,
	initial: () => searchEl.value,
});
</script>

<style scoped>
/* The frame's card and content are drawn by the frame: reached through it. The card keeps its
   height while the search filters, and the list scrolls, which the keyboard reaches. */
:deep(.shortcuts-dialog) {
	height: min(680px, 100%);
}

:deep(.shortcuts-dialog .dialog-frame__content) {
	display: flex;
	flex-direction: column;
	padding: 0;
	overflow: hidden;
}

.shortcuts-search {
	flex-shrink: 0;
	padding: 12px 20px;
}

.shortcuts-search-input {
	width: 100%;
	height: 36px;
	font-size: 13px;
}

.shortcuts-list {
	flex: 1;
	min-height: 0;
	padding: 0 20px 16px;
	overflow-y: auto;
}

.shortcuts-list:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
}

.shortcuts-group + .shortcuts-group {
	margin-top: 18px;
}

.shortcuts-group-title {
	margin: 0 0 4px;
	font-size: 13px;
	font-weight: 600;
}

.shortcuts-rows {
	margin: 0;
}

.shortcuts-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 2px 16px;
	padding: 5px 0;
}

.shortcuts-row + .shortcuts-row {
	border-top: 1px solid var(--s-line);
}

.shortcuts-keys {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: flex-end;
	gap: 4px;
	margin: 0 0 0 auto;
	color: var(--s-soft);
	font-size: 12px;
	text-align: right;
}

.shortcuts-cap {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
	min-width: 22px;
	height: 22px;
	padding: 0 6px;
	border: 1px solid var(--s-line);
	border-radius: 6px;
	color: var(--s-text);
	font-family: ui-monospace, monospace;
	font-size: 11px;
	line-height: 1;
}

.shortcuts-alias {
	display: inline-flex;
	align-items: center;
	gap: 4px;
}

.shortcuts-hints {
	justify-content: flex-end;
}

/* A long one goes on to the next line, where the strip keeps each on one. */
.shortcuts-hints :deep(.key-hint) {
	white-space: normal;
}

.shortcuts-empty {
	margin: 16px 0;
	color: var(--s-soft);
	text-align: center;
}
</style>
