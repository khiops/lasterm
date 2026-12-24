<template>
	<Teleport to="body">
		<DialogFrame
			v-if="show"
			ref="frame"
			class="agent-import-dialog"
			role="dialog"
			aria-modal="true"
			:title="text(copy.title)"
			:layer="10000"
			:width="620"
			:close-label="text(copy.closeImport)"
			@close="emit('close')"
			@backdrop="emit('close')"
			@keydown="onDialogKeydown"
		>
			<div class="import-form">
				<p v-if="importableTargets.length === 0" class="modal-empty">
					{{ text(copy.noTargets) }}
				</p>

				<div class="selector-grid">
					<label class="field-label">
						<span>{{ text(copy.os) }}</span>
						<select v-model="selectedOs" class="app-field" :disabled="importableTargets.length === 0">
							<option v-for="os in osOptions" :key="os" :value="os">
								{{ formatOs(os) }}
							</option>
						</select>
					</label>
					<label class="field-label">
						<span>{{ text(copy.arch) }}</span>
						<select v-model="selectedArch" class="app-field" :disabled="archOptions.length === 0">
							<option v-for="arch in archOptions" :key="arch" :value="arch">
								{{ arch }}
							</option>
						</select>
					</label>
					<label class="field-label">
						<span>{{ text(copy.version) }}</span>
						<select v-model="selectedVersion" class="app-field" :disabled="versionOptions.length === 0">
							<option v-for="version in versionOptions" :key="version" :value="version">
								{{ version }}
							</option>
						</select>
					</label>
				</div>

				<div class="drop-grid">
					<!-- A drop zone is also the button that chooses the file (#637): Enter or
					     Space opens the file chooser a click opens. -->
					<div
						class="drop-zone"
						:class="{ 'drop-zone--dragging': isBinaryDragging }"
						role="button"
						tabindex="0"
						@click="binaryInput?.click()"
						@keydown.enter.prevent="binaryInput?.click()"
						@keydown.space.prevent="binaryInput?.click()"
						@dragenter="onBinaryDragEnter"
						@dragover="onBinaryDragOver"
						@dragleave="onBinaryDragLeave"
						@drop="onBinaryDrop"
					>
						<span class="drop-title">{{ text(copy.binary) }}</span>
						<span class="drop-filename">{{ binary?.name ?? text(copy.chooseBinary) }}</span>
						<input
							ref="binaryInput"
							type="file"
							class="hidden-input"
							@change="onBinaryInputChange"
						/>
					</div>

					<div
						class="drop-zone"
						:class="{ 'drop-zone--dragging': isManifestDragging }"
						role="button"
						tabindex="0"
						@click="manifestInput?.click()"
						@keydown.enter.prevent="manifestInput?.click()"
						@keydown.space.prevent="manifestInput?.click()"
						@dragenter="onManifestDragEnter"
						@dragover="onManifestDragOver"
						@dragleave="onManifestDragLeave"
						@drop="onManifestDrop"
					>
						<span class="drop-title">{{ text(copy.manifest) }}</span>
						<span class="drop-filename">
							{{ manifest?.name ?? text(copy.chooseManifest, { filename: manifestNameHint }) }}
						</span>
						<input
							ref="manifestInput"
							type="file"
							accept=".txt"
							class="hidden-input"
							@change="onManifestInputChange"
						/>
					</div>
				</div>

				<AppButton
					v-if="nativePickerAvailable"
					class="native-picker"
					:disabled="pickingNativeFiles"
					@click="pickNativeFiles"
				>
					{{ text(pickingNativeFiles ? copy.opening : copy.openPicker) }}
				</AppButton>

				<label class="attestation app-check">
					<input v-model="attested" type="checkbox" />
					<span>{{ text(copy.attestation) }}</span>
				</label>

				<div
					v-if="importResult"
					class="import-result"
					:class="importResult.verified ? 'text-success' : 'text-error'"
				>
					<strong>{{ importStatus(importResult) }}</strong>
					<span>
						{{
							importResult.message ??
								(importResult.verified
									? text(copy.imported, { version: importResult.version ?? selectedVersion })
									: text(copy.hubRejected))
						}}
					</span>
				</div>
			</div>

			<template #buttons>
				<AppButton size="large" @click="emit('close')">{{ text(copy.close) }}</AppButton>
				<AppButton size="large" kind="main" :disabled="submitDisabled" @click="submit">
					{{ text(submitting ? copy.importing : copy.import) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import type { HostArch, HostOs } from "@lasterm/shared";
import { computed, ref, watch } from "vue";
import { useFileDrop } from "../../composables/useFileDrop.js";
import { useModalFocus } from "../../composables/useModalFocus.js";
import { agentImportMessages as copy } from "../../i18n/agent-import-messages.js";
import { type LocalizedMessage, message } from "../../i18n/messages.js";
import { type AgentImportResult, useAgentManagerStore } from "../../stores/agent-manager.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { pickDesktopAgentImportFiles } from "../../utils/desktop-agent-picker.js";
import { isTauriRuntime } from "../../utils/hub-url.js";
import AppButton from "../AppButton.vue";
import DialogFrame from "../DialogFrame.vue";

const props = defineProps<{
	show: boolean;
}>();

const emit = defineEmits<{
	close: [];
}>();

// A modal dialog (#637): the keyboard goes into it on open and back on close; Esc closes it, and
// Tab stays inside. It is teleported out of Settings, whose keys never reach it.
const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown: onDialogKeydown } = useModalFocus({
	open: () => props.show,
	root: computed(() => frame.value?.card ?? null),
	close: () => emit("close"),
});

const store = useAgentManagerStore();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

const errorLabels: Readonly<Record<string, LocalizedMessage>> = {
	ALREADY_CURRENT: copy.alreadyCurrent,
	ATTESTATION_REQUIRED: copy.attestationRequired,
	BAD_MULTIPART: copy.invalidInput,
	BAD_VERSION: copy.badVersion,
	BUNDLED_TARGET: copy.badTarget,
	CHECKSUM_MISMATCH: copy.checksumFailed,
	CHECKSUM_MISSING: copy.checksumFailed,
	DISK: copy.importFailed,
	IMPORT_FAILED: copy.importFailed,
	INSECURE_CACHE_DIR: copy.insecureCache,
	PICK_FAILED: copy.pickFailed,
	TOO_LARGE: copy.tooLarge,
	UNSUPPORTED_TARGET: copy.badTarget,
};

function importStatus(result: AgentImportResult): string {
	if (result.verified) return text(copy.verified);
	const code = result.code;
	if (code === undefined) return text(copy.rejected);
	const label = Object.hasOwn(errorLabels, code) ? errorLabels[code] : undefined;
	return text(copy.statusWithCode, { status: text(label ?? copy.rejected), code });
}

const selectedOs = ref<HostOs | "">("");
const selectedArch = ref<HostArch | "">("");
const selectedVersion = ref("");
const manifestNameHint = computed(() => `SHA256SUMS-${selectedVersion.value || "version"}.txt`);
const binary = ref<File | null>(null);
const manifest = ref<File | null>(null);
const attested = ref(false);
const submitting = ref(false);
const pickingNativeFiles = ref(false);
const importResult = ref<AgentImportResult | null>(null);
const binaryInput = ref<HTMLInputElement | null>(null);
const manifestInput = ref<HTMLInputElement | null>(null);
const nativePickerAvailable = isTauriRuntime();

const importableTargets = computed(() =>
	store.targets.filter(
		(target) =>
			target.triple !== null &&
			target.status !== "bundled" &&
			target.status !== "error" &&
			target.status !== "unsupported",
	),
);

const osOptions = computed(() => {
	const values = new Set(importableTargets.value.map((target) => target.os));
	return Array.from(values);
});

const archOptions = computed(() => {
	if (!selectedOs.value) return [];
	const values = new Set(
		importableTargets.value
			.filter((target) => target.os === selectedOs.value)
			.map((target) => target.arch),
	);
	return Array.from(values);
});

const selectedTarget = computed(() =>
	importableTargets.value.find(
		(target) => target.os === selectedOs.value && target.arch === selectedArch.value,
	),
);

const versionOptions = computed(() => {
	const values = new Set<string>();
	if (selectedTarget.value?.expectedVersion) values.add(selectedTarget.value.expectedVersion);
	if (store.hubVersion) values.add(store.hubVersion);
	return Array.from(values);
});

const submitDisabled = computed(
	() =>
		submitting.value ||
		pickingNativeFiles.value ||
		!binary.value ||
		!manifest.value ||
		!attested.value ||
		!selectedOs.value ||
		!selectedArch.value ||
		!selectedVersion.value,
);

watch(
	() => props.show,
	(visible) => {
		if (!visible) return;
		binary.value = null;
		manifest.value = null;
		attested.value = false;
		importResult.value = null;
		if (store.targets.length === 0) void store.loadTargets();
		selectFirstAvailableTarget();
	},
);

// The confirmation is about the files chosen when it was ticked.
watch([binary, manifest], () => {
	attested.value = false;
});

watch(importableTargets, () => {
	if (props.show) selectFirstAvailableTarget();
});

watch(selectedOs, () => {
	if (!archOptions.value.includes(selectedArch.value as HostArch)) {
		selectedArch.value = archOptions.value[0] ?? "";
	}
});

watch(versionOptions, () => {
	if (!versionOptions.value.includes(selectedVersion.value)) {
		selectedVersion.value = versionOptions.value[0] ?? "";
	}
});

function selectFirstAvailableTarget(): void {
	if (importableTargets.value.length === 0) {
		selectedOs.value = "";
		selectedArch.value = "";
		selectedVersion.value = "";
		return;
	}

	if (!selectedTarget.value) {
		const first = importableTargets.value[0];
		if (!first) return;
		selectedOs.value = first.os;
		selectedArch.value = first.arch;
	}

	if (!versionOptions.value.includes(selectedVersion.value)) {
		selectedVersion.value = versionOptions.value[0] ?? "";
	}
}

function assignBinary(files: File[]): void {
	binary.value = files[0] ?? null;
	importResult.value = null;
}

function assignManifest(files: File[]): void {
	manifest.value = files[0] ?? null;
	importResult.value = null;
}

const {
	isDragging: isBinaryDragging,
	onDragEnter: onBinaryDragEnter,
	onDragOver: onBinaryDragOver,
	onDragLeave: onBinaryDragLeave,
	onDrop: onBinaryDrop,
} = useFileDrop(assignBinary);

const {
	isDragging: isManifestDragging,
	onDragEnter: onManifestDragEnter,
	onDragOver: onManifestDragOver,
	onDragLeave: onManifestDragLeave,
	onDrop: onManifestDrop,
} = useFileDrop(assignManifest, new Set([".txt"]));

function onBinaryInputChange(event: Event): void {
	const input = event.target as HTMLInputElement;
	assignBinary(Array.from(input.files ?? []));
	input.value = "";
}

function onManifestInputChange(event: Event): void {
	const input = event.target as HTMLInputElement;
	assignManifest(Array.from(input.files ?? []));
	input.value = "";
}

async function pickNativeFiles(): Promise<void> {
	if (!nativePickerAvailable) return;

	pickingNativeFiles.value = true;
	importResult.value = null;
	try {
		const picked = await pickDesktopAgentImportFiles();
		if (picked === null) return;
		if (picked.binary) binary.value = picked.binary;
		if (picked.manifest) manifest.value = picked.manifest;
	} catch (error) {
		importResult.value = {
			code: "PICK_FAILED",
			message: error instanceof Error ? error.message : String(error),
			verified: false,
		};
	} finally {
		pickingNativeFiles.value = false;
	}
}

async function submit(): Promise<void> {
	if (submitDisabled.value || !binary.value || !manifest.value) return;

	submitting.value = true;
	importResult.value = null;
	try {
		importResult.value = await store.importAgent({
			binary: binary.value,
			manifest: manifest.value,
			os: selectedOs.value as HostOs,
			arch: selectedArch.value as HostArch,
			version: selectedVersion.value,
			attested: true,
		});
	} catch (error) {
		importResult.value = {
			code: "IMPORT_FAILED",
			message: error instanceof Error ? error.message : String(error),
			verified: false,
		};
	} finally {
		submitting.value = false;
	}
}

function formatOs(os: HostOs): string {
	if (os === "darwin") return "macOS";
	if (os === "windows") return "Windows";
	return "Linux";
}
</script>

<style scoped>
.import-form {
	display: flex;
	flex-direction: column;
	gap: 14px;
}

.modal-empty {
	margin: 0;
	color: var(--s-soft);
}

.selector-grid {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 10px;
}

.field-label {
	display: flex;
	flex-direction: column;
	gap: 5px;
	font-size: 12px;
	color: var(--s-soft);
}

.drop-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 10px;
}

.drop-zone {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 8px;
	box-sizing: border-box;
	min-height: 104px;
	padding: 12px;
	border: 1px dashed var(--s-edge);
	border-radius: 8px;
	text-align: center;
	cursor: pointer;
}

.drop-zone:hover {
	background: var(--s-hover);
}

.drop-zone--dragging {
	border-color: var(--s-mark);
	background: var(--s-selected);
}

.drop-zone--dragging:hover,
.drop-zone:active {
	background: var(--s-pressed);
}

.drop-zone:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 1px;
}

.drop-title {
	font-size: 12px;
	font-weight: 600;
}

.drop-filename {
	max-width: 100%;
	font-size: 12px;
	color: var(--s-soft);
	overflow-wrap: anywhere;
}

.hidden-input {
	display: none;
}

.native-picker {
	align-self: flex-start;
	height: auto;
	min-height: 30px;
	max-width: 100%;
	padding-block: 5px;
	line-height: 1.3;
	white-space: normal;
}

.attestation {
	align-items: flex-start;
	line-height: 1.45;
}

.import-result {
	display: flex;
	flex-direction: column;
	gap: 3px;
	padding: 9px 11px;
	border: 1px solid currentColor;
	border-radius: 8px;
	font-size: 12px;
	line-height: 1.4;
}

@media (max-width: 620px) {
	.selector-grid,
	.drop-grid {
		grid-template-columns: 1fr;
	}
}
</style>
