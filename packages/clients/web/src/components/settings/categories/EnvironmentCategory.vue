<template>
	<div class="environment-category">
		<section class="settings-section settings-section--first">
			<h3 class="section-title">{{ t(copy.title) }}</h3>

			<SettingRow
				:label="t(copy.inherited)"
				:scope="scope"
				:is-overridden="settingsStore.isOverridden(scope, 'terminal', 'envMode')"
				:inherited-from="settingsStore.inheritedFrom(scope, 'terminal', 'envMode')"
				:description="t(copy.description)"
				@reset="settingsStore.resetSetting(scope, 'terminal', 'envMode')"
			>
				<SettingControl
					type="select"
					:model-value="editor.mode.value"
					:options="editor.modeOptions.value"
					@update:model-value="onEnvModeChange"
				/>
			</SettingRow>

			<div class="env-editor">
				<p class="env-help">
					{{ t(copy.help) }}
				</p>

				<p v-if="editor.customized.value" class="env-summary">
					{{ t(copy.scopeSummary, { changes: describeCounts(editor.counts.value, language.locale, language.formatLocale) }) }}
				</p>

				<p v-if="editor.agent.value.status === 'loading'" class="env-notice">
					{{ t(copy.asking) }}
				</p>
				<p
					v-else-if="editor.agent.value.status === 'unavailable'"
					class="env-notice env-notice--warning"
					role="status"
				>
					{{ editor.agent.value.message }}
					<button class="env-link" type="button" @click="editor.reload()">{{ t(copy.retry) }}</button>
				</p>
				<p v-else-if="editor.agent.value.status === 'ready'" class="env-notice">
					{{ t(copy.ready, { mode: t(editor.mode.value === 'minimal' ? copy.minimalMode : copy.inheritedMode) }) }}
				</p>

				<ul v-if="editor.rows.value.length > 0" class="env-rows">
					<li
						v-for="row in editor.rows.value"
						:key="`${row.state}:${row.name}`"
						class="env-row"
						:class="`env-row--${row.state}`"
					>
						<input
							v-if="row.state === 'added'"
							class="env-input env-input--name"
							type="text"
							:value="row.name"
							:aria-label="t(copy.nameOf, { name: row.name })"
							spellcheck="false"
							autocapitalize="off"
							autocomplete="off"
							@change="onRename(row.name, $event, row.value)"
						/>
						<span v-else class="env-name" :title="row.name">{{ row.name }}</span>

						<span class="env-equals">=</span>

						<span
							v-if="row.state === 'removed' || row.state === 'removed-above'"
							class="env-value env-value--struck"
							:title="row.value"
						>
							{{ row.value || t(copy.unassigned) }}
						</span>
						<input
							v-else
							class="env-input env-input--value"
							type="text"
							:value="row.value"
							:aria-label="t(copy.valueOf, { name: row.name })"
							:title="row.before !== undefined ? t(copy.was, { value: row.before }) : row.value"
							spellcheck="false"
							autocapitalize="off"
							autocomplete="off"
							@change="onValue(row.name, $event, row.value)"
						/>

						<span class="env-tag">{{ tag(row) }}</span>

						<button
							v-if="row.state === 'inherited'"
							class="env-action"
							type="button"
							:aria-label="t(copy.remove, { name: row.name })"
							:title="t(copy.removeTitle)"
							@click="editor.remove(row.name)"
						>
							✕
						</button>
						<button
							v-else-if="row.state !== 'removed-above'"
							class="env-action"
							type="button"
							:aria-label="t(copy.restore, { name: row.name })"
							:title="t(row.state === 'added' ? copy.undoAddition : copy.undo)"
							@click="editor.restore(row.name)"
						>
							↺
						</button>
					</li>
				</ul>

				<form class="env-add" @submit.prevent="onAdd">
					<input
						v-model="newName"
						class="env-input env-input--name"
						type="text"
						placeholder="NAME"
						:aria-label="t(copy.nameToAdd)"
						spellcheck="false"
						autocapitalize="off"
						autocomplete="off"
					/>
					<span class="env-equals">=</span>
					<input
						v-model="newValue"
						class="env-input env-input--value"
						type="text"
						placeholder="value"
						:aria-label="t(copy.valueToAdd)"
						spellcheck="false"
						autocapitalize="off"
						autocomplete="off"
					/>
					<button class="env-button" type="submit" :disabled="newName.trim() === ''">
						{{ t(copy.add) }}
					</button>
				</form>

				<form
					v-if="editor.agent.value.status !== 'ready'"
					class="env-add"
					@submit.prevent="onRemoveByName"
				>
					<input
						v-model="removedName"
						class="env-input env-input--name"
						type="text"
						placeholder="NAME"
						:aria-label="t(copy.nameToRemove)"
						spellcheck="false"
						autocapitalize="off"
						autocomplete="off"
					/>
					<button class="env-button" type="submit" :disabled="removedName.trim() === ''">
						{{ t(copy.removeByName) }}
					</button>
				</form>
			</div>
		</section>
	</div>
