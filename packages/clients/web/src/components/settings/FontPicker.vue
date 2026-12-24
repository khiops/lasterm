<template>
	<Teleport to="body">
		<DialogFrame
			v-if="show"
			ref="frame"
			class="font-picker-dialog"
			role="dialog"
			aria-modal="true"
			:title="text(copy.title)"
			:close-label="text(copy.closePicker)"
			:layer="10000"
			:width="480"
			@close="emit('close')"
			@backdrop="emit('close')"
			@keydown="onDialogKeydown"
			@dragenter="onDragEnter"
			@dragover="onDragOver"
			@dragleave="onDragLeave"
			@drop="onDrop"
		>
			<template #top>
				<!-- Drag overlay -->
				<div v-if="isDragging" class="font-picker-drop-overlay">{{ text(copy.drop) }}</div>

				<div v-if="error" class="font-picker-error text-error">
					{{ text(copy[error.key], { name: error.name, detail: error.detail }) }}
				</div>

				<div
					ref="tablistEl"
					class="font-picker-tabs"
					role="tablist"
					:aria-label="text(copy.source)"
					@keydown="onTabsKeydown"
				>
					<button
						type="button"
						role="tab"
						class="font-picker-tab surface-row"
						data-tab="system"
						:class="{ 'surface-row--selected': tab === 'system' }"
						:aria-selected="tab === 'system'"
						:tabindex="tab === 'system' ? 0 : -1"
						@click="tab = 'system'"
					>
						{{ text(copy.system) }}
					</button>
					<button
						type="button"
						role="tab"
						class="font-picker-tab surface-row"
						data-tab="imported"
						:class="{ 'surface-row--selected': tab === 'imported' }"
						:aria-selected="tab === 'imported'"
						:tabindex="tab === 'imported' ? 0 : -1"
						@click="tab = 'imported'"
					>
						{{ text(copy.imported) }}
					</button>
				</div>
			</template>

			<!-- Fonts installed where the hub runs (#100) -->
			<div v-if="tab === 'system'" class="font-picker-body">
				<div class="system-font-controls">
					<input
						v-model="query"
						type="search"
						class="system-font-search app-field"
						:placeholder="text(copy.search)"
						:aria-label="text(copy.search)"
						@keydown.down.prevent="onSearchArrowDown"
					/>
					<label class="system-font-mono app-check">
						<input v-model="monospaceOnly" type="checkbox" />
						{{ text(copy.monospace) }}
					</label>
				</div>
				<div v-if="systemError" class="font-picker-empty text-error">{{ text(copy.listFailed, systemError) }}</div>
				<div v-else-if="systemFonts === null" class="font-picker-empty">{{ text(copy.searching) }}</div>
				<div v-else-if="shownSystemFonts.length === 0" class="font-picker-empty">
					{{ text(copy.noMatch) }}
				</div>
				<ul
					v-else
					class="system-font-list"
					role="listbox"
					:aria-label="text(copy.installed)"
					@keydown="onFontListKeydown"
				>
					<li v-for="font in shownSystemFonts" :key="font.family" role="none">
						<button
							type="button"
							role="option"
							class="system-font-item surface-row"
							:data-family="font.family"
							:class="{ 'surface-row--selected': modelValue === font.family }"
							:aria-selected="modelValue === font.family"
							:tabindex="font.family === rovingFamily ? 0 : -1"
							@click="onSelect(font.family)"
							@focus="keyboardFamily = font.family"
						>
							<span class="system-font-name">{{ font.family }}</span>
							<span
								v-if="showSamples"
								class="system-font-sample"
								:style="{ fontFamily: cssString(font.family) }"
								>0Oo 1lI {}</span
							>
						</button>
					</li>
				</ul>
				<p class="system-font-note">{{ text(copy.systemNote) }}</p>
			</div>

			<!-- Font list -->
			<div v-else class="font-picker-body">
				<div v-if="fonts.length === 0" class="font-picker-empty">
					{{ text(copy.noImports, { add: text(copy.add) }) }}
				</div>
				<div v-else class="font-picker-list">
					<FontCard
						v-for="font in fonts"
						:key="font.family"
						:family="font"
						:selected="modelValue === font.family"
						@select="onSelect(font.family)"
						@delete="onDelete(font.family)"
					/>
				</div>
			</div>

			<template #buttons>
				<AppButton size="large" @click="emit('close')">{{ text(copy.cancel) }}</AppButton>
				<template v-if="tab === 'imported'">
					<AppButton
						size="large"
						kind="main"
						class="font-picker-add-btn"
						:disabled="uploading"
						@click="fileInput?.click()"
					>
						{{ text(uploading ? copy.uploading : copy.add) }}
					</AppButton>
					<input
						ref="fileInput"
						type="file"
						accept=".ttf,.otf,.woff,.woff2"
						multiple
						style="display: none"
						@change="onFileInputChange"
					/>
				</template>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import AppButton from "../AppButton.vue";
import DialogFrame from "../DialogFrame.vue";
import FontCard from "./FontCard.vue";
import { useFileDrop } from "../../composables/useFileDrop.js";
import { giveLostKeyboardBack, useModalFocus } from "../../composables/useModalFocus.js";
import { fontPickerMessages as copy } from "../../i18n/font-picker-messages.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { listMove } from "../../utils/focus-zones.js";
import { useConfigStore } from "../../stores/config.js";
import { invalidateAsset, parseAssetPath } from "../../utils/asset-holder.js";
import { useAuthStore } from "../../stores/auth.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { hubBaseUrl } from "../../utils/hub-url.js";
import { hubFetch } from "../../utils/hub-fetch.js";
import { cssString, filterSystemFonts } from "../../utils/system-fonts.js";
import { isTauriRuntime } from "../../utils/tauri-runtime.js";

const props = defineProps<{
	modelValue: string | undefined;
	show: boolean;
}>();

const emit = defineEmits<{
	"update:modelValue": [value: string | undefined];
	close: [];
}>();

const configStore = useConfigStore();
const authStore = useAuthStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}
// storeToRefs keeps `fonts` reactive — plain destructuring would snapshot the
// value and the list would never update after an upload/delete refresh.
const { fonts, systemFonts } = storeToRefs(configStore);

