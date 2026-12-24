<template>
	<div class="environment-category surface-card">
		<section>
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

				<p v-if="editor.agent.value.status === 'loading'" class="env-notice text-soft">
					{{ t(copy.asking) }}
				</p>
				<p
					v-else-if="editor.agent.value.status === 'unavailable'"
					class="env-notice text-warning"
					role="status"
				>
					{{ editor.agent.value.message }}
					<AppButton size="small" @click="editor.reload()">{{ t(copy.retry) }}</AppButton>
				</p>
				<p v-else-if="editor.agent.value.status === 'ready'" class="env-notice text-soft">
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
							class="app-field env-input env-input--name"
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
							class="app-field env-input env-input--value"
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

						<AppButton
							v-if="row.state === 'inherited'"
							class="env-action"
							kind="quiet"
							icon
							:label="t(copy.remove, { name: row.name })"
							:title="t(copy.removeTitle)"
							@click="editor.remove(row.name)"
						>
							<AppIcon name="close" />
						</AppButton>
						<AppButton
							v-else-if="row.state !== 'removed-above'"
							class="env-action"
							kind="quiet"
							icon
							:label="t(copy.restore, { name: row.name })"
							:title="t(row.state === 'added' ? copy.undoAddition : copy.undo)"
							@click="editor.restore(row.name)"
						>
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10a8 8 0 1 1 1 7M5 4v6h6" /></svg>
						</AppButton>
					</li>
				</ul>

				<form class="env-add" @submit.prevent="onAdd">
					<input
						v-model="newName"
						class="app-field env-input env-input--name"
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
						class="app-field env-input env-input--value"
						type="text"
						placeholder="value"
						:aria-label="t(copy.valueToAdd)"
						spellcheck="false"
						autocapitalize="off"
						autocomplete="off"
					/>
					<AppButton type="submit" :disabled="newName.trim() === ''">{{ t(copy.add) }}</AppButton>
				</form>

				<form
					v-if="editor.agent.value.status !== 'ready'"
					class="env-add"
					@submit.prevent="onRemoveByName"
				>
					<input
						v-model="removedName"
						class="app-field env-input env-input--name"
						type="text"
						placeholder="NAME"
						:aria-label="t(copy.nameToRemove)"
						spellcheck="false"
						autocapitalize="off"
						autocomplete="off"
					/>
					<AppButton type="submit" :disabled="removedName.trim() === ''">{{ t(copy.removeByName) }}</AppButton>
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
import AppButton from "../../AppButton.vue";
import AppIcon from "../../AppIcon.vue";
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
.environment-category {
	color: var(--s-text);
}

.section-title {
	margin: 0 0 12px;
	font-size: 13px;
	font-weight: 600;
}

.env-editor {
	container-type: inline-size;
	padding: 12px 0 4px;
}

.env-help {
	margin: 0 0 12px;
	font-size: 12px;
	color: var(--s-soft);
	max-width: 62ch;
}

.env-summary {
	margin: 0 0 10px;
	font-size: 12px;
}

.env-notice {
	margin: 0 0 10px;
	font-size: 12px;
	max-width: 62ch;
}

.env-notice .app-button {
	margin-left: 6px;
}

/* One grid for every row, so that the values line up whatever stands after them. */
.env-rows {
	display: grid;
	grid-template-columns: 28% auto minmax(0, 1fr) auto auto;
	gap: 6px;
	list-style: none;
	margin: 0 0 8px;
	padding: 0;
}

.env-row {
	display: grid;
	grid-column: 1 / -1;
	grid-template-columns: subgrid;
	align-items: center;
	min-height: 30px;
}

.env-add {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	margin-bottom: 6px;
}

.env-name {
	font-size: 12px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.env-add .env-input--name {
	flex: 0 0 28%;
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
	color: var(--s-soft);
	text-decoration: line-through;
}

.env-row--changed .env-input--value,
.env-row--added .env-input {
	border-color: var(--s-mark);
}

.env-equals {
	color: var(--s-soft);
}

.env-tag {
	flex: 0 0 auto;
	font-size: 11px;
	color: var(--s-soft);
	white-space: nowrap;
}

/* What a row says of itself goes under its value, which would have no room left beside it. */
@container (max-width: 380px) {
	.env-rows {
		grid-template-columns: 28% auto minmax(0, 1fr) auto;
	}
	.env-row {
		row-gap: 2px;
	}
	.env-tag {
		grid-row: 2;
		grid-column: 3;
	}
	.env-tag:empty {
		display: none;
	}
	.env-action {
		grid-column: 4;
	}
}

.env-action svg {
	width: 14px;
	height: 14px;
	fill: none;
	stroke: currentColor;
	stroke-width: 2;
	stroke-linecap: round;
	stroke-linejoin: round;
}
</style>
