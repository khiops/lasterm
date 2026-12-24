<template>
	<div ref="tablistEl" class="scope-tabs" role="tablist" :aria-label="message(language.locale, settingsNavigationMessages.scope)" @keydown="onKeydown">
		<button
			role="tab"
			type="button"
			class="scope-tab surface-row"
			data-scope="global"
			:class="{ 'surface-row--selected': modelValue === 'global' }"
			:aria-selected="modelValue === 'global'"
			:tabindex="modelValue === 'global' ? 0 : -1"
			@click="emit('update:modelValue', 'global')"
		>
			{{ message(language.locale, settingsNavigationMessages.global) }}
		</button>
		<button
			v-if="showHost"
			role="tab"
			type="button"
			class="scope-tab surface-row"
			data-scope="host"
			:class="{ 'surface-row--selected': modelValue === 'host' }"
			:aria-selected="modelValue === 'host'"
			:tabindex="modelValue === 'host' ? 0 : -1"
			:title="message(language.locale, settingsNavigationMessages.host, { name: hostName ?? '—' })"
			@click="emit('update:modelValue', 'host')"
		>
			{{ message(language.locale, settingsNavigationMessages.host, { name: hostName ?? "—" }) }}
		</button>
		<button
			v-if="showChannel"
			role="tab"
			type="button"
			class="scope-tab surface-row"
			data-scope="channel"
			:class="{ 'surface-row--selected': modelValue === 'channel' }"
			:aria-selected="modelValue === 'channel'"
			:tabindex="modelValue === 'channel' ? 0 : -1"
			:title="message(language.locale, settingsNavigationMessages.channel, { name: channelName ?? '—' })"
			@click="emit('update:modelValue', 'channel')"
		>
			{{ message(language.locale, settingsNavigationMessages.channel, { name: channelName ?? "—" }) }}
		</button>
	</div>
</template>

<script setup lang="ts">
import { nextTick, ref } from "vue";
import { message } from "../../i18n/messages.js";
import { settingsNavigationMessages } from "../../i18n/settings-navigation-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import type { Scope } from "../../stores/settings.js";
import { listMove } from "../../utils/focus-zones.js";

const props = defineProps<{
	modelValue: Scope;
	hostName?: string;
	channelName?: string;
	showHost: boolean;
	showChannel: boolean;
}>();

const emit = defineEmits<{
	"update:modelValue": [value: Scope];
}>();

const language = useDisplayLanguageStore();
const tablistEl = ref<HTMLElement | null>(null);

/**
 * A tablist from the keyboard (#637): the selected scope takes Tab, and ← and → move to the
 * scope beside it and select it; Home and End go to the first and the last.
 */
function onKeydown(event: KeyboardEvent): void {
	if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
	const scopes: Scope[] = [
		"global",
		...(props.showHost ? (["host"] as const) : []),
		...(props.showChannel ? (["channel"] as const) : []),
	];
	const next = listMove(scopes.length, scopes.indexOf(props.modelValue), event.key, "horizontal");
	if (next === null) return;
	event.preventDefault();
	const scope = scopes[next];
	if (scope === undefined) return;
	emit("update:modelValue", scope);
	void nextTick(() => {
		const tabs = tablistEl.value?.querySelectorAll<HTMLElement>("[data-scope]") ?? [];
		[...tabs].find((tab) => tab.dataset.scope === scope)?.focus();
	});
}
</script>

<style scoped>
.scope-tabs {
	display: flex;
	gap: 4px;
	min-width: 0;
}

.scope-tab {
	flex: 0 1 auto;
	min-width: 0;
	height: 30px;
	padding: 0 12px;
	border: none;
	border-radius: 8px;
	font: inherit;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	cursor: pointer;
}

/* A terminal's name is the longest, and gives way first; "Global" is always whole. */
.scope-tab[data-scope="global"] {
	flex-shrink: 0;
}

.scope-tab[data-scope="host"] {
	min-width: 72px;
}

.scope-tab[data-scope="channel"] {
	/* So much more than the host's that nothing is taken from it: a fraction of a pixel cuts a name. */
	flex-shrink: 1000000;
	min-width: 72px;
}

.scope-tab.surface-row--selected {
	font-weight: 500;
	box-shadow: inset 0 -2px 0 var(--s-mark);
}

.scope-tab:focus-visible {
	outline-offset: -2px;
}
</style>