const uploading = ref(false);
const error = ref<{ key: "uploadFailed" | "deleteFailed"; name: string; detail: string } | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

const tab = ref<"system" | "imported">("system");
// Each tab from its top, not from where the other was scrolled to.
watch(tab, () => frame.value?.content?.scrollTo(0, 0), { flush: "post" });
const query = ref("");
const monospaceOnly = ref(true);
const systemError = ref<{ detail: string } | null>(null);
const shownSystemFonts = computed(() =>
	filterSystemFonts(systemFonts.value ?? [], query.value, monospaceOnly.value),
);
// The desktop drives its own local hub, so every listed font is installed here
// and a sample costs nothing. In a browser a sample could download each font.
const showSamples = isTauriRuntime();

watch(
	() => props.show,
	(shown) => {
		if (!shown) return;
		tab.value = fonts.value.some((font) => font.family === props.modelValue) ? "imported" : "system";
		systemError.value = null;
		configStore.loadSystemFonts().catch((e: unknown) => {
			systemError.value = { detail: e instanceof Error ? e.message : String(e) };
		});
	},
	{ immediate: true },
);

// ─── The keyboard (#637) ──────────────────────────────────────────────────
//
// A modal dialog: the keyboard goes into it on open (the search, or the chosen imported font) and
// back to the font button on close; Esc closes it and Tab stays inside. The two tabs are a
// tablist (← and →), and the installed fonts a listbox that ↑ and ↓ walk.

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const tablistEl = ref<HTMLElement | null>(null);

