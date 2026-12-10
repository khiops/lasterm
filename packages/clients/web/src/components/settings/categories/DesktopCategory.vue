<template>
	<div class="desktop-category">
		<SettingRow
			:label="t('closeBehavior')"
			:description="t('closeBehaviorHelp')"
			scope="global"
			:is-overridden="true"
		>
			<div>
				<SettingControl
					:model-value="closeBehavior"
					type="select"
					:options="closeBehaviorOptions"
					@update:model-value="onCloseBehaviorChange"
				/>
				<p v-if="closeBehaviorError" class="close-behavior-error" role="alert">
					{{ t(closeBehaviorError.key, { detail: closeBehaviorError.detail }) }}
				</p>
			</div>
		</SettingRow>

		<SettingRow
			v-if="explorerVisible !== null"
			:label="t('explorerMenu')"
			scope="global"
			:is-overridden="true"
		>
			<div>
				<SettingControl
					:model-value="explorerVisible"
					type="toggle"
					:confirm-selection="true"
					:disabled="savingExplorer"
					@update:model-value="onExplorerVisibilityChange"
				/>
				<p v-if="explorerError !== null" class="close-behavior-error" role="alert">
					{{ t('explorerSaveFailed', { detail: explorerError }) }}
				</p>
			</div>
		</SettingRow>

		<template v-if="update?.eligible">
			<SettingRow
				:label="t('updates')"
				:description="t('updatesHelp')"
				scope="global"
				:is-overridden="true"
			>
				<div class="update-control">
					<SettingControl
						:model-value="update.mode"
						type="select"
						:options="updateModeOptions"
						:disabled="savingMode"
						@update:model-value="onModeChange"
					/>
					<p v-if="update.loadError" class="update-error" role="alert">{{ update.loadError }}</p>
					<p v-if="modeError !== null" class="update-error" role="alert">{{ t('updateSaveFailed', { detail: modeError }) }}</p>
				</div>
			</SettingRow>

			<SettingRow :label="t('version')" scope="global" :is-overridden="true">
				<span class="update-version">{{ threeParts(update.runningVersion) }}</span>
			</SettingRow>

			<SettingRow :label="t('check')" scope="global" :is-overridden="true">
				<div class="update-check">
					<button
						class="update-button"
						type="button"
						data-update-check
						:disabled="update.checking === 'running'"
						@click="onCheck"
					>
						{{ t('check') }}
					</button>
					<p class="update-status">{{ statusLine }}</p>
					<div v-if="update.offer" class="update-offer">
						<span>{{ t('available') }}</span>
						<button class="update-button" type="button" data-update-opener @click="updates.openFromSettings()">
							{{ t('updateNow') }}
						</button>
						<button class="update-button" type="button" @click="onWhatsNew">{{ t('whatsNew') }}</button>
					</div>
					<p v-if="update.checkError" class="update-error">
						{{ update.checkFailedAt
							? t('checkFailedTime', { detail: update.checkError, date: when(update.checkFailedAt) })
							: t('checkFailed', { detail: update.checkError }) }}
					</p>
					<p v-if="checkPressError" class="update-error" role="alert">{{ checkPressError }}</p>
					<p v-if="linkError" class="update-error" role="alert">{{ linkError }}</p>
				</div>
			</SettingRow>
		</template>
	</div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { desktopSettingsMessages } from "../../../i18n/desktop-settings-messages.js";
import { closeDialogMessages } from "../../../i18n/dialog-messages.js";
import { message } from "../../../i18n/messages.js";
import { useDesktopUpdatesStore } from "../../../stores/desktopUpdates.js";
import { useDisplayLanguageStore } from "../../../stores/display-language.js";
import {
	type CloseBehavior,
	closeBehaviorOptionsForTray,
	closeBehaviorWriteError,
	isCloseBehavior,
	readCloseBehavior,
	saveCloseBehavior,
} from "../../../utils/close-behavior.js";
import { commandError, type UpdateMode, updateCommands } from "../../../utils/desktop-updates.js";
import { readExplorerMenuVisible, saveExplorerMenuVisible } from "../../../utils/desktop-explorer-menu.js";
import SettingControl from "../SettingControl.vue";
import SettingRow from "../SettingRow.vue";

const language = useDisplayLanguageStore();

function t(key: keyof typeof desktopSettingsMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, desktopSettingsMessages[key], parameters);
}

const trayAvailable = ref(false);
const explorerVisible = ref<boolean | null>(null);
const explorerError = ref<string | null>(null);
const savingExplorer = ref(false);

