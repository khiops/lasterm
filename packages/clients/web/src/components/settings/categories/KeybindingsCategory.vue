<template>
	<div class="keybindings-category">
		<p class="keybindings-description">
			{{ t(editCopy.intro) }}
		</p>
		<p v-if="store.status !== 'ready'" class="keybinding-status" role="status">{{ t(editCopy[store.status]) }}</p>
		<p v-if="store.snapshot?.diagnostic" class="keybinding-status" role="status">{{ store.snapshot.diagnostic }}</p>
		<p v-if="!isActionOffered('files.toggle') && store.operations['files.toggle']" class="keybinding-status" role="status">
			{{ actionName('files.toggle') }} · {{ resultText('files.toggle') }}
		</p>
		<!-- The overlay lists these too, with the keys inside each area, and searches them (#639). -->
		<button type="button" class="keybindings-overlay-link" @click="shortcutsOverlay.open()">
			{{ message(language.locale, keybindingCategoryMessages.searchAll) }}
			<span class="keybinding-keys">
				<kbd v-for="k in shortcutKeys('help.shortcuts')" :key="k">{{ k }}</kbd>
			</span>
		</button>
		<div
			v-for="group in keybindingGroups"
			:key="group.name"
			class="keybinding-group"
		>
			<h3 class="keybinding-group-title">{{ message(language.locale, groupTitles[group.name]) }}</h3>
			<div
				v-for="binding in group.bindings"
				:key="binding.id"
				class="keybinding-row"
			>
				<span class="keybinding-label">{{ binding.label }}</span>
				<div class="keybinding-keys">
					<kbd v-for="k in binding.keys" :key="k">{{ k }}</kbd>
					<span v-if="binding.action && store.snapshot && !binding.keys.length" class="keybinding-state">{{ t(editCopy.disabled) }}</span>
					<span v-if="binding.outsideTerminal" class="keybinding-alias">
						(<kbd v-for="k in binding.outsideTerminal" :key="k">{{ k }}</kbd>
						{{ ` ${message(language.locale, shortcutMessages.outside)})` }}
					</span>
				</div>
				<div v-if="binding.action" class="keybinding-actions">
					<button v-for="control in controls" :key="control.kind" type="button" class="keybinding-action"
						:aria-label="`${t(editCopy[control.kind])}: ${binding.label}`" :title="t(editCopy[control.kind])"
						:disabled="(!canEdit(binding.action) && !keepsReturnFocus(binding.action, control.kind)) || (control.kind === 'disable' && !binding.keys.length)"
						:aria-disabled="keepsReturnFocus(binding.action, control.kind) && !canEdit(binding.action) ? true : undefined"
						@click="operate(binding.action, control.kind, $event)">
						<svg viewBox="0 0 24 24" aria-hidden="true"><path :d="control.path" /></svg>
					</button>
				</div>
				<p v-if="binding.action && store.operations[binding.action]" class="keybinding-status keybinding-row-result" role="status">
					{{ resultText(binding.action) }}
				</p>
			</div>
		</div>
	</div>
	<Teleport to="body">
		<div v-if="draft" class="keybinding-backdrop">
			<!-- biome-ignore lint/a11y/noNoninteractiveElementInteractions: the modal traps Tab and handles Escape -->
			<div ref="recorderRoot" class="keybinding-recorder" role="dialog" aria-modal="true"
				aria-labelledby="keybinding-recorder-title" aria-describedby="keybinding-recorder-prompt"
				@keydown="onRecorderKeydown">
				<h3 id="keybinding-recorder-title">{{ actionName(draft.id) }}</h3>
				<p id="keybinding-recorder-prompt">{{ t(editCopy.capture) }}</p>
				<div class="keybinding-preview" aria-live="polite">
					<kbd v-for="part in draft.label" :key="part">{{ part }}</kbd>
				</div>
				<p v-if="draft.problem" class="keybinding-status" role="status">{{ draft.problem }}</p>
				<p v-if="store.operations[draft.id] && !draft.problem" class="keybinding-status" role="status">{{ resultText(draft.id) }}</p>
				<div class="keybinding-recorder-actions">
					<button type="button" class="btn btn-secondary" @click="closeRecorder">{{ t(dialogActions.cancel) }}</button>
					<button type="button" class="btn btn-primary" :disabled="!draft.value || !!draft.problem || !canEdit(draft.id)"
						@click="saveDraft">{{ t(profileFormMessages.save) }}</button>
				</div>
			</div>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
// The app's shortcuts are shown from the table the window and the terminals read (#631, #637),
// under the names it gives them (#639).
import { validateShortcutOverrides } from "@lasterm/shared";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { useModalFocus } from "../../../composables/useModalFocus.js";
import { useShortcutsOverlay } from "../../../composables/useShortcutsOverlay.js";
import { dialogActions } from "../../../i18n/dialog-messages.js";
import { keybindingEditMessages as editCopy } from "../../../i18n/keybinding-edit-messages.js";
import { type LocalizedMessage, message } from "../../../i18n/messages.js";
import { profileFormMessages } from "../../../i18n/profile-form-messages.js";
import { keybindingCategoryMessages } from "../../../i18n/settings-category-messages.js";
import { settingsCategoryMessages } from "../../../i18n/settings-navigation-messages.js";
import { shortcutGroupMessages, shortcutMessages } from "../../../i18n/shortcut-messages.js";
import { terminalSearchMessages } from "../../../i18n/terminal-dialog-messages.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { useKeybindingsStore } from "../../../stores/keybindings.js";
import {
	APP_SHORTCUT_NAMES,
	type AppActionId,
	capsOf,
	isActionOffered,
	matchingShortcuts,
	outsideTerminalKeys,
	shortcutKeys,
	TAB_NUMBERS,
} from "../../../utils/app-shortcuts.js";
import { localizedShortcutGroups } from "../../../utils/key-hints.js";
import { topModalDialog } from "../../../utils/focusable.js";
import { captureShortcut } from "../../../utils/shortcut-capture.js";
import { installShortcutRecorder } from "../../../utils/shortcut-presses.js";

const shortcutsOverlay = useShortcutsOverlay();
const language = useDisplayLanguageStore();
const store = useKeybindingsStore();
const t = (text: LocalizedMessage, values?: Record<string, string>) => message(language.locale, text, values);
const controls = [
	{ kind: "change", path: "m13.5 6.5 4 4M4 20l5-.9L20 8l-4-4L4.9 15Z" },
	{ kind: "disable", path: "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM6.4 6.4l11.2 11.2" },
	{ kind: "reset", path: "M5 10a8 8 0 1 1 1 7M5 4v6h6" },
] as const;
const draft = ref<{ id: AppActionId; value: string | null; label: string[]; problem: string | null } | null>(null);
const recorderRoot = ref<HTMLElement | null>(null);
let returnTo: HTMLElement | null = null;
let returnCategory: HTMLElement | null = null;
const returnAction = ref<AppActionId | null>(null);

function closeRecorder(): void {
	draft.value = null;
}

const { onKeydown: modalKeydown } = useModalFocus({
	open: () => draft.value !== null,
	root: recorderRoot,
	close: closeRecorder,
	raiseOnOpen: true,
	fallback: () => returnTo?.isConnected ? returnTo : returnCategory,
});

function actionName(id: AppActionId): string {
	return shortcutLabels.value.get(id) ?? APP_SHORTCUT_NAMES[id];
}

function canEdit(id: AppActionId): boolean {
	return store.status === "ready" && store.operations[id]?.kind !== "pending";
}

function keepsReturnFocus(id: AppActionId, kind: (typeof controls)[number]["kind"]): boolean {
	return kind === "change" && returnAction.value === id;
}

function operate(id: AppActionId, kind: (typeof controls)[number]["kind"], event: MouseEvent): void {
	if (!canEdit(id)) return;
	if (kind !== "change") {
		void store.save(id, kind === "disable" ? "none" : null);
		return;
	}
	returnTo = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
	returnAction.value = id;
	const panel = returnTo?.closest(".settings-panel");
	returnCategory = panel?.querySelector<HTMLElement>('[aria-current="page"]') ?? null;
	delete store.operations[id];
	draft.value = { id, value: null, label: [], problem: null };
}

function resultText(id: AppActionId): string {
	const result = store.operations[id];
	if (!result) return "";
	switch (result.kind) {
		case "pending": return t(editCopy.saving);
		case "confirmed": return t(editCopy.saved);
		case "unknown": return t(editCopy.unknown);
		case "refused": return result.detail ?? t(editCopy.refused);
	}
}

function recordKey(event: KeyboardEvent): boolean {
	const current = draft.value;
	if (!current || event.isComposing || event.getModifierState?.("AltGraph") ||
		topModalDialog() !== recorderRoot.value) return false;
	const noChord = !event.ctrlKey && !event.altKey && !event.metaKey;
	if (noChord && event.key === "Escape") {
		closeRecorder();
		return true;
	}
	if (noChord && event.key === "Tab") return false;
	if (noChord && (event.key === "Enter" || event.key === " ")) return event.shiftKey;
	const parsed = captureShortcut(event);
	if (parsed === null) return false;
	if (store.operations[current.id]?.kind === "pending") return true;
	delete store.operations[current.id];
	current.value = null;
	current.label = [];
	if ("error" in parsed) {
		current.problem = t(editCopy[parsed.error]);
		return true;
	}
	const overrides = store.snapshot?.overrides ?? {};
	const seen = matchingShortcuts(event, "terminal", overrides).find(({ id }) => id !== current.id);
	const checked = validateShortcutOverrides({ ...overrides, [current.id]: parsed.value });
	const issue = "issue" in checked ? checked.issue : null;
	const conflict = seen?.id ?? (issue?.kind === "conflict"
		? issue.id === current.id ? issue.other : issue.id
		: undefined);
	current.label = capsOf(parsed.chord);
	current.problem = conflict ? t(editCopy.conflict, { action: actionName(conflict) }) : null;
	if (!current.problem) current.value = parsed.value;
	return true;
}

const uninstallRecorder = installShortcutRecorder(recordKey);
onUnmounted(uninstallRecorder);
watch(() => isActionOffered("files.toggle"), (offered) => {
	if (!offered && draft.value?.id === "files.toggle") {
		closeRecorder();
		void nextTick(() => {
			if (returnCategory?.isConnected && returnCategory.closest(".settings-panel") === topModalDialog()) {
				returnCategory.focus();
			}
		});
	}
});

function onRecorderKeydown(event: KeyboardEvent): void {
	if (!event.isComposing && !event.getModifierState?.("AltGraph")) modalKeydown(event);
}

async function saveDraft(): Promise<void> {
	const saving = draft.value;
	if (!saving?.value || saving.problem || !canEdit(saving.id)) return;
	const result = await store.save(saving.id, saving.value);
	if (draft.value === saving && result.kind === "confirmed") closeRecorder();
}

const groupTitles = {
	General: shortcutGroupMessages.General,
	Focus: keybindingCategoryMessages.focus,
	Tabs: shortcutGroupMessages.Tabs,
	Panes: shortcutGroupMessages.Panes,
	Search: settingsCategoryMessages.search,
	Terminal: settingsCategoryMessages.terminal,
	Files: keybindingCategoryMessages.files,
};

interface Keybinding {
	id: string;
	action?: AppActionId;
	label: string;
	keys: string[];
	/** The keys that do the same where the keyboard is not in a terminal (F6), if any. */
	outsideTerminal?: string[] | null;
}

interface KeybindingGroup {
	name: keyof typeof groupTitles;
	bindings: Keybinding[];
}

const shortcutLabels = computed(() => new Map(
	localizedShortcutGroups(language.locale).flatMap((group) =>
		group.rows.map((row) => [row.key, row.name] as const),
	),
));

/** An action of the table: its name and its keys, and those outside a terminal, if any. */
function fromTable(id: AppActionId): Keybinding {
	return {
		id,
		action: id,
		label: shortcutLabels.value.get(id) ?? APP_SHORTCUT_NAMES[id],
		keys: shortcutKeys(id),
		outsideTerminal: outsideTerminalKeys(id),
	};
}

/** A shortcut for a control inside an area, named as that control is. */
function inArea(id: string, label: LocalizedMessage, keys: string[], english = label[0]): Keybinding {
	return { id, label: language.locale === "en-US" ? english : message(language.locale, label), keys };
}

const keybindingGroups = computed<KeybindingGroup[]>(() => [
	{
		name: "General",
		bindings: [fromTable("palette.open"), fromTable("settings.open"), fromTable("help.shortcuts")],
	},
	{
		name: "Focus",
		bindings: [
			fromTable("zone.next"),
			fromTable("zone.previous"),
			inArea("focus.backToPane", keybindingCategoryMessages.backToPane, ["Escape"]),
		],
	},
	{
		name: "Tabs",
		bindings: [
			fromTable("tab.new"),
			fromTable("tab.next"),
			fromTable("tab.previous"),
			...TAB_NUMBERS.map((n) => fromTable(`tab.goTo${n}`)),
		],
	},
	{
		name: "Panes",
		bindings: [
			fromTable("pane.splitRight"),
			fromTable("pane.splitDown"),
			fromTable("pane.close"),
			fromTable("pane.focusLeft"),
			fromTable("pane.focusRight"),
			fromTable("pane.focusUp"),
			fromTable("pane.focusDown"),
			fromTable("pane.resizeLeft"),
			fromTable("pane.resizeRight"),
			fromTable("pane.resizeUp"),
			fromTable("pane.resizeDown"),
		],
	},
	{
		name: "Search",
		bindings: [
			inArea("search.find", terminalSearchMessages.input, ["Ctrl", "Shift", "F"], "Find in Terminal"),
			inArea("search.case", terminalSearchMessages.case, ["Alt", "C"], "Toggle Case Sensitive"),
			inArea("search.regex", terminalSearchMessages.regex, ["Alt", "R"], "Toggle Regex"),
			inArea("search.word", terminalSearchMessages.word, ["Alt", "W"], "Toggle Whole Word"),
		],
	},
	{
		name: "Terminal",
		bindings: [
			inArea("overlay.close", keybindingCategoryMessages.closeOverlay, ["Escape"]),
		],
	},
	// The files panel's chord waits behind file transfer's switch (#835, #836), as the panel does.
	...(isActionOffered("files.toggle")
		? [{ name: "Files" as const, bindings: [fromTable("files.toggle")] }]
		: []),
]);
</script>

<style scoped>
.keybindings-category {
	display: flex;
	flex-direction: column;
	gap: 20px;
}

.keybindings-description {
	margin: 0;
	font-size: 12px;
	color: var(--nt-text-secondary);
	line-height: 1.5;
}

.keybindings-overlay-link {
	align-self: flex-start;
	display: inline-flex;
	align-items: center;
	gap: 8px;
	margin-top: -8px;
	padding: 4px 8px;
	background: transparent;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-accent);
	font-size: 12px;
	font-family: inherit;
	cursor: pointer;
}

.keybindings-overlay-link:hover {
	background: var(--nt-hover);
}

.keybinding-group {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.keybinding-group-title {
	margin: 0 0 8px;
	font-size: 12px;
	font-weight: 600;
	color: var(--nt-fg);
	text-transform: uppercase;
	letter-spacing: 0.04em;
}

.keybinding-row {
	display: grid;
	grid-template-columns: minmax(0, 1fr) auto 84px;
	align-items: center;
	gap: 8px;
	padding: 6px 8px;
	border-radius: 4px;
}

.keybinding-row:hover {
	background: var(--nt-border);
}

.keybinding-label {
	font-size: 13px;
	color: var(--nt-fg);
}

.keybinding-keys {
	display: flex;
	align-items: center;
	gap: 4px;
	flex-wrap: wrap;
	justify-content: flex-end;
}

.keybinding-actions,
.keybinding-recorder-actions,
.keybinding-preview {
	display: flex;
	align-items: center;
	gap: 4px;
}

.keybinding-action {
	display: grid;
	place-items: center;
	width: 25px;
	height: 25px;
	padding: 3px;
	border: 1px solid transparent;
	border-radius: 4px;
	color: var(--nt-text-secondary);
	background: transparent;
	cursor: pointer;
}

.keybinding-action:hover:not(:disabled, [aria-disabled="true"]) {
	border-color: var(--nt-border);
	color: var(--nt-fg);
	background: var(--nt-hover);
}

.keybinding-action:disabled, .keybinding-action[aria-disabled="true"] {
	opacity: .45;
	cursor: default;
}

.keybinding-action svg {
	width: 16px;
	height: 16px;
	fill: none;
	stroke: currentColor;
	stroke-width: 1.7;
	stroke-linecap: round;
	stroke-linejoin: round;
}

.keybinding-status,
.keybinding-state {
	margin: 0;
	color: var(--nt-text-secondary);
	font-size: 12px;
	line-height: 1.45;
	overflow-wrap: anywhere;
}

.keybinding-row-result {
	grid-column: 1 / -1;
}

.keybinding-backdrop {
	position: fixed;
	inset: 0;
	display: grid;
	place-items: center;
	background: var(--nt-overlay);
	z-index: 10000;
}

.keybinding-recorder {
	width: min(390px, calc(100vw - 32px));
	padding: 20px;
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	box-shadow: var(--nt-shadow);
	color: var(--nt-fg);
}

.keybinding-recorder h3 {
	margin: 0 0 6px;
	font-size: 16px;
}

.keybinding-recorder p {
	margin: 0 0 12px;
}

.keybinding-preview {
	min-height: 22px;
	margin-bottom: 12px;
}

.keybinding-recorder-actions {
	justify-content: flex-end;
	gap: 8px;
}

.keybinding-recorder button:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 2px;
}

@media (max-width: 560px) {
	.keybinding-row {
		grid-template-columns: minmax(70px, 1fr) minmax(75px, auto) auto;
	}
	.keybinding-actions {
		gap: 0;
	}
}

.keybinding-alias {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	font-size: 11px;
	color: var(--nt-text-secondary);
}

kbd {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	min-width: 22px;
	height: 22px;
	padding: 0 6px;
	background: var(--nt-host-rail);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-text-secondary);
	font-size: 11px;
	font-family: ui-monospace, monospace;
	line-height: 1;
}
</style>