const { onKeydown: onDialogKeydown } = useModalFocus({
	open: () => props.show,
	root: dialogEl,
	close: () => emit("close"),
	initial: () =>
		dialogEl.value?.querySelector<HTMLElement>(".system-font-search") ??
		dialogEl.value?.querySelector<HTMLElement>(".font-card--selected .font-card-select") ??
		dialogEl.value?.querySelector<HTMLElement>('.font-picker-tab[tabindex="0"]') ??
		null,
});

const TABS = ["system", "imported"] as const;

function onTabsKeydown(event: KeyboardEvent): void {
	if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
	const next = listMove(TABS.length, TABS.indexOf(tab.value), event.key, "horizontal");
	if (next === null) return;
	event.preventDefault();
	const target = TABS[next];
	if (target === undefined) return;
	tab.value = target;
	void nextTick(() => {
		tablistEl.value?.querySelector<HTMLElement>(`[data-tab="${target}"]`)?.focus();
	});
}

/** The installed font the keyboard is on in the list; null until it moves there. */
const keyboardFamily = ref<string | null>(null);

/** The one installed font that takes Tab: the keyboard's, else the chosen one, else the first. */
const rovingFamily = computed(() => {
	const families = shownSystemFonts.value.map((font) => font.family);
	for (const family of [keyboardFamily.value, props.modelValue ?? null]) {
		if (family !== null && families.includes(family)) return family;
	}
	return families[0] ?? null;
});

function focusFamily(list: ParentNode | null | undefined, family: string): void {
	const items = list?.querySelectorAll<HTMLElement>("[data-family]") ?? [];
	[...items].find((item) => item.dataset.family === family)?.focus();
}

function onFontListKeydown(event: KeyboardEvent): void {
	if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
	const current = (event.target as HTMLElement).dataset?.family;
	if (current === undefined) return;
	const families = shownSystemFonts.value.map((font) => font.family);
	const next = listMove(families.length, families.indexOf(current), event.key, "vertical");
	if (next === null) return;
	event.preventDefault();
	const family = families[next];
	if (family === undefined) return;
	keyboardFamily.value = family;
	const list = event.currentTarget as HTMLElement;
	void nextTick(() => focusFamily(list, family));
}

/** ↓ from the search goes into the list, onto its font that takes Tab. */
function onSearchArrowDown(): void {
	const family = rovingFamily.value;
	if (family !== null) focusFamily(dialogEl.value, family);
}

function authHeader(): Record<string, string> {
	return authStore.token ? { Authorization: `Bearer ${authStore.token}` } : {};
}

async function uploadFiles(files: File[]): Promise<void> {
	tab.value = "imported";
	uploading.value = true;
	error.value = null;

	for (const file of files) {
		try {
			const fd = new FormData();
			fd.append("file", file);
			const resp = await hubFetch(`${hubBaseUrl()}/api/fonts`, {
				method: "POST",
				headers: authHeader(),
				body: fd,
			});
			if (!resp.ok) {
				const msg = await resp.text().catch(() => resp.statusText);
				error.value = { key: "uploadFailed", name: file.name, detail: msg };
				break;
			}
		} catch (e) {
			error.value = { key: "uploadFailed", name: file.name, detail: e instanceof Error ? e.message : String(e) };
			break;
		}
	}

	await configStore.loadFonts();
	uploading.value = false;
}

const { isDragging, onDragEnter, onDragOver, onDragLeave, onDrop } = useFileDrop(
	uploadFiles,
	new Set([".ttf", ".otf", ".woff", ".woff2"]),
);

// A deleted font's card goes with its button, before the files of the others are loaded.
watch(fonts, () => {
	if (props.show) giveLostKeyboardBack(null);
}, { flush: "post" });

