<template>
	<AppMenu
		class="profile-dropdown"
		:role="showQuickInput ? 'group' : 'menu'"
		:open="visible"
		:x="at.x"
		:y="at.y"
		align-end
		:label="t('title')"
		:opener="() => anchorEl"
		@close="emit('close')"
	>
		<p v-if="loadingProfiles" class="profile-dropdown__loading text-soft" role="menuitem" aria-disabled="true">
			{{ t('loading') }}
		</p>

		<template v-else>
			<!-- A menu holds no field: beside it, the profiles are one of their own. -->
			<div v-if="visibleProfiles.length > 0" :role="showQuickInput ? 'menu' : undefined" :aria-label="showQuickInput ? t('title') : undefined">
				<AppMenuItem
					v-for="profile in visibleProfiles"
					:key="profile.id"
					@choose="profilesStore.spawnFromProfile(profile.id)"
				>
					<span class="profile-dropdown__entry">
						<span class="profile-dropdown__icon" aria-hidden="true">
							<template v-if="profile.iconType === 'emoji' && profile.iconValue">{{ profile.iconValue }}</template>
							<AppIcon v-else name="play" />
						</span>
						<span class="profile-dropdown__info">
							<span
								class="profile-dropdown__name"
								:class="{ 'profile-dropdown__name--default': isDefault(profile.id) }"
							>
								{{ profile.name }}
								<span v-if="isDefault(profile.id)" class="profile-dropdown__default-mark" role="img" :aria-label="t('default')">
									<AppIcon name="check" />
								</span>
							</span>
							<span class="profile-dropdown__shell" :title="profile.shell">{{ truncateShell(profile.shell) }}</span>
						</span>
					</span>
				</AppMenuItem>
			</div>

			<hr v-if="visibleProfiles.length > 0" />

			<AppMenuItem v-if="!showQuickInput" keep-open @choose="showQuickInput = true">
				<span class="profile-dropdown__entry">
					<span class="profile-dropdown__icon" aria-hidden="true"><AppIcon name="keyboard" /></span>
					{{ t('runCommand') }}
				</span>
			</AppMenuItem>
			<QuickCommandInput v-else @close="emit('close')" />
		</template>
	</AppMenu>
</template>

<script setup lang="ts">
import type { HostVisibleProfile } from "../stores/profiles.js";
import { ref, watch } from "vue";
import { message } from "../i18n/messages.js";
import { profileDropdownMessages } from "../i18n/profile-navigation-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useProfilesStore } from "../stores/profiles.js";
import AppIcon from "./AppIcon.vue";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";
import QuickCommandInput from "./QuickCommandInput.vue";

const props = defineProps<{
	visible: boolean;
	/** Anchor element — the dropdown will align to its bottom-right edge. */
	anchorEl: HTMLElement | null;
	/** Active host ID for fetching host-specific profiles. */
	hostId: string | null;
}>();

const emit = defineEmits<{
	(e: "close"): void;
}>();

const profilesStore = useProfilesStore();
const language = useDisplayLanguageStore();

function t(key: keyof typeof profileDropdownMessages): string {
	return message(language.locale, profileDropdownMessages[key]);
}

const loadingProfiles = ref(false);
const visibleProfiles = ref<HostVisibleProfile[]>([]);
const showQuickInput = ref(false);

/** Under the button that opens it, their right edges in line. */
const at = ref({ x: 0, y: 0 });

// -------------------------------------------------------------------------
// Load profiles when visible
// -------------------------------------------------------------------------

/** The openings so far: the answer to an earlier one is not this one's. */
let openings = 0;

watch(
	() => props.visible,
	async (isVisible) => {
		const opening = ++openings;
		showQuickInput.value = false;
		visibleProfiles.value = [];
		loadingProfiles.value = false;
		if (!isVisible) return;

		const anchor = props.anchorEl?.getBoundingClientRect();
		if (anchor !== undefined) at.value = { x: anchor.right, y: anchor.bottom + 4 };
		if (props.hostId === null) return;

		loadingProfiles.value = true;
		let profiles: HostVisibleProfile[];
		try {
			profiles = await profilesStore.fetchHostProfiles(props.hostId);
		} catch {
			profiles = [];
		}
		if (opening !== openings) return;
		visibleProfiles.value = profiles;
		loadingProfiles.value = false;
	},
);

// The profiles are those of the host it was opened for.
watch(
	() => props.hostId,
	() => {
		if (props.visible) emit("close");
	},
);

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

/**
 * Whether a profile is the host's default: the one a new terminal starts, the
 * user's choice or else its agent's (#802). The hub lists it first, so it is
 * also the one Ctrl+Shift+1 starts.
 */
function isDefault(profileId: string): boolean {
	const profile = visibleProfiles.value.find((p) => p.id === profileId);
	return profile?.overrideType === "default";
}

function truncateShell(shell: string): string {
	const max = 28;
	if (shell.length <= max) return shell;
	const parts = shell.split("/");
	const name = parts[parts.length - 1] ?? shell;
	if (name.length <= max) return `…/${name}`;
	return `${name.slice(0, max)}…`;
}
</script>

<style scoped>
.profile-dropdown__loading {
	margin: 0;
	padding: 6px 10px;
}

.profile-dropdown__entry {
	display: flex;
	align-items: center;
	gap: 9px;
}

.profile-dropdown__icon {
	flex-shrink: 0;
	width: 18px;
	text-align: center;
	font-size: 13px;
}

.profile-dropdown__icon svg {
	display: block;
	width: 14px;
	height: 14px;
	margin: 0 auto;
}

.profile-dropdown__info {
	display: flex;
	flex-direction: column;
	min-width: 0;
}

.profile-dropdown__name--default {
	font-weight: 600;
}

.profile-dropdown__default-mark svg {
	width: 12px;
	height: 12px;
	vertical-align: -2px;
	color: var(--s-mark);
}

.profile-dropdown__shell {
	font-size: 11px;
	color: var(--s-soft);
}
</style>
