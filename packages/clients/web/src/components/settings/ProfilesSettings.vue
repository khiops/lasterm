<template>
	<div ref="settingsEl" class="profiles-settings surface-card">
		<!-- ── Form view ──────────────────────────────────────────────────── -->
		<ProfileForm
			v-if="formMode !== 'list'"
			v-bind="editingProfile !== undefined ? { profile: editingProfile } : {}"
			@saved="closeForm"
			@cancel="closeForm"
		/>

		<!-- ── List view ──────────────────────────────────────────────────── -->
		<template v-else>
			<div class="profiles-header">
				<h3 class="profiles-title">{{ t('title') }}</h3>
				<AppButton kind="main" class="profile-add" @click="openCreate">{{ t('add') }}</AppButton>
			</div>

			<div v-if="profilesStore.loading" class="profiles-loading">
				{{ t('loading') }}
			</div>

			<div v-else-if="profilesStore.profiles.length === 0" class="profiles-empty">
				<p class="empty-message">{{ t('empty') }}</p>
				<p class="empty-sub">{{ t('start') }}</p>
			</div>

			<ul v-else class="profile-list" role="list">
				<li
					v-for="(profile, index) in profilesStore.profiles"
					:key="profile.id"
					class="profile-card"
					:data-profile-id="profile.id"
				>
					<!-- Reorder controls -->
					<div class="reorder-col" role="group" :aria-label="t('reorder')">
						<AppButton
							kind="quiet"
							size="small"
							icon
							:disabled="index === 0"
							:label="t('moveProfileUp')"
							:title="t('moveUp')"
							@click="moveUp(index)"
						>
							<AppIcon name="up" />
						</AppButton>
						<AppButton
							kind="quiet"
							size="small"
							icon
							:disabled="index === profilesStore.profiles.length - 1"
							:label="t('moveProfileDown')"
							:title="t('moveDown')"
							@click="moveDown(index)"
						>
							<AppIcon name="down" />
						</AppButton>
					</div>

					<!-- Icon -->
					<div class="profile-icon" :style="iconStyle(profile)">
						{{ profileIcon(profile) }}
					</div>

					<!-- Info -->
					<div class="profile-info">
						<div class="profile-name-row">
							<span class="profile-name">{{ profile.name }}</span>
							<span
								v-if="profile.elevated"
								class="elevated-badge"
								role="img"
								:aria-label="t('elevated')"
								:title="t('elevated')"
							><AppIcon name="lock" /></span>
						</div>
						<span class="profile-shell">{{ profile.shell }}</span>
						<div class="profile-badges">
							<span class="badge">{{ osBadgeLabel(profile.supportedOs) }}</span>
							<span class="badge">
								{{ t(profile.mode === 'shell' ? 'shell' : 'process') }}
							</span>
						</div>
					</div>

					<!-- Actions -->
					<div class="profile-actions">
						<AppButton size="small" class="profile-edit" :label="t('editProfile')" @click="openEdit(profile)">
							{{ t('edit') }}
						</AppButton>
						<AppButton size="small" :label="t('deleteProfile')" @click="confirmDelete(profile)">
							{{ t('delete') }}
						</AppButton>
					</div>
				</li>
			</ul>
		</template>

		<!-- ── Delete confirmation ────────────────────────────────────────── -->
		<Teleport to="body">
			<DialogFrame
				v-if="deletingProfile"
				ref="confirmFrame"
				class="delete-confirm-dialog"
				role="alertdialog"
				aria-modal="true"
				aria-describedby="delete-profile-message"
				:title="t('deleteTitle')"
				:layer="950"
				@backdrop="deletingProfile = null"
				@keydown="onConfirmKeydown"
			>
				<p id="delete-profile-message" class="delete-confirm-msg">
					<InlineMessage :value="profilesSettingsMessages.deleteConfirm">
						<template #name><strong>{{ deletingProfile.name }}</strong></template>
					</InlineMessage>
				</p>
				<template #buttons>
					<AppButton size="large" class="delete-confirm-cancel" @click="deletingProfile = null">
						{{ message(language.locale, dialogActions.cancel) }}
					</AppButton>
					<AppButton size="large" kind="danger" :disabled="deleteInProgress" @click="doDelete">
						{{ t(deleteInProgress ? 'deleting' : 'delete') }}
					</AppButton>
				</template>
			</DialogFrame>
		</Teleport>
	</div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import type { LaunchProfile, SupportedOs } from "@lasterm/shared";
