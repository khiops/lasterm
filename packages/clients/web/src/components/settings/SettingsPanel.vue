<template>
	<Teleport to="body">
		<Transition name="settings-fade">
			<!-- biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: the backdrop, not a control; Esc closes Settings (#637) -->
			<div
				v-if="visible"
				class="settings-overlay"
				:class="{ 'settings-overlay--centre': themeStore.appearance.settingsPlacement === 'centre' }"
				@mousedown.self.prevent="$emit('close')"
			>
				<Transition name="settings-slide">
					<!-- biome-ignore lint/a11y/noNoninteractiveElementInteractions: the dialog's own keys, Esc and Tab kept inside it (#637) -->
					<div
						v-if="visible"
						ref="panelEl"
						class="settings-panel"
						role="dialog"
						:aria-label="copy(settingsMessages.title)"
						aria-modal="true"
						data-own-shortcut="settings.open"
						tabindex="-1"
						@keydown="onPanelKeydown"
					>
						<div class="settings-header">
							<h2 class="settings-title">{{ copy(settingsMessages.title) }}</h2>
							<button
								ref="closeEl"
								class="settings-close"
								type="button"
								:aria-label="copy(settingsMessages.close)"
								@click="$emit('close')"
							>
								&#10005;
							</button>
						</div>

						<ScopeTabBar
							v-model="settingsStore.activeScope"
							v-bind="{
								...(hostName !== undefined && { hostName }),
								...(channelName !== undefined && { channelName }),
							}"
							:show-host="showHost"
							:show-channel="showChannel"
						/>

						<div class="settings-body">
							<CategoryNav
								v-model="settingsStore.activeCategory"
								:scope="settingsStore.activeScope"
								:show-desktop="runsInTauri"
								@enter-detail="focusDetail"
							/>
							<!-- Focusable itself, for a category with no control: → still goes in. -->
							<div ref="contentEl" class="settings-content" tabindex="-1">
								<DisplayLanguageSetting
									v-if="settingsStore.activeScope === 'global' && settingsStore.activeCategory === 'appearance'"
								/>
								<div v-if="settingsStore.loading" class="settings-loading">
									{{ copy(settingsMessages.loading) }}
								</div>
								<template v-else>
									<AppearanceCategory
										v-if="settingsStore.activeCategory === 'appearance'"
										:class="{ 'appearance-with-language': settingsStore.activeScope === 'global' }"
										:scope="settingsStore.activeScope"
									/>
									<WallpaperCategory
										v-else-if="settingsStore.activeCategory === 'wallpaper'"
										:scope="settingsStore.activeScope"
									/>
									<ProfilesSettings
										v-else-if="settingsStore.activeCategory === 'profiles'"
									/>
									<EnvironmentCategory
										v-else-if="settingsStore.activeCategory === 'environment'"
										:scope="settingsStore.activeScope"
									/>
									<ElevationCategory
										v-else-if="settingsStore.activeCategory === 'elevation'"
										:scope="settingsStore.activeScope"
									/>
									<AgentManagerCategory
										v-else-if="settingsStore.activeCategory === 'agents'"
										:desktop-version="desktopVersion"
									/>
									<LogsCategory
										v-else-if="settingsStore.activeCategory === 'logs'"
									/>
									<DesktopCategory
										v-else-if="settingsStore.activeCategory === 'desktop'"
									/>
									<ConfirmationsCategory
										v-else-if="settingsStore.activeCategory === 'confirmations'"
									/>
									<SchemaCategory
										v-else-if="settingsStore.activeCategory !== 'keybindings'"
										:category="settingsStore.activeCategory"
										:scope="settingsStore.activeScope"
										v-bind="hostName !== undefined ? { hostName } : {}"
									/>
									<KeybindingsCategory v-else />
								</template>
							</div>
						</div>

						<!-- The keys that work where the keyboard is (#639) -->
						<KeyHintStrip :resolve="keyHintsAt" />

						<!-- About footer -->
						<div class="settings-footer">
							<button
								class="settings-about-btn"
								type="button"
								@click="showAbout = true"
							>
								{{ copy(settingsMessages.about) }}
							</button>
						</div>
					</div>
				</Transition>
			</div>
		</Transition>
	</Teleport>

	<AboutModal :show="showAbout" @close="showAbout = false" />
</template>

<script setup lang="ts">
import { DEFAULT_CHANNEL_NAME } from '@lasterm/shared';
import { computed, nextTick, ref, watch } from 'vue';
import { useChannelsStore } from '../../stores/channels.js';
import { windowShortcutOf } from '../../utils/app-shortcuts.js';
import { routedShortcut, settingsShortcut } from '../../utils/shortcut-presses.js';
import { nextInCycle } from '../../utils/focus-zones.js';
import { firstTabbable, trapTab } from '../../utils/focusable.js';
import { controlKindOf, type KeyHint, settingsKeyHints } from '../../utils/key-hints.js';
import { useHostsStore } from '../../stores/hosts.js';
import { type Scope, useSettingsStore } from '../../stores/settings.js';
import { useThemeStore } from '../../stores/theme.js';
import { useToastStore } from '../../stores/toast.js';
import AboutModal from '../AboutModal.vue';
import KeyHintStrip from '../KeyHintStrip.vue';
import CategoryNav from './CategoryNav.vue';
import DisplayLanguageSetting from './DisplayLanguageSetting.vue';
import AgentManagerCategory from './categories/AgentManagerCategory.vue';
import AppearanceCategory from './categories/AppearanceCategory.vue';
import DesktopCategory from './categories/DesktopCategory.vue';
import ConfirmationsCategory from './categories/ConfirmationsCategory.vue';
import ElevationCategory from './categories/ElevationCategory.vue';
import EnvironmentCategory from './categories/EnvironmentCategory.vue';
import KeybindingsCategory from './categories/KeybindingsCategory.vue';
import LogsCategory from './categories/LogsCategory.vue';
import SchemaCategory from './categories/SchemaCategory.vue';
import WallpaperCategory from './categories/WallpaperCategory.vue';
import ProfilesSettings from './ProfilesSettings.vue';
import ScopeTabBar from './ScopeTabBar.vue';
import { isTauriRuntime } from '../../utils/hub-url.js';
import { message, type LocalizedMessage } from '../../i18n/messages.js';
import { settingsMessages } from '../../i18n/settings-messages.js';
import { terminalMessages } from '../../i18n/terminal-messages.js';
import { useDisplayLanguageStore } from '../../stores/display-language.js';

const props = defineProps<{
	visible: boolean;
	desktopVersion?: string | undefined;
}>();

const emit = defineEmits<{
	close: [];
}>();

const settingsStore = useSettingsStore();
const hostsStore = useHostsStore();
const channelsStore = useChannelsStore();
const toastStore = useToastStore();
const themeStore = useThemeStore();
const language = useDisplayLanguageStore();
const copy = (key: LocalizedMessage) => message(language.locale, key);

const showAbout = ref(false);
const runsInTauri = isTauriRuntime();

// ─── Derived context ──────────────────────────────────────────────────
//
// The host and the terminal the Host and Channel scopes edit: the ones Settings was opened at
// (`openAt`, #835), else the ones the sidebar selects. Opening at one never changes the sidebar.

const contextHostId = computed(() =>
	settingsStore.target !== null ? settingsStore.target.hostId : hostsStore.selectedHostId,
);
const contextChannelId = computed(() =>
	settingsStore.target !== null ? settingsStore.target.channelId : channelsStore.selectedChannelId,
);

const showHost = computed(() => contextHostId.value !== null);
const showChannel = computed(() => contextChannelId.value !== null);

const hostName = computed(() => {
	if (!contextHostId.value) return undefined;
	const host = hostsStore.hosts.find((h) => h.id === contextHostId.value);
	return host?.label ?? undefined;
});

const channelName = computed(() => {
	if (!contextChannelId.value) return undefined;
	const ch = channelsStore.channels.find((c) => c.id === contextChannelId.value);
	return ch?.displayTitle ?? DEFAULT_CHANNEL_NAME;
});

// ─── Load cascade when panel opens ────────────────────────────────────
//
// And again when it is opened at another place while open. The place it was opened at holds
// while it is open only: closing forgets it.

watch(
	() => [props.visible, contextHostId.value, contextChannelId.value] as const,
	([isVisible, hostId, channelId], [wasVisible]) => {
		if (!isVisible) {
			if (wasVisible) settingsStore.target = null;
			return;
		}
		void settingsStore.loadCascade(hostId ?? undefined, channelId ?? undefined);
	},
);

// ─── The keyboard (#637) ──────────────────────────────────────────────
//
// On open the keyboard lands on the current category of the menu, and on close it goes back to
// where it was. ↑ and ↓ move along the menu (CategoryNav), → or Enter go into the detail, and
// Esc or Shift+Tab from the detail's first control come back. Esc elsewhere closes. F6 moves
// between the menu, the detail and the close button, and Tab stays inside: the panel is modal.

const panelEl = ref<HTMLElement | null>(null);
const contentEl = ref<HTMLElement | null>(null);
const closeEl = ref<HTMLElement | null>(null);

/** The panel's own zones, in the order F6 visits them. */
const SETTINGS_ZONES = ['menu', 'detail', 'close'] as const;
type SettingsZone = (typeof SETTINGS_ZONES)[number];

/** Where the keyboard was before the panel opened, to go back to on close. */
let returnFocusTo: HTMLElement | null = null;

watch(
	() => props.visible,
	(isVisible) => {
		if (isVisible) {
			const active = document.activeElement;
			returnFocusTo = active instanceof HTMLElement && active !== document.body ? active : null;
			void nextTick(focusMenu);
			return;
		}
		const back = returnFocusTo;
		returnFocusTo = null;
		if (back?.isConnected === true) back.focus();
	},
);

/** The current category's item in the menu: the one that takes Tab there. */
function menuItem(): HTMLElement | null {
	return panelEl.value?.querySelector<HTMLElement>('.category-nav [tabindex="0"]') ?? null;
}

/**
 * The detail's first control, or the detail itself when it has none. A control counts whatever
 * its size: a switch's checkbox has no box of its own to speak of (utils/focusable.ts).
 */
function detailEntry(): HTMLElement | null {
	return firstTabbable(contentEl.value) ?? contentEl.value;
}

function focusMenu(): void {
	menuItem()?.focus();
}

function focusDetail(): void {
	void nextTick(() => detailEntry()?.focus());
}

function zoneOf(target: Element): SettingsZone | null {
	if (target.closest('.category-nav') !== null) return 'menu';
	if (contentEl.value?.contains(target) === true) return 'detail';
	if (target === closeEl.value) return 'close';
	return null;
}

/**
 * The keys the strip names for where the keyboard is in the panel, from its zone and its control.
 * None in a dialog of its own (a confirmation), whose keys are that dialog's.
 */
function keyHintsAt(el: Element): readonly KeyHint[] | null {
	const panel = panelEl.value;
	if (panel === null || el.closest('[aria-modal="true"]') !== panel) return null;
	return settingsKeyHints(zoneOf(el), controlKindOf(el));
}

function zoneEntry(zone: SettingsZone): HTMLElement | null {
	if (zone === 'menu') return menuItem();
	if (zone === 'detail') return detailEntry();
	return closeEl.value;
}

function onPanelKeydown(event: KeyboardEvent): void {
	const target = event.target as HTMLElement;
	// A dialog open inside the panel (a confirmation) keeps its keys: they are its own.
	if (target.closest('[aria-modal="true"]') !== panelEl.value) return;
	// F6, Shift+F6 and their Ctrl chords, from the shortcut table: the window leaves them to this
	// dialog (it takes the keys that move the keyboard, and runs none behind a modal), and they
	// move between its own zones.
	const shortcut = settingsShortcut(event) ??
		(routedShortcut(event) === undefined ? windowShortcutOf(event) : null);
	if (shortcut === 'zone.next' || shortcut === 'zone.previous') {
		event.preventDefault();
		const next = nextInCycle(
			SETTINGS_ZONES,
			zoneOf(target),
			shortcut === 'zone.next' ? 1 : -1,
			(zone) => zoneEntry(zone) !== null,
		);
		if (next !== null) zoneEntry(next)?.focus();
		return;
	}
	// A control that used the key itself — an open dropdown's Esc — keeps it.
	if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
	if (event.key === 'Escape' && !event.shiftKey) {
		event.preventDefault();
		// From the detail, back to its category in the menu; anywhere else, the panel closes.
		if (zoneOf(target) === 'detail') focusMenu();
		else emit('close');
		return;
	}
	if (event.key !== 'Tab') return;
	if (event.shiftKey && zoneOf(target) === 'detail' && target === detailEntry()) {
		event.preventDefault();
		focusMenu();
		return;
	}
	// The panel is modal: Tab goes round inside it.
	trapTab(event, panelEl.value);
}

// ─── Auto-fallback scope when context changes ─────────────────────────

watch(
	() => showHost.value,
	(hasHost) => {
		if (!hasHost && settingsStore.activeScope === 'host') {
			settingsStore.activeScope = 'global';
		}
	},
);

watch(
	() => showChannel.value,
	(hasChannel) => {
		if (!hasChannel && settingsStore.activeScope === 'channel') {
			settingsStore.activeScope = 'global';
		}
	},
);

// ─── Toast when no overrides at the active scope (auto-fallback) ───────

/**
 * Returns true if the terminal section has zero explicit overrides at
 * the given scope (i.e. every value will fall back to a higher scope).
 */
function hasNoScopeOverrides(scope: Scope): boolean {
	if (scope === 'global') return false;
	if (!settingsStore.cascade) return false;
	const layer = scope === 'host' ? settingsStore.cascade.terminal.host : settingsStore.cascade.terminal.channel;
	if (!layer) return true;
	// If every own key is null/undefined the scope has no overrides
	return Object.values(layer as Record<string, unknown>).every((v) => v === null || v === undefined);
}

watch(
	() => settingsStore.activeScope,
	(scope) => {
		if (scope === 'global') return;
		if (!settingsStore.cascade) return;
		if (hasNoScopeOverrides(scope)) {
			const host = hostName.value;
			const text = () =>
				scope === 'host'
					? message(language.locale, settingsMessages.noHostOverrides, {
							host: host ?? copy(terminalMessages.thisHost),
						})
					: copy(settingsMessages.noTerminalOverrides);
			toastStore.show('info', text, 3000);
		}
	},
);
</script>

<style scoped>
.settings-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay);
	display: flex;
	justify-content: flex-end;
	z-index: 900;
}