async function onExplorerVisibilityChange(visible: unknown): Promise<void> {
	if (typeof visible !== "boolean" || savingExplorer.value) return;
	savingExplorer.value = true;
	explorerError.value = null;
	try {
		await saveExplorerMenuVisible(visible);
		explorerVisible.value = visible;
	} catch (error) {
		explorerError.value = errorMessage(error);
	} finally {
		savingExplorer.value = false;
	}
}
const closeBehavior = ref<CloseBehavior>("ask");
const closeBehaviorError = ref<{ key: "closeLoadFailed" | "closeSaveFailed"; detail: string } | null>(null);
const closeBehaviorOptions = computed(() =>
	closeBehaviorOptionsForTray(trayAvailable.value, closeBehavior.value).map((option) => ({
		...option,
		label: option.value === "quit"
			? message(language.locale, closeDialogMessages.quit)
			: t(option.disabled ? "hideUnavailable" : option.value),
	})),
);

// ── Updates (STORE-UPDATE-NOTICE, #1214) ──

const updateModeOptions = computed<{ label: string; value: UpdateMode }[]>(() => [
	{ label: t("notify"), value: "ask" },
	{ label: t("storeManages"), value: "auto" },
	{ label: t("noCheck"), value: "off" },
]);

const updates = useDesktopUpdatesStore();
const update = computed(() => updates.state);
const savingMode = ref(false);
const modeError = ref<string | null>(null);
const linkError = ref<string | null>(null);
/** Check for updates itself refused, which is not a failed check. */
const checkPressError = ref<string | null>(null);
/** A Store page asked for and not yet answered: one at a time. */
const opening = ref(false);

function threeParts(version: string): string {
	return version.split(".").slice(0, 3).join(".");
}

function when(iso: string): string {
	return new Date(iso).toLocaleString(language.formatLocale);
}

const statusLine = computed(() => {
	const current = update.value;
	if (!current) return "";
	if (current.checking === "running") return t("checking");
	if (current.checking === "waiting") return t("waiting");
	if (current.lastCheckedAt && !current.offer) {
		return t("noUpdates", { date: when(current.lastCheckedAt) });
	}
	// No answer yet, a failed attempt or none: the failure has its own line beneath (D3).
	if (!current.lastCheckedAt && !current.offer) return t("notChecked");
	return "";
});

async function onModeChange(value: unknown): Promise<void> {
	if (value !== "ask" && value !== "auto" && value !== "off") return;
	savingMode.value = true;
	modeError.value = null;
	try {
		await updateCommands.setMode(value);
	} catch (error) {
		// The selector keeps showing the mode the desktop holds (D3).
		modeError.value = commandError(error);
	} finally {
		savingMode.value = false;
	}
}

async function onCheck(): Promise<void> {
	checkPressError.value = null;
	try {
		await updateCommands.check();
	} catch (error) {
		checkPressError.value = commandError(error);
	}
}

async function onWhatsNew(): Promise<void> {
	if (opening.value) return;
	opening.value = true;
	linkError.value = null;
	try {
		await updateCommands.openStorePage();
	} catch (error) {
		linkError.value = commandError(error);
	} finally {
		opening.value = false;
	}
}

onMounted(async () => {
	void updates.connect();
	void readExplorerMenuVisible().then((visible) => {
		explorerVisible.value = visible;
	}).catch((error: unknown) => console.warn("[desktop] could not read File Explorer preference:", error));
	try {
		closeBehavior.value = await readCloseBehavior();
	} catch (error) {
		closeBehaviorError.value = { key: "closeLoadFailed", detail: errorMessage(error) };
	}
	try {
		const { invoke } = await import("@tauri-apps/api/core");
		trayAvailable.value = await invoke<boolean>("is_tray_available");
	} catch {
		trayAvailable.value = false;
	}
});

async function onCloseBehaviorChange(value: unknown): Promise<void> {
	if (!isCloseBehavior(value)) return;
	const previous = closeBehavior.value;
	closeBehaviorError.value = null;
	const result = await saveCloseBehavior(previous, value);
	closeBehavior.value = result.behavior;
	closeBehaviorError.value = result.error === null
		? null
		: { key: "closeSaveFailed", detail: result.error.slice(closeBehaviorWriteError("").length) };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
</script>

<style scoped>
.close-behavior-error,
.update-error {
	margin: 4px 0 0;
	color: var(--nt-danger);
	font-size: 12px;
}

.update-control {
	max-width: 320px;
}

.update-status {
	margin: 4px 0 0;
	color: var(--nt-text-secondary);
	font-size: 12px;
}

.update-version {
	font-size: 12px;
	color: var(--nt-fg);
}

.update-check {
	max-width: 360px;
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 4px;
}

.update-offer {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	font-size: 12px;
	color: var(--nt-fg);
}

.update-button {
	padding: 4px 10px;
	font-size: 12px;
	font-family: inherit;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
	cursor: pointer;
}

.update-button:disabled {
	cursor: default;
	opacity: 0.6;
}

.update-button:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 2px;
}
</style>
