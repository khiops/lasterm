<template>
	<div class="vacant-pane app-card surface-card">
		<div class="picker">
			<div class="picker-head">
				<span>{{ t(copy.openHere) }}</span>
				<AppButton class="picker-close" size="small" @click="emit('rearrange', vacantId)">
					{{ t(copy.closePane) }}
				</AppButton>
			</div>

			<div class="picker-search">
				<AppIcon name="search" class="picker-search-icon" />
				<label :for="inputId" class="visually-hidden">{{ t(copy.search) }}</label>
				<input
					:id="inputId"
					ref="inputRef"
					v-model="picker.query.value"
					class="picker-input"
					type="text"
					role="combobox"
					aria-autocomplete="list"
					aria-expanded="true"
					:aria-controls="listId"
					:aria-activedescendant="activeDomId"
					:placeholder="t(copy.search)"
					autocomplete="off"
					spellcheck="false"
					@keydown="picker.onKeydown"
				/>
			</div>

			<p v-if="list.noMatch" class="picker-empty" role="status">
				{{ t(copy.noMatch, { query: picker.query.value.trim() }) }}
			</p>

			<div
				:id="listId"
				class="picker-list"
				:class="{ 'picker-list--whole': list.noRemoteHost }"
				role="listbox"
				:aria-label="t(copy.hostsAndTerminals)"
			>
				<div
					v-for="section in list.sections"
					:key="section.id"
					role="group"
					:aria-labelledby="domId(`section-${section.id}`)"
				>
					<div :id="domId(`section-${section.id}`)" class="picker-section" role="presentation">
						{{ section.title }}
					</div>
					<template v-for="option in section.options" :key="option.id">
						<button
							v-if="option.kind === 'host'"
							:id="domId(option.id)"
							type="button"
							role="option"
							tabindex="-1"
							class="picker-row surface-row"
							:class="{ 'surface-row--selected picker-row--active': option.id === activeId }"
							:aria-selected="option.id === activeId"
							@mousedown.prevent
							@click="picker.choose(option)"
						>
							<HostPickRow
								:host="option.host"
								:status="picker.status(option.host.id)"
								:address="picker.address(option.host)"
								:count="picker.count(option.host.id)"
								:action="picker.hostView(option).action"
								:note="picker.hostView(option).note"
							/>
						</button>
						<button
							v-else-if="option.kind === 'terminal'"
							:id="domId(option.id)"
							type="button"
							role="option"
							tabindex="-1"
							class="picker-row surface-row"
							:class="{ 'surface-row--selected picker-row--active': option.id === activeId }"
							:aria-selected="option.id === activeId"
							@mousedown.prevent
							@click="picker.choose(option)"
						>
							<span class="picker-terminal-icon" aria-hidden="true">
								<AppIcon name="terminal" />
							</span>
							<span class="picker-terminal-names">
								<span class="picker-terminal-title">{{ option.title }}</span>
								<span class="picker-terminal-sub">{{ t(copy.detached, { host: option.hostLabel }) }}</span>
							</span>
							<span class="picker-row-action">{{ t(copy.reattach) }}</span>
						</button>
					</template>
				</div>
				<button
					v-if="list.add"
					:id="domId(list.add.id)"
					type="button"
					role="option"
					tabindex="-1"
					class="picker-row picker-row--add surface-row"
					:class="{ 'surface-row--selected picker-row--active': list.add.id === activeId }"
					:aria-selected="list.add.id === activeId"
					@mousedown.prevent
					@click="picker.choose(list.add)"
				>
					<span class="picker-add-icon" aria-hidden="true"><AppIcon name="plus" /></span>
					<span class="picker-add-text">{{ addHostText(list.add.name, language.locale) }}</span>
				</button>
			</div>

			<div v-if="list.noRemoteHost" class="picker-invite">
				<span class="picker-invite-title">{{ t(copy.otherMachine) }}</span>
				<span class="picker-invite-text">
					{{ t(copy.invite) }}
				</span>
				<AppButton kind="main" class="picker-invite-button" @click="emit('add-host')">
					{{ t(copy.addHost) }}
				</AppButton>
			</div>

			<div class="picker-keys" aria-hidden="true">
				<span><kbd>↑ ↓</kbd> {{ t(copy.move) }}</span>
				<span><kbd>Enter</kbd> {{ t(copy.open) }}</span>
				<span><kbd>Esc</kbd> {{ t(copy.clear) }}</span>
			</div>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onMounted, ref, toRef, watch } from "vue";