.settings-panel {
	width: 680px;
	max-width: calc(100vw - 64px);
	height: 100%;
	background: var(--nt-bg);
	border-left: 1px solid var(--nt-border);
	box-shadow: var(--nt-shadow);
	display: flex;
	flex-direction: column;
	overflow: hidden;
}

/* In the middle, where the window has room for the panel and a margin round it; a narrower
   window keeps the panel on the right. 744px is the panel's 680px and two 32px margins; under
   480px of height the margins would leave the detail no room. */
@media (min-width: 744px) and (min-height: 480px) {
	.settings-overlay--centre {
		justify-content: center;
		align-items: center;
		padding: 32px;
	}

	.settings-overlay--centre .settings-panel {
		box-sizing: border-box;
		height: min(100%, 640px);
		max-width: 100%;
		border: 1px solid var(--nt-border);
		border-radius: 12px;
	}

	/* No slide in from an edge: the overlay's fade is enough. */
	.settings-overlay--centre .settings-slide-enter-from,
	.settings-overlay--centre .settings-slide-leave-to {
		transform: none;
	}
}

.settings-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 16px 20px;
	border-bottom: 1px solid var(--nt-border);
	flex-shrink: 0;
}

.settings-title {
	margin: 0;
	font-size: 15px;
	font-weight: 700;
	color: var(--nt-fg);
}

