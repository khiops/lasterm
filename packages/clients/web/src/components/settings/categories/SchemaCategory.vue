<script setup lang="ts">
import { computed } from "vue";
import { type LocalizedMessage, message } from "../../../i18n/messages.js";
import { sharedSchemaDescriptions, sharedSchemaLabels, sharedSchemaOptions } from "../../../i18n/shared-settings-messages.js";
import {
	transferSchemaDescriptions,
	transferSchemaLabels,
	transferSchemaMessages,
	transferSchemaOptions,
} from "../../../i18n/transfer-schema-messages.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import SettingRow from "../SettingRow.vue";
import SettingControl from "../SettingControl.vue";
import { useSettingsStore, type Scope } from "../../../stores/settings.js";
import {
	getSchemaForCategoryScope,
	settingsSchema,
	toStoreParams,
	type SettingDefinition,
} from "../settingsSchema.js";

const props = defineProps<{
	category: string;
	scope: Scope;
	hostName?: string;
}>();

const settingsStore = useSettingsStore();
const language = useDisplayLanguageStore();

type CopyRegistry<T> = Readonly<Partial<Record<string, T>>>;

function schemaCopy<T>(def: SettingDefinition, transfer: CopyRegistry<T>, shared: CopyRegistry<T>): T | undefined {
	return (def.category === "transfer" ? transfer : shared)[def.key];
}

function labelFor(def: SettingDefinition): string {
	const entry = schemaCopy<LocalizedMessage>(def, transferSchemaLabels, sharedSchemaLabels);
	return entry ? message(language.locale, entry) : def.label;
}

function descriptionFor(def: SettingDefinition): string | undefined {
	const entry = schemaCopy<LocalizedMessage>(def, transferSchemaDescriptions, sharedSchemaDescriptions);
	return entry ? message(language.locale, entry, { variable: "${VAR}" }) : def.description;
}

const filteredSchema = computed(() =>
	getSchemaForCategoryScope(props.category, props.scope).filter((def) => {
		if (!def.showWhen) return true;
		// Find the sibling setting that controls visibility
		const sibling = settingsSchema.find(
			(s) => s.key === def.showWhen!.key && s.section === def.showWhen!.section,
		);
		if (!sibling) return false;
		const { storeSection, storeKey } = storeFor(sibling);
		const current = settingsStore.getValue(props.scope, storeSection, storeKey);
		return current === def.showWhen.value;
	}),
);

function storeFor(def: SettingDefinition) {
	return toStoreParams(def);
}

function getValueForDef(def: SettingDefinition): unknown {
	const { storeSection, storeKey } = storeFor(def);
	return settingsStore.getValue(props.scope, storeSection, storeKey);
}

function getResolvedForDef(def: SettingDefinition): unknown {
	const { storeSection, storeKey } = storeFor(def);
	return settingsStore.getResolved(storeSection, storeKey);
}

function isOverriddenForDef(def: SettingDefinition): boolean {
	const { storeSection, storeKey } = storeFor(def);
	return settingsStore.isOverridden(props.scope, storeSection, storeKey);
}

function inheritedFromForDef(def: SettingDefinition) {
	const { storeSection, storeKey } = storeFor(def);
	const from = settingsStore.inheritedFrom(props.scope, storeSection, storeKey);
	if (from === null || language.locale === "en-US") return from;
	const entries = optionCopyFor(def);
	const value = from.value;
	if (!entries || (typeof value !== "string" && typeof value !== "number") || !Object.hasOwn(entries, value)) return from;
	const entry = entries[value];
	return entry ? { ...from, value: message(language.locale, entry) } : from;
}

function handleUpdate(def: SettingDefinition, value: unknown) {
	const { storeSection, storeKey } = storeFor(def);
	settingsStore.updateSetting(props.scope, storeSection, storeKey, value);
}

function handleReset(def: SettingDefinition) {
	const { storeSection, storeKey } = storeFor(def);
	settingsStore.resetSetting(props.scope, storeSection, storeKey);
}

function displayValue(def: SettingDefinition): unknown {
	if (props.scope === "global" || isOverriddenForDef(def)) {
		return getValueForDef(def) ?? getResolvedForDef(def);
	}
	return getResolvedForDef(def);
}

/**
 * Normalize SettingDefinition options for SettingControl: filter out
 * boolean values since SettingControl only accepts string | number options.
 * (Boolean settings use the `toggle` type, not `select`.)
 */