import { DISPLAYED_CHANNELS_KEY } from "../composables/displayedChannels.js";
import { addHostText } from "../composables/hostPicker.js";
import { useHostPicker } from "../composables/useHostPicker.js";
import { hostPickerMessages as copy } from "../i18n/host-picker-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import HostPickRow from "./HostPickRow.vue";

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);

/**
 * An empty pane: a picker for what goes in it (#625). This tab's host and
 * its detached terminals first, then every host as the rail lists them, each
 * opening a new terminal here.
 */
const props = defineProps<{
	vacantId: string;
	/** This tab's host: the one in view. */
	hostId: string | null;
}>();

const emit = defineEmits<{
	(e: "select-channel", vacantId: string, channelId: string): void;
	(e: "new-terminal", vacantId: string, hostId: string): void;
	(e: "rearrange", vacantId: string): void;
	(e: "add-host"): void;
}>();

/** Channels a pane shows already, in any tab (provided by App.vue). */
const displayed = inject(
	DISPLAYED_CHANNELS_KEY,
	computed(() => new Set<string>()),
);

const picker = useHostPicker(
	{ hostId: toRef(props, "hostId"), displayed },
	{
		newTerminal: (hostId) => emit("new-terminal", props.vacantId, hostId),
		fill: (channelId) => emit("select-channel", props.vacantId, channelId),
		addHost: () => emit("add-host"),
	},
);

const list = picker.list;
const activeId = computed(() => picker.activeOption.value?.id ?? null);