.settings-close {
	background: transparent;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 16px;
	cursor: pointer;
	padding: 4px;
	line-height: 1;
	border-radius: 4px;
}

.settings-close:hover {
	color: var(--nt-fg);
	background: var(--nt-hover);
}

/* The keyboard's place, on every control of the panel and of its categories (#637): a ring in
   the theme's accent. A mouse click shows none. */
.settings-panel :deep(:focus-visible) {
	outline: 2px solid var(--nt-accent);
	outline-offset: 2px;
}

/* The panel and the detail take the keyboard only to hand it on: inside, the ring. */
.settings-panel:focus-visible,
.settings-content:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: -2px;
}

.settings-body {
	flex: 1;
	display: flex;
	overflow: hidden;
}

.settings-content {
	flex: 1;
	overflow-y: auto;
	padding: 20px;
	scrollbar-width: thin;
	scrollbar-color: var(--nt-scrollbar-thumb) var(--nt-scrollbar-track);
}

.appearance-with-language {
	margin-block-start: 12px;
}

.settings-loading {
	display: flex;
	align-items: center;
	justify-content: center;
	height: 100%;
	color: var(--nt-text-secondary);
	font-size: 13px;
}

.settings-footer {
	flex-shrink: 0;
	padding: 10px 16px;
	border-top: 1px solid var(--nt-border);
	display: flex;
	justify-content: center;
}

.settings-about-btn {
	background: transparent;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 12px;
	cursor: pointer;
	padding: 4px 8px;
	border-radius: 4px;
	transition: color 0.15s ease, background 0.15s ease;
}

.settings-about-btn:hover {
	color: var(--nt-fg);
	background: var(--nt-hover);
}

/* ── Transitions ──────────────────────────────────────────────────────── */

.settings-fade-enter-active,
.settings-fade-leave-active {
	transition: opacity 0.2s ease;
}

.settings-fade-enter-from,
.settings-fade-leave-to {
	opacity: 0;
}

.settings-slide-enter-active,
.settings-slide-leave-active {
	transition: transform 0.3s ease;
}

.settings-slide-enter-from,
.settings-slide-leave-to {
	transform: translateX(100%);
}
</style>
