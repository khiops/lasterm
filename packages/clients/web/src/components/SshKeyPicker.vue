<template>
	<Teleport to="body">
		<DialogFrame
			v-if="show"
			ref="frame"
			class="ssh-picker-dialog"
			role="dialog"
			aria-modal="true"
			:title="text(copy.title)"
			:close-label="text(copy.close)"
			:layer="10000"
			:width="560"
			@close="emit('close')"
			@backdrop="emit('close')"
			@keydown="onKeydown"
			@dragenter="onDragEnter"
			@dragover="onDragOver"
			@dragleave="onDragLeave"
			@drop="onDrop"
		>
			<template #top>
				<!-- Drag overlay -->
				<div v-if="isDragging" class="ssh-picker-drop-overlay">
					<AppIcon name="upload" class="ssh-picker-drop-icon" />
					<div class="ssh-picker-drop-hint">{{ text(copy.drop) }}</div>
					<div class="text-soft">{{ text(copy.permissions, { command: "chmod 600" }) }}</div>
				</div>

				<!-- Breadcrumb -->
				<div class="ssh-picker-breadcrumb">
					<AppButton kind="quiet" size="small" class="breadcrumb-seg" @click="navigateTo('')">~/.ssh</AppButton>
					<template v-for="(seg, idx) in breadcrumbSegments" :key="idx">
						<span class="text-soft">/</span>
						<AppButton
							kind="quiet"
							size="small"
							class="breadcrumb-seg"
							@click="navigateTo(breadcrumbSegments.slice(0, idx + 1).join('/'))"
						>
							{{ seg }}
						</AppButton>
					</template>
				</div>
			</template>

			<!-- Body -->
			<div v-if="loading" class="ssh-picker-empty text-soft">{{ text(copy.loading) }}</div>
			<div v-else-if="entries.length === 0" class="ssh-picker-empty text-soft">
				{{ text(copy.empty, { upload: text(copy.upload) }) }}
			</div>
			<div v-else class="ssh-picker-list">
				<SshKeyCard
					v-for="entry in entries"
					:key="entry.name"
					:entry="entry"
					:selected="isSelected(entry)"
					@select="onSelect(entry)"
					@delete="onDelete(entry)"
				/>
			</div>

			<template #buttons>
				<AppButton size="large" @click="emit('close')">{{ text(copy.close) }}</AppButton>
				<AppButton size="large" class="ssh-picker-add-btn" :disabled="uploading" @click="fileInput?.click()">
					{{ text(uploading ? copy.uploading : copy.upload) }}
				</AppButton>
				<input
					ref="fileInput"
					type="file"
					multiple
					style="display: none"
					@change="onFileInputChange"
				/>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import type { SshKeyEntry } from "@lasterm/shared";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import DialogFrame from "./DialogFrame.vue";
import SshKeyCard from "./SshKeyCard.vue";
import { useFileDrop } from "../composables/useFileDrop.js";
import { useModalFocus } from "../composables/useModalFocus.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { sshKeyPickerMessages as copy } from "../i18n/ssh-import-messages.js";
import { useToastStore } from "../stores/toast.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { hubFetch } from "../utils/hub-fetch.js";

const props = defineProps<{
	modelValue: string | undefined;
	show: boolean;
}>();

const emit = defineEmits<{
	"update:modelValue": [path: string];
	close: [];
}>();

const toastStore = useToastStore();
const authStore = useAuthStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

function detailOf(reason: unknown): string {
	return reason instanceof Error ? reason.message : String(reason);
}

const currentDir = ref("");
const entries = ref<SshKeyEntry[]>([]);
const loading = ref(false);
const uploading = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => props.show,
	root: computed(() => frame.value?.card ?? null),
	close: () => emit("close"),
});

const breadcrumbSegments = computed(() =>
	currentDir.value ? currentDir.value.split("/").filter(Boolean) : [],
);

function authHeader(): Record<string, string> {
	return authStore.token ? { Authorization: `Bearer ${authStore.token}` } : {};
}

async function loadEntries(): Promise<void> {
	loading.value = true;
	try {
		const params = currentDir.value ? `?dir=${encodeURIComponent(currentDir.value)}` : "";
		const resp = await hubFetch(`${hubBaseUrl()}/api/ssh-keys${params}`, { headers: authHeader() });
		if (!resp.ok) {
			const msg = await resp.text().catch(() => resp.statusText);
			toastStore.show("error", text(copy.loadFailed, { detail: msg }));
			return;
		}
		const data = (await resp.json()) as { path: string; entries: SshKeyEntry[] };
		entries.value = data.entries;
	} catch (e) {
		toastStore.show("error", text(copy.loadFailed, { detail: detailOf(e) }));
	} finally {
		loading.value = false;
	}
}