import AppButton from "../AppButton.vue";
import AppIcon from "../AppIcon.vue";
import DialogFrame from "../DialogFrame.vue";
import InlineMessage from "../InlineMessage.vue";
import ProfileForm from "./ProfileForm.vue";
import { giveLostKeyboardBack, useModalFocus } from "../../composables/useModalFocus.js";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { message } from "../../i18n/messages.js";
import { profilesSettingsMessages } from "../../i18n/profile-navigation-messages.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useProfilesStore } from "../../stores/profiles.js";
import { useThemeStore } from "../../stores/theme.js";
import { firstTabbable } from "../../utils/focusable.js";

const profilesStore = useProfilesStore();
const themeStore = useThemeStore();
const language = useDisplayLanguageStore();

function t(key: keyof typeof profilesSettingsMessages): string {
	return message(language.locale, profilesSettingsMessages[key]);
}

// ── View mode ────────────────────────────────────────────────────────────────

type FormMode = "list" | "create" | "edit";
const formMode = ref<FormMode>("list");
const editingProfile = ref<LaunchProfile | undefined>(undefined);

function openCreate(): void {
	editingProfile.value = undefined;
	formMode.value = "create";
	focusName();
}

function openEdit(profile: LaunchProfile): void {
	editingProfile.value = profile;
	formMode.value = "edit";
	focusName();
}

// The list and the form replace each other (#1416): the button pressed goes with its own.
function focusName(): void {
	void nextTick(() => settingsEl.value?.querySelector<HTMLElement>("#pf-name")?.focus());
}

/** Back to the list, the keyboard on "Edit" of the profile the form was for, or on "Add profile". */
function closeForm(): void {
	const id = editingProfile.value?.id;
	formMode.value = "list";
	editingProfile.value = undefined;
	void nextTick(() => {
		const row = [...(settingsEl.value?.querySelectorAll<HTMLElement>("[data-profile-id]") ?? [])].find(
			(el) => el.dataset.profileId === id,
		);
		giveLostKeyboardBack(
			row?.querySelector(".profile-edit") ?? null,
			() => settingsEl.value?.querySelector<HTMLElement>(".profile-add") ?? null,
		);
	});
}

// ── Delete ───────────────────────────────────────────────────────────────────

const deletingProfile = ref<LaunchProfile | null>(null);
const deleteInProgress = ref(false);

// The confirmation is a modal alertdialog (#637): the keyboard goes onto Cancel, the harmless
// answer; Esc cancels; Tab stays inside; and the keyboard comes back to the Delete button, or,
// once the profile is gone with it, to the list's first control.
const settingsEl = ref<HTMLElement | null>(null);
const confirmFrame = ref<InstanceType<typeof DialogFrame> | null>(null);
const confirmEl = computed(() => confirmFrame.value?.card ?? null);
const { onKeydown: onConfirmKeydown } = useModalFocus({
	open: () => deletingProfile.value !== null,
	root: confirmEl,
	close: () => {
		deletingProfile.value = null;
	},
	initial: () => confirmEl.value?.querySelector<HTMLElement>(".delete-confirm-cancel") ?? null,
	fallback: () => firstTabbable(settingsEl.value),
});

function confirmDelete(profile: LaunchProfile): void {
	deletingProfile.value = profile;
}

async function doDelete(): Promise<void> {
	if (!deletingProfile.value || deleteInProgress.value) return;
	deleteInProgress.value = true;
	try {
		await profilesStore.deleteProfile(deletingProfile.value.id);
		deletingProfile.value = null;
	} finally {
		deleteInProgress.value = false;
	}
}

// ── Reorder ──────────────────────────────────────────────────────────────────

async function moveUp(index: number): Promise<void> {
	if (index === 0) return;
	const profiles = [...profilesStore.profiles];
	const temp = profiles[index - 1]!;
	profiles[index - 1] = profiles[index]!;
	profiles[index] = temp;
	profilesStore.profiles = profiles;
	await profilesStore.reorderProfiles(profiles.map((p) => p.id));
}