</template>

<script setup lang="ts">
import { ref, toRef } from "vue";
import { environmentMessages as copy } from "../../../i18n/environment-messages.js";
import { type LocalizedMessage, message } from "../../../i18n/messages.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import { type Scope, useSettingsStore } from "../../../stores/settings.js";
import SettingControl from "../SettingControl.vue";
import SettingRow from "../SettingRow.vue";
import { useEnvironmentEditor } from "./environmentEditor.js";
import { describeCounts, type EnvironmentRow } from "./environmentSettings.js";

const props = defineProps<{ scope: Scope }>();

const settingsStore = useSettingsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const editor = useEnvironmentEditor(toRef(props, "scope"));

const newName = ref("");
const newValue = ref("");
const removedName = ref("");

const SOURCES = { agent: copy.underlyingHost, global: copy.global, host: copy.host } as const;

/** What a row says of itself, beside its value. */
function tag(row: EnvironmentRow): string {
	switch (row.state) {
		case "changed":
		case "added":
		case "removed":
			return t(copy[row.state]);
		case "removed-above":
			return row.from === null ? t(copy.removed) : t(copy.removedAt, { source: t(SOURCES[row.from]) });
		default:
			return row.from === null || row.from === "agent" ? "" : t(copy.from, { source: t(SOURCES[row.from]) });
	}
}

function inputValue(event: Event): string {
	return (event.target as HTMLInputElement).value;
}

function onValue(name: string, event: Event, shown: string): void {
	const value = inputValue(event);
	if (value !== shown) void editor.set(name, value);
}

function onRename(from: string, event: Event, value: string): void {
	const to = inputValue(event).trim();
	if (to === "") {
		(event.target as HTMLInputElement).value = from;
		return;
	}
	if (to !== from) void editor.rename(from, to, value);
}

function onAdd(): void {
	if (newName.value.trim() === "") return;
	void editor.set(newName.value, newValue.value);
	newName.value = "";
	newValue.value = "";
}

function onRemoveByName(): void {
	if (removedName.value.trim() === "") return;
	void editor.remove(removedName.value);
	removedName.value = "";
}

async function onEnvModeChange(value: unknown): Promise<void> {
	await editor.setMode(value === "minimal" ? "minimal" : "inherit");
}
</script>

<style scoped>
.env-editor {
	padding: 12px 0 4px;
}

.env-help {
	margin: 0 0 12px;
	font-size: 12px;
	color: var(--nt-text-secondary);
	max-width: 62ch;
}

.env-summary {
	margin: 0 0 10px;
	font-size: 12px;
	color: var(--nt-fg);
}

.env-notice {
	margin: 0 0 10px;
	font-size: 12px;
	color: var(--nt-text-secondary);
	max-width: 62ch;
}

.env-notice--warning {
	color: var(--nt-yellow, var(--nt-fg));
}

.env-link {
	background: none;
	border: none;
	color: var(--nt-accent);
	cursor: pointer;
	font-size: 12px;
	padding: 0 0 0 4px;
	text-decoration: underline;
}

.env-rows {
	list-style: none;
	margin: 0 0 8px;
	padding: 0;
}

.env-row,
.env-add {
	display: flex;
	align-items: center;
	gap: 6px;
	margin-bottom: 6px;
	min-width: 0;
}

.env-name {
	flex: 0 0 28%;
	font-size: 12px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.env-input {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-fg);
	font-family: inherit;
	font-size: 12px;
	padding: 5px 8px;
}

.env-input--name {
	flex: 0 0 28%;
	min-width: 0;
	text-transform: none;
}

.env-input--value,
.env-value {
	flex: 1;
	min-width: 0;
}

.env-value {
	font-size: 12px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.env-row--removed .env-name,
.env-row--removed-above .env-name,
.env-value--struck {
	color: var(--nt-text-secondary);
	text-decoration: line-through;
}

.env-row--changed .env-input--value,
.env-row--added .env-input {
	border-color: var(--nt-accent);
}

.env-equals {
	color: var(--nt-text-secondary);
}

.env-tag {
	flex: 0 0 auto;
	font-size: 11px;
	color: var(--nt-text-secondary);
	white-space: nowrap;
}

.env-action,
.env-button {
	background: none;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-text-secondary);
	cursor: pointer;
	font-size: 12px;
	padding: 4px 8px;
}

.env-action:hover,
.env-button:hover:not(:disabled) {
	color: var(--nt-fg);
}

.env-button:disabled {
	cursor: default;
	opacity: 0.5;
}
</style>