function navigateTo(dir: string): void {
	currentDir.value = dir;
}

watch(() => props.show, (visible) => {
	if (visible) {
		currentDir.value = "";
		void loadEntries();
	}
});

watch(currentDir, () => {
	void loadEntries();
});

function isSelected(entry: SshKeyEntry): boolean {
	if (entry.type !== "key") return false;
	const tildeDir = currentDir.value ? `~/.ssh/${currentDir.value}/${entry.name}` : `~/.ssh/${entry.name}`;
	return props.modelValue === tildeDir;
}

function onSelect(entry: SshKeyEntry): void {
	if (entry.type === "directory") {
		const newDir = currentDir.value ? `${currentDir.value}/${entry.name}` : entry.name;
		navigateTo(newDir);
	} else {
		const tildePath = currentDir.value
			? `~/.ssh/${currentDir.value}/${entry.name}`
			: `~/.ssh/${entry.name}`;
		emit("update:modelValue", tildePath);
		emit("close");
	}
}

async function onDelete(entry: SshKeyEntry): Promise<void> {
	try {
		const deleteParams = new URLSearchParams({ name: entry.name });
		if (currentDir.value) deleteParams.set("dir", currentDir.value);
		const resp = await hubFetch(`${hubBaseUrl()}/api/ssh-keys?${deleteParams.toString()}`, {
			method: "DELETE",
			headers: authHeader(),
		});
		if (!resp.ok) {
			const msg = await resp.text().catch(() => resp.statusText);
			toastStore.show("error", text(copy.deleteFailed, { name: entry.name, detail: msg }));
			return;
		}
	} catch (e) {
		toastStore.show("error", text(copy.deleteFailed, { name: entry.name, detail: detailOf(e) }));
		return;
	}
	await loadEntries();
}

async function uploadFiles(files: File[]): Promise<void> {
	uploading.value = true;
	for (const file of files) {
		try {
			const fd = new FormData();
			// Before the file: the hub only reads the fields that precede it (#768).
			if (currentDir.value) fd.append("dir", currentDir.value);
			fd.append("file", file);
			const resp = await hubFetch(`${hubBaseUrl()}/api/ssh-keys`, {
				method: "POST",
				headers: authHeader(),
				body: fd,
			});
			if (!resp.ok) {
				const msg = await resp.text().catch(() => resp.statusText);
				toastStore.show("error", text(copy.uploadFailed, { name: file.name, detail: msg }));
				break;
			}
		} catch (e) {
			toastStore.show("error", text(copy.uploadFailed, { name: file.name, detail: detailOf(e) }));
			break;
		}
	}
	await loadEntries();
	uploading.value = false;
}

const { isDragging, onDragEnter, onDragOver, onDragLeave, onDrop } = useFileDrop(uploadFiles);

async function onFileInputChange(event: Event): Promise<void> {
	const target = event.target as HTMLInputElement;
	if (!target.files || target.files.length === 0) return;
	const files = Array.from(target.files);
	target.value = "";
	await uploadFiles(files);
}
</script>

<style scoped>
/* The dropped files' veil covers the card, which the frame draws. */
:deep(.ssh-picker-dialog) {
	position: relative;
}

.ssh-picker-drop-overlay {
	position: absolute;
	inset: 0;
	z-index: 10;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 6px;
	padding: 20px;
	border: 2px dashed var(--s-mark);
	border-radius: 11px;
	background: var(--s-ground);
	text-align: center;
	pointer-events: none;
}

.ssh-picker-drop-icon {
	width: 28px;
	height: 28px;
}

.ssh-picker-drop-hint {
	font-size: 14px;
	font-weight: 600;
}

.ssh-picker-breadcrumb {
	display: flex;
	flex-shrink: 0;
	flex-wrap: wrap;
	align-items: center;
	max-height: 25vh;
	overflow: auto;
	padding: 6px 12px 0;
}

.breadcrumb-seg {
	max-width: 100%;
	height: auto;
	min-height: 24px;
	overflow-wrap: anywhere;
	white-space: normal;
	text-align: start;
	font-family: ui-monospace, "SFMono-Regular", monospace;
	font-size: 12px;
}

.ssh-picker-empty {
	padding: 24px 0;
	text-align: center;
}

.ssh-picker-list {
	display: grid;
	gap: 8px;
}
</style>