async function moveDown(index: number): Promise<void> {
	if (index >= profilesStore.profiles.length - 1) return;
	const profiles = [...profilesStore.profiles];
	const temp = profiles[index + 1]!;
	profiles[index + 1] = profiles[index]!;
	profiles[index] = temp;
	profilesStore.profiles = profiles;
	await profilesStore.reorderProfiles(profiles.map((p) => p.id));
}

// ── Display helpers ──────────────────────────────────────────────────────────

function profileIcon(profile: LaunchProfile): string {
	if (profile.iconType === "emoji" && profile.iconValue) {
		return profile.iconValue;
	}
	// Auto-select by shell name
	const shell = profile.shell.toLowerCase();
	if (shell.includes("zsh")) return "🐚";
	if (shell.includes("fish")) return "🐟";
	if (shell.includes("bash")) return "💲";
	if (shell.includes("pwsh") || shell.includes("powershell")) return "🟦";
	if (shell.includes("cmd")) return "⬛";
	return ">";
}

function iconStyle(profile: LaunchProfile): Record<string, string> {
	if (!profile.color) return {};
	const tint = themeStore.hostTint(profile.color);
	return { background: tint.rest, color: tint.text };
}

function osBadgeLabel(os: SupportedOs): string {
	switch (os) {
		case "linux":
			return "Linux";
		case "darwin":
			return "macOS";
		case "windows":
			return "Windows";
		case "any":
			return t("anyOs");
	}
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────

onMounted(async () => {
	await profilesStore.fetchProfiles();
});
</script>

<style scoped>
.profiles-settings {
	display: flex;
	flex-direction: column;
	color: var(--s-text);
}

/* ── Header ──────────────────────────────────────────────────────────────── */

.profiles-header {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 8px;
}

.profiles-title {
	margin: 0;
	font-size: 15px;
	font-weight: 600;
}

/* ── Loading / empty ─────────────────────────────────────────────────────── */

.profiles-loading {
	color: var(--s-soft);
	font-size: 13px;
	padding: 24px 0;
	text-align: center;
}

.profiles-empty {
	padding: 40px 0;
	text-align: center;
}

.empty-message {
	margin: 0;
	font-size: 14px;
}

.empty-sub {
	margin: 4px 0 0;
	font-size: 12px;
	color: var(--s-soft);
}

/* ── Profile list ────────────────────────────────────────────────────────── */

.profile-list {
	list-style: none;
	margin: 0;
	padding: 0;
}

.profile-card {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px;
	padding: 10px 0;
}

.profile-card + .profile-card {
	border-top: 1px solid var(--s-line);
}

.reorder-col {
	display: flex;
	flex-direction: column;
}

/* ── Icon ────────────────────────────────────────────────────────────────── */

.profile-icon {
	width: 36px;
	height: 36px;
	flex-shrink: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	background: var(--s-hover);
	border-radius: 8px;
	font-size: 18px;
	font-family: monospace;
}

/* ── Info ────────────────────────────────────────────────────────────────── */

.profile-info {
	flex: 1 1 120px;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 3px;
}

.profile-name-row {
	display: flex;
	align-items: center;
	gap: 6px;
}

.profile-name {
	min-width: 0;
	font-size: 13px;
	font-weight: 600;
	overflow-wrap: anywhere;
}

.elevated-badge {
	display: inline-flex;
	color: var(--s-soft);
}

.profile-shell {
	font-size: 11px;
	color: var(--s-soft);
	font-family: monospace;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.profile-badges {
	display: flex;
	gap: 4px;
	flex-wrap: wrap;
}

.badge {
	padding: 1px 7px;
	border: 1px solid var(--s-line);
	border-radius: 10px;
	font-size: 11px;
	color: var(--s-soft);
}

/* ── Actions ─────────────────────────────────────────────────────────────── */

.profile-actions {
	display: flex;
	gap: 6px;
	flex-shrink: 0;
}

.delete-confirm-msg {
	margin: 0;
	color: var(--s-soft);
}

.delete-confirm-msg strong {
	color: var(--s-text);
}
</style>