function normalizedOptions(
	def: SettingDefinition,
): { label: string; value: string | number }[] | undefined {
	if (!def.options) return undefined;
	const entries = optionCopyFor(def);
	return def.options
		.filter((o): o is { label: string; value: string | number } => typeof o.value !== "boolean")
		.map((o) => {
			const entry = entries?.[o.value];
			return { label: entry ? message(language.locale, entry) : o.label, value: o.value };
		});
}

function optionCopyFor(def: SettingDefinition): CopyRegistry<LocalizedMessage> | undefined {
	return schemaCopy<CopyRegistry<LocalizedMessage>>(def, transferSchemaOptions, sharedSchemaOptions);
}

/**
 * Build SettingRow v-bind props — omit keys whose value is undefined to
 * satisfy exactOptionalPropertyTypes.
 */
/**
 * Whether this setting can act, and why not when it cannot.
 *
 * A setting another one has made meaningless stays on screen, disabled, saying
 * what would bring it back. Removing it would leave someone looking for it.
 */
function disabledFor(def: SettingDefinition): { disabled: boolean; reason?: string } {
	if (!def.disabledWhen) return { disabled: false };
	const { key, section, value, reason } = def.disabledWhen;
	const sibling = settingsSchema.find((s) => s.key === key && s.section === section);
	if (!sibling) return { disabled: false };
	const { storeSection, storeKey } = storeFor(sibling);
	const current = settingsStore.getValue(props.scope, storeSection, storeKey);
	if (current !== value) return { disabled: false };
	const localized = def.category === "tabs" && def.key === "hostMarker"
		? message(language.locale, sharedSchemaDescriptions.hostMarkerDisabled)
		: reason;
	return { disabled: true, reason: localized };
}

function rowBindings(def: SettingDefinition): Record<string, unknown> {
	const inherited = inheritedFromForDef(def);
	const blocked = disabledFor(def);
	const description = blocked.reason ?? descriptionFor(def);
	return {
		...(description !== undefined && { description }),
		...(inherited !== null && { inheritedFrom: inherited }),
		...(props.hostName !== undefined && { hostName: props.hostName }),
	};
}

/**
 * Build SettingControl v-bind props — omit undefined optional keys.
 */
function controlBindings(def: SettingDefinition): Record<string, unknown> {
	const opts = normalizedOptions(def);
	const placeholder = def.category === "transfer" && def.key === "transferFallbackDir"
		? message(language.locale, transferSchemaMessages.homeFolder)
		: def.placeholder;
	return {
		...(opts !== undefined && { options: opts }),
		...(def.min !== undefined && { min: def.min }),
		...(def.max !== undefined && { max: def.max }),
		...(def.step !== undefined && { step: def.step }),
		...(def.commitOnChange && { commitOnChange: true }),
		...(placeholder !== undefined && { placeholder }),
	};
}

/** The heading a setting starts, when it is the first shown of its group. */
function groupHeading(index: number): string | null {
	const group = filteredSchema.value[index]?.group;
	if (group === undefined || filteredSchema.value[index - 1]?.group === group) return null;
	return props.category === "transfer" && (group === "Uploads" || group === "Panel")
		? message(language.locale, transferSchemaMessages[group])
		: group;
}
</script>

<template>
	<div class="schema-category">
		<template v-for="(def, index) in filteredSchema" :key="`${def.section}.${def.key}`">
			<h3 v-if="groupHeading(index) !== null" class="schema-group">{{ groupHeading(index) }}</h3>
			<SettingRow
				:label="labelFor(def)"
				:scope="scope"
				:is-overridden="isOverriddenForDef(def)"
				v-bind="rowBindings(def)"
				@reset="handleReset(def)"
			>
				<SettingControl
					:model-value="displayValue(def)"
					:type="def.type"
					:disabled="disabledFor(def).disabled"
					v-bind="controlBindings(def)"
					@update:model-value="handleUpdate(def, $event)"
				/>
			</SettingRow>
		</template>
	</div>
</template>

<style scoped>
/* As the other categories' section titles. */
.schema-group {
	margin: 24px 0 4px;
	padding-top: 16px;
	border-top: 1px solid var(--nt-border);
	font-size: 13px;
	font-weight: 600;
	color: var(--nt-fg);
	text-transform: uppercase;
	letter-spacing: 0.04em;
}

/* At the top of the page there is nothing to separate it from. */
.schema-group:first-child {
	margin-top: 0;
	padding-top: 0;
	border-top: none;
}
</style>