/** Ids unique to this pane: several can be empty at once. */
function domId(part: string): string {
	return `vacant-${props.vacantId}-${part.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

const inputId = computed(() => domId("search"));
const listId = computed(() => domId("list"));
const activeDomId = computed(() => (activeId.value === null ? undefined : domId(activeId.value)));

const inputRef = ref<HTMLInputElement | null>(null);

// The search has the focus when the pane appears, so a host is a few keys away.
onMounted(async () => {
	await nextTick();
	inputRef.value?.focus({ preventScroll: true });
});

// The row lit by the keyboard stays in sight.
watch(activeDomId, async (id) => {
	if (id === undefined) return;
	await nextTick();
	document.getElementById(id)?.scrollIntoView({ block: "nearest" });
});
</script>

<style scoped>
.vacant-pane {
	flex: 1 1 auto;
	display: flex;
	justify-content: center;
	width: 100%;
	height: 100%;
	min-height: 0;
	overflow: hidden;
	background: rgba(var(--nt-card-rgb), var(--nt-terminal-alpha));
	container: host-picker / size;
}

.picker {
	width: 100%;
	max-width: 460px;
	box-sizing: border-box;
	padding: 40px 20px 16px;
	display: flex;
	flex-direction: column;
	gap: 12px;
	min-height: 0;
	/* A pane too short for all of it scrolls, rather than hide a row. */
	overflow-y: auto;
}

.picker-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	font-size: 12px;
	line-height: 16px;
	color: var(--s-soft);
}

.picker-search {
	position: relative;
	flex-shrink: 0;
}

.picker-search-icon {
	position: absolute;
	left: 12px;
	top: 50%;
	width: 16px;
	height: 16px;
	transform: translateY(-50%);
	color: var(--s-soft);
	pointer-events: none;
}

.picker-input {
	width: 100%;
	box-sizing: border-box;
	height: 38px;
	padding: 0 12px 0 36px;
	background: transparent;
	border: 1px solid var(--s-line);
	border-radius: 8px;
	color: var(--s-text);
	font-size: 14px;
	font-family: inherit;
	caret-color: var(--s-text);
}

.picker-input::placeholder {
	color: var(--s-soft);
}

.picker-input:focus {
	outline: none;
	border-color: var(--s-mark);
	box-shadow: inset 0 0 0 1px var(--s-mark);
}

.picker-empty {
	margin: 0;
	padding: 4px 10px 0;
	font-size: 13px;
	line-height: 18px;
	color: var(--s-soft);
}

.picker-list {
	flex: 0 1 auto;
	/* At least a row, whatever else the pane holds. */
	min-height: 44px;
	overflow-y: auto;
	display: flex;
	flex-direction: column;
	gap: 2px;
	scrollbar-width: thin;
	scrollbar-color: var(--nt-scrollbar-thumb) transparent;
}

.picker-list:empty {
	min-height: 0;
}

/* The local host alone: its rows stay whole above the invitation, and the pane scrolls. */
.picker-list--whole {
	flex-shrink: 0;
}

.picker-list > [role="group"] {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.picker-section {
	padding: 12px 10px 4px;
	font-size: 12px;
	line-height: 16px;
	font-weight: 600;
	color: var(--s-soft);
	user-select: none;
}

.picker-list > [role="group"]:first-child .picker-section {
	padding-top: 4px;
}

.picker-row {
	display: flex;
	align-items: center;
	gap: 10px;
	width: 100%;
	box-sizing: border-box;
	min-height: 38px;
	padding: 6px 10px;
	border: 0;
	border-radius: 8px;
	font-family: inherit;
	text-align: left;
	cursor: pointer;
}

.picker-row--active {
	box-shadow: inset 0 0 0 1px var(--s-mark);
}

.picker-terminal-icon {
	width: 24px;
	height: 24px;
	flex: 0 0 24px;
	border-radius: 6px;
	border: 1px solid var(--s-line);
	box-sizing: border-box;
	color: var(--s-soft);
	display: flex;
	align-items: center;
	justify-content: center;
}

.picker-terminal-names {
	flex: 1 1 0;
	min-width: 0;
	display: flex;
	flex-direction: column;
}

.picker-terminal-title {
	font-size: 13px;
	color: var(--s-text);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.picker-terminal-sub {
	font-size: 11px;
	color: var(--s-soft);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.picker-row-action {
	font-size: 12px;
	font-weight: 600;
	color: var(--s-text);
	white-space: nowrap;
}

.picker-add-icon {
	width: 24px;
	height: 24px;
	flex: 0 0 24px;
	box-sizing: border-box;
	border-radius: 50%;
	border: 1px dashed var(--s-soft);
	color: var(--s-soft);
	display: flex;
	align-items: center;
	justify-content: center;
	font-size: 14px;
	line-height: 1;
}

.picker-add-text {
	flex: 1 1 0;
	min-width: 0;
	font-size: 13px;
	color: var(--s-soft);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.picker-invite {
	flex-shrink: 0;
	margin-top: 8px;
	padding: 16px;
	border: 1px dashed var(--s-line);
	border-radius: 8px;
	display: flex;
	flex-direction: column;
	gap: 10px;
	font-size: 13px;
	line-height: 18px;
}

.picker-invite-title {
	color: var(--s-text);
	font-weight: 600;
}

.picker-invite-text {
	color: var(--s-soft);
}

.picker-invite-button {
	align-self: flex-start;
}

.picker-keys {
	flex-shrink: 0;
	display: flex;
	flex-wrap: wrap;
	gap: 14px;
	margin-top: auto;
	padding-top: 10px;
	border-top: 1px solid var(--s-line);
	font-size: 11px;
	line-height: 16px;
	color: var(--s-soft);
}

.picker-keys kbd {
	font-family: ui-monospace, monospace;
	font-size: 11px;
	color: var(--s-soft);
}

.visually-hidden {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0 0 0 0);
	white-space: nowrap;
	border: 0;
}

/* A small pane keeps its list: less air above it, and no key line. */
@container host-picker (max-height: 380px) {
	.picker {
		padding-top: 12px;
		gap: 8px;
	}

	.picker-keys {
		display: none;
	}
}
</style>