async function onDelete(family: string): Promise<void> {
	error.value = null;
	// Its files as listed before the delete: a font imported again under the same
	// name must load anew, not reuse the bytes still held for these (#194).
	const files = fonts.value.find((listed) => listed.family === family)?.files ?? [];
	try {
		const resp = await hubFetch(`${hubBaseUrl()}/api/fonts/${encodeURIComponent(family)}`, {
			method: "DELETE",
			headers: authHeader(),
		});
		if (!resp.ok) {
			const msg = await resp.text().catch(() => resp.statusText);
			error.value = { key: "deleteFailed", name: family, detail: msg };
			return;
		}
	} catch (e) {
		error.value = { key: "deleteFailed", name: family, detail: e instanceof Error ? e.message : String(e) };
		return;
	}

	for (const file of files) {
		try {
			const { kind, name } = parseAssetPath(file.url);
			invalidateAsset(kind, name);
		} catch {
			// Not a path the hub serves: nothing is held for it.
		}
	}
	await configStore.loadFonts();

	if (props.modelValue === family) {
		emit("update:modelValue", undefined);
	}
}

function onSelect(family: string): void {
	emit("update:modelValue", family);
	emit("close");
}

async function onFileInputChange(event: Event): Promise<void> {
	const target = event.target as HTMLInputElement;
	if (!target.files || target.files.length === 0) return;
	const files = Array.from(target.files);
	target.value = "";
	await uploadFiles(files);
}
</script>

<style scoped>
/* One height whatever the tab and the search, so that nothing moves under the pointer. */
:deep(.font-picker-dialog) {
	position: relative;
	height: min(100%, 540px);
}

.font-picker-drop-overlay {
	position: absolute;
	inset: 6px;
	z-index: 10;
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 20px;
	border: 2px dashed var(--s-mark);
	border-radius: 8px;
	background: var(--s-ground);
	font-size: 14px;
	font-weight: 600;
	text-align: center;
	pointer-events: none;
}

.font-picker-error {
	flex-shrink: 0;
	max-height: 30%;
	padding: 8px 20px 0;
	overflow: auto;
	font-size: 12px;
	overflow-wrap: anywhere;
}

.font-picker-tabs {
	display: flex;
	flex-shrink: 0;
	flex-wrap: wrap;
	gap: 4px;
	padding: 10px 16px;
	border-bottom: 1px solid var(--s-line);
}

.font-picker-tab {
	height: 30px;
	padding: 0 12px;
	border: none;
	border-radius: 8px;
	font: inherit;
	font-size: 12px;
	cursor: pointer;
}

.font-picker-tab.surface-row--selected {
	font-weight: 500;
	box-shadow: inset 0 -2px 0 var(--s-mark);
}

/* Above the list while it scrolls. */
.system-font-controls {
	position: sticky;
	top: -12px;
	z-index: 1;
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 12px;
	margin: -12px -20px 4px;
	padding: 12px 20px 8px;
	background: var(--s-ground);
}

.system-font-search {
	flex: 1 1 160px;
}

.system-font-list {
	display: flex;
	flex-direction: column;
	gap: 2px;
	margin: 0;
	padding: 0;
	list-style: none;
}

.system-font-item {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 12px;
	box-sizing: border-box;
	width: 100%;
	padding: 6px 10px;
	border: none;
	border-radius: 8px;
	font: inherit;
	text-align: left;
	cursor: pointer;
	/* The controls stay over the list's top, on two lines in a narrow window. */
	scroll-margin-top: 88px;
}

.system-font-name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.system-font-sample {
	flex-shrink: 0;
	font-size: 14px;
}

.system-font-note {
	margin: 10px 0 0;
	color: var(--s-soft);
	font-size: 12px;
}

.font-picker-empty {
	padding: 24px 0;
	text-align: center;
}

.font-picker-empty:not(.text-error) {
	color: var(--s-soft);
}

.font-picker-list {
	display: flex;
	flex-direction: column;
	gap: 8px;
}
</style>
