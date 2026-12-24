<template>
	<div
		ref="paneRoot"
		class="terminal-pane app-card surface-card"
		:class="[
			`terminal-pane--border-${visualProfile.border.style}`,
			{ 'terminal-pane--active': active, 'terminal-pane--marked': active && marked },
		]"
		:style="[borderStyle, activeLineStyle]"
		@contextmenu.prevent="showContextMenu"
	>
		<!-- Pane header — always rendered so fitAddon.fit() calculates correct rows -->
		<div
			ref="paneHeader"
			class="pane-header"
			draggable="true"
			@dragstart="onDragStart"
			@dragend="onDragEnd"
		>
			<span class="pane-title" :title="paneTitle">{{ paneTitle }}</span>
			<!-- Its terminal is being recorded (#80): visible as long as it lasts. -->
			<span v-if="openRecording" class="pane-rec" role="status" :title="copyLanguage(terminalMessages.recording)">
				<span class="pane-rec__dot" aria-hidden="true" />
				<span>{{ copyLanguage(terminalMessages.recordingIndicator) }}</span>
			</span>
			<!-- Its terminal's uploads (#837), then its files (#836), left of the lock. -->
			<TransferChip :channel-id="effectiveChannelId" />
			<FilesButton :channel-id="effectiveChannelId" />
			<!-- An id whose launch is under way is this window's own: the hub knows no lock for it. -->
			<WriteLockIndicator :channel-id="launching ? null : effectiveChannelId" :is-dead="isDead || hasEnded || isGone" />
		</div>

		<!-- Environment banner (UX-07) -->
		<EnvironmentBanner
			v-if="bannerText"
			:text="bannerText"
			:bg-color="visualProfile.banner.bgColor"
			:text-color="visualProfile.banner.textColor"
		/>

		<!-- The terminal, and all that is laid over it alone: tint, veils and messages stop at the
		     header and the banner above. -->
		<div ref="terminalArea" class="terminal-area" :style="{ '--pane-tint': tintStyle?.backgroundColor }">
			<div v-if="error" class="terminal-error">
				<div class="terminal-error__box surface-float">
					<span>{{ errorText }}</span>
					<!-- A spawn the page before this one sent: its terminal may be running,
					     listed under its host, which the sidebar may not be showing (#992). -->
					<span v-if="interrupted === 'unconfirmed'">
						{{ message(language.locale, terminalMessages.startedUnder, { host: paneHost?.label ?? copyLanguage(terminalMessages.thisHost) }) }}
					</span>
					<div class="terminal-error__actions">
						<AppButton @click="onRetry">{{ copyLanguage(interrupted === 'never-sent' ? terminalMessages.start : terminalMessages.retry) }}</AppButton>
						<AppButton @click="onClosePaneFromOverlay">{{ copyLanguage(terminalMessages.close) }}</AppButton>
					</div>
				</div>
			</div>
			<!-- Its host asked for a password or passphrase that was not given: no shell
			     started and nothing failed (#875). Connect spawns again, which asks again. -->
			<div v-else-if="notConnected" class="terminal-error terminal-error--not-connected">
				<div class="terminal-error__box surface-float">
					<span>{{ notGivenMessage(notConnected, language.locale) }}</span>
					<div class="terminal-error__actions">
						<AppButton kind="main" @click="onRetry">{{ copyLanguage(terminalMessages.connect) }}</AppButton>
						<AppButton @click="onClosePaneFromOverlay">{{ copyLanguage(terminalMessages.close) }}</AppButton>
					</div>
				</div>
			</div>
			<div v-else-if="!ready" class="terminal-loading">
				<span class="surface-float">{{ copyLanguage(terminalMessages.connecting) }}</span>
			</div>
			<div ref="terminalContainer" class="terminal-container" />

			<!-- Background tint overlay (UX-07) -->
			<div v-if="tintStyle" class="tint-overlay" :style="tintStyle" />

			<!-- Exit overlay for a dead channel whose pane asks what to do, and for one
			     the hub has never heard of. While "When a terminal ends" acts, or waits
			     to, the line below says so instead: the card is a question (#595).
			     The card carries its own opaque ground, so what is behind it — the
			     terminal's content, a wallpaper — never decides whether it reads. -->
			<div v-if="endedView.kind === 'card'" class="exit-overlay" :class="{ 'exit-overlay--gone': isGone }">
				<div
					ref="exitCard"
					class="exit-card surface-float"
					role="group"
					tabindex="-1"
					:aria-labelledby="`${exitId}-message`"
				>
					<p :id="`${exitId}-message`" class="exit-message">
						{{ cover === 'gone' ? goneMessage : exitMessage }}
					</p>
					<p v-if="heldBack !== null && !isGone" class="exit-reason">{{ heldBackText }}</p>
					<p v-if="restartFailure && !isGone" class="exit-reason">
						{{ message(language.locale, terminalMessages.restartFailed, { detail: restartFailure }) }}
					</p>
					<div class="exit-actions">
						<!-- A restart under way shows "Restarting…" in place of the card. -->
						<AppButton
							v-if="!isGone && !isDetachedHistory"
							kind="main"
							@click="onOverlayAction('restart')"
						>{{ copyLanguage(terminalMessages.restart) }}</AppButton>
						<AppButton
							v-if="isDirectProcess && !isGone && !isDetachedHistory"
							@click="onConfigure"
						>{{ copyLanguage(terminalMessages.configure) }}</AppButton>
						<AppButton
							v-if="isGone"
							@click="onClosePaneFromOverlay"
						>{{ copyLanguage(terminalMessages.close) }}</AppButton>
						<AppButton v-else @click="onOverlayAction('close')">{{ copyLanguage(terminalMessages.close) }}</AppButton>
					</div>
				<div v-if="!isGone && !isDetachedHistory" class="exit-options">
						<label class="exit-option" :for="`${exitId}-always`">
							<input :id="`${exitId}-always`" v-model="alwaysOn" type="checkbox" />
							{{ copyLanguage(terminalMessages.always) }}
						</label>
						<div
							class="exit-scope"
							:class="{ 'exit-scope--off': !alwaysOn }"
							role="radiogroup"
							:aria-label="copyLanguage(terminalMessages.alwaysScope)"
						>
							<label
								v-for="where in ALWAYS_SCOPES"
								:key="where.value"
								class="exit-scope-option"
								:class="{ 'exit-scope-option--on': alwaysWhere === where.value }"
							>
								<input
									v-model="alwaysWhere"
									type="radio"
									:name="`${exitId}-scope`"
									:value="where.value"
									@change="alwaysOn = true"
								/>
								{{ copyLanguage(terminalEndMessages[where.value]) }}
							</label>
						</div>
					</div>
				</div>
			</div>

			<!-- In place of the card while the setting restarts or closes the terminal,
			     or waits to: one line that asks nothing, told politely to a screen
			     reader. Always in the page, so that each line it is given is heard. -->
			<div class="exit-status">
				<div class="exit-status__line" role="status">
					<span v-if="endedView.kind === 'quiet'" class="exit-status__text surface-float">{{ endedView.text }}</span>
				</div>
				<!-- Waiting for its host (#605), it offers to stop: beside the line
				     rather than in it, so that a screen reader hears the line alone. -->
				<AppButton
					v-if="endedView.kind === 'quiet' && endedView.cancel"
					class="exit-status__cancel surface-float"
					@click="onCancelWaiting"
				>{{ copyLanguage(terminalMessages.cancel) }}</AppButton>
			</div>

			<!-- Not connected: what is shown is remembered, not live -->
			<div v-if="cover === 'not-connected'" class="detached-banner surface-float">
				<span class="detached-text">{{ copyLanguage(terminalMessages.disconnected) }}</span>
				<AppButton size="small" @click="onReconnectClicked">{{ copyLanguage(terminalMessages.reconnect) }}</AppButton>
			</div>

			<!-- Reconnecting overlay — shown when WS drops after terminal was initialized -->
			<div v-if="ready && !sessionStore.connected" class="reconnecting-overlay">
				<span class="reconnecting-text surface-float">{{ copyLanguage(terminalMessages.reconnecting) }}<span class="reconnecting-dots" /></span>
			</div>

			<!-- Unread lines bar -->
			<UnreadLinesBar
				:line-count="unreadBarCount"
				:show="showUnreadBar"
				@mark-read="markRead"
				@jump-to-bottom="jumpToBottom"
			/>

			<!-- Search overlay -->
			<SearchOverlay
				:is-open="search.isOpen.value"
				:match-count="effectiveMatchCount"
				:current-match="effectiveCurrentMatch"
				:regex-error="search.regexError.value"
				:query="search.query.value"
				:options="search.options.value"
				:position="searchPosition"
				:show-scope-toggle="props.hasMultiplePanes"
				:scope="searchScope"
				:match-pane="matchPaneName"
				:history="searchHistory.history.value"
				@search="onSearchEmit"
				@find-next="onFindNext"
				@find-previous="onFindPrevious"
				@close="onSearchClose"
				@update:options="onSearchOptionsUpdate"
				@update:scope="onScopeUpdate"
				@select-history="onSelectHistory"
				@add-to-history="onAddToHistory"
			/>
		</div>

		<!-- Files dragged over the terminal, and a drop's confirmation (#837): over the terminal
		     area, below the header and the banner. -->
		<UploadDropOverlay
			:pane-id="paneId"
			:channel-id="effectiveChannelId"
			:host="paneHost"
			:host-label="paneHost?.label ?? copyLanguage(terminalMessages.thisHost)"
			:color="paneHost?.color ?? null"
			:style="{ '--upload-drop-top': `${terminalTop}px` }"
		/>
		<UploadConfirm place="pane" :pane-id="paneId" @done="onUploadCardDone" />
		<!-- A paste of several lines its program would run one by one, held until Paste (#1015). -->
		<PasteConfirm
			v-if="pendingPaste"
			ref="pasteCard"
			:pending="pendingPaste"
			:host-label="paneHost?.label ?? copyLanguage(terminalMessages.thisHost)"
			@paste="onPasteConfirmed"
			@cancel="onPasteCancelled"
		/>

		<!-- Context menu -->
		<div
			v-if="contextMenuVisible"
			ref="contextMenu"
			class="context-menu"
			:data-terminal-context-menu="windowsDesktop ? '' : undefined"
			role="group"
			:aria-label="copyLanguage(terminalMessages.actions)"
			:style="{ top: `${contextMenuY}px`, left: `${contextMenuX}px` }"
			@mouseleave="closePointerContextMenu"
			@focusout="onContextMenuFocusOut"
			@contextmenu.stop.prevent
			@keydown.esc.stop.prevent="closeContextMenu(true)"
		>
			<template v-if="windowsDesktop">
				<button class="context-menu__item" :disabled="!contextSelection" @click="copyFromMenu">{{ copyLanguage(terminalMessages.copy) }}</button>
				<button
					class="context-menu__item"
					:disabled="!menuPasteAvailable"
					@click="pasteFromMenu"
				>{{ copyLanguage(terminalMessages.paste) }}</button>
				<hr class="context-menu__divider" />
			</template>
			<button class="context-menu__item" @click="onSplitRight">{{ copyLanguage(terminalMessages.splitRight) }}</button>
			<button class="context-menu__item" @click="onSplitDown">{{ copyLanguage(terminalMessages.splitDown) }}</button>
			<template v-if="openRecording || mayStartRecording">
				<hr class="context-menu__divider" />
				<button
					v-if="openRecording"
					class="context-menu__item"
					:disabled="openRecording.detailsPending === true"
					:title="openRecording.detailsPending ? copyLanguage(terminalMessages.readingRecording) : undefined"
					@click="onStopRecording"
				>
					{{ copyLanguage(terminalMessages.stopRecording) }}
				</button>
				<button v-else class="context-menu__item" @click="onStartRecording">{{ copyLanguage(terminalMessages.startRecording) }}</button>
			</template>
			<hr class="context-menu__divider" />
			<button class="context-menu__item context-menu__item--shortcut" @click="onShowFiles">
				<span>{{ copyLanguage(terminalMessages.files) }}</span>
				<span v-if="shortcutLabel('files.toggle')" class="context-menu__keys">{{ shortcutLabel("files.toggle") }}</span>
			</button>
			<button v-if="mayUpload" class="context-menu__item" @click="onUploadHere">
				{{ copyLanguage(terminalMessages.uploadHere) }}
			</button>
			<hr class="context-menu__divider" />
			<button class="context-menu__item" @click="onDetachPane">{{ copyLanguage(terminalMessages.detach) }}</button>
			<button class="context-menu__item context-menu__item--danger" @click="onClosePane">
				{{ copyLanguage(terminalMessages.closePane) }}
			</button>
		</div>
	</div>
</template>

<script setup lang="ts">
import { message, type LocalizedMessage } from "../i18n/messages.js";
import { runtimeErrorMessages } from "../i18n/runtime-error-messages.js";
import { terminalEndMessages } from "../i18n/terminal-end-messages.js";
import { terminalMessages } from "../i18n/terminal-messages.js";
import { endedPaneMessages } from "../i18n/terminal-notice-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { type ChannelEndReason, DEFAULT_CHANNEL_NAME } from '@lasterm/shared';
import { computed, inject, nextTick, onMounted, onUnmounted, ref, toRef, useId, watch } from 'vue';
import { useActivityTracker } from '../composables/useActivityTracker.js';
import { playBellSound } from '../composables/useBellSound.js';
import { CHANNELS_ON_SCREEN_KEY } from '../composables/displayedChannels.js';
import type { SearchScope } from '../composables/useMultiPaneSearch.js';
import { MULTI_PANE_SEARCH_KEY } from '../composables/useMultiPaneSearch.js';
import { usePaneHeaderFit } from '../composables/usePaneHeaderFit.js';
import { useResolvedProfile } from '../composables/useResolvedProfile.js';
import { useScrollBehavior } from '../composables/useScrollBehavior.js';
import type { SearchHistoryEntry } from '../composables/useSearchHistory.js';
import { useSearchHistory } from '../composables/useSearchHistory.js';
import { useSearchShortcuts } from '../composables/useSearchShortcuts.js';
import { useTabTitle } from '../composables/useTabTitle.js';
import { ATTACH_SUPERSEDED, useTerminal } from '../composables/useTerminal.js';
import { clampOpacity, useVisualProfile } from '../composables/useVisualProfile.js';
import { useWaitForHost } from '../composables/useWaitForHost.js';
import { useWaitingAnswer } from '../composables/useWaitingAnswer.js';
import { useWindowFocus } from '../composables/useWindowFocus.js';
import { type InterruptedSpawnError, SPAWN_INTERRUPTED, useChannelsStore } from '../stores/channels.js';
import { useConfigStore } from '../stores/config.js';
import { useFilesPanelStore } from '../stores/files-panel.js';
import { useHostsStore } from '../stores/hosts.js';
import { useRecordingsStore } from '../stores/recordings.js';
import { useNotificationStore } from '../stores/notifications.js';
import { useSessionStore } from '../stores/session.js';
import { useThemeStore } from '../stores/theme.js';
import { useWriteLockStore } from '../stores/writelock.js';
import { useToastStore } from '../stores/toast.js';
import { useTransfersStore } from '../stores/transfers.js';
import {
	type AlwaysScope,
	ALWAYS_SCOPES,
	createEndWatch,
	type EndFacts,
	type EndHold,
	type EndSeen,
	endedPaneShows,
	endedPrefs,
	endHold,
	type HeldBack,
	heldBackMessage,
	type OverlayAction,
	overlayChoice,
	reactToEnd,
	alwaysScopeOf,
	settingReadFor,
} from '../utils/exit-action.js';
import { hostConnectionFailure } from '../utils/host-connection.js';
import {
	type AttachFacts,
	factsFromAttachOk,
	factsFromKnownEnd,
	factsFromRefusal,
	notGivenMessage,
	paneCover,
	secretNotGiven,
	type SecretNotGiven,
} from '../utils/pane-cover.js';
import { type RuntimeDiagnostic, runtimeDiagnostic, runtimeErrorText } from '../utils/runtime-error.js';
import { shortcutLabel } from '../utils/app-shortcuts.js';
import { terminalKeyHandler } from '../utils/terminal-keys.js';
import { isWindowsDesktop } from '../utils/tauri-runtime.js';
import AppButton from './AppButton.vue';
import EnvironmentBanner from './EnvironmentBanner.vue';
import FilesButton from './files/FilesButton.vue';
import TransferChip from './files/TransferChip.vue';
import UploadConfirm from './files/UploadConfirm.vue';
import PasteConfirm from './PasteConfirm.vue';
import UploadDropOverlay from './files/UploadDropOverlay.vue';
import SearchOverlay from './SearchOverlay.vue';
import UnreadLinesBar from './UnreadLinesBar.vue';
import WriteLockIndicator from './WriteLockIndicator.vue';

// ---------------------------------------------------------------------------
// Props + emits
// ---------------------------------------------------------------------------

const language = useDisplayLanguageStore();
const copyLanguage = (key: LocalizedMessage) => message(language.locale, key);

const props = withDefaults(
	defineProps<{
		/**
		 * If provided, this pane manages an already-spawned channel (e.g. when
		 * routed from a tab or split). If null/undefined, the pane spawns its
		 * own channel on mount (legacy single-pane behaviour).
		 */
		channelId?: string | null;
		/** Stable pane identifier from the layout tree (for DnD targeting). */
		paneId?: string | null;
		/** Host ID for this pane — used for visual profile resolution (UX-07). */
		hostId?: string | null;
		/** Whether the current tab has multiple panes (SC-12). */
		hasMultiplePanes?: boolean;
		/** Whether this is the pane of its tab the keyboard goes to. */
		active?: boolean;
		/** Whether the active pane is told from others: its tab shows several terminals (#1378). */
		marked?: boolean;
	}>(),
	{ channelId: null, paneId: null, hostId: null, hasMultiplePanes: false, active: true, marked: false },
);

const emit = defineEmits<{
	(e: 'split-right', channelId: string): void;
	(e: 'split-down', channelId: string): void;
	(e: 'detach-pane', channelId: string): void;
	/** `ended` when closing a terminal known to have ended: whether to keep it listed. */
	(e: 'close-pane', channelId: string, ended?: { keep: boolean }): void;
	(e: 'channel-spawned', tempId: string, realId: string): void;
	(e: 'configure-command', channelId: string): void;
	(e: 'search-all-panes', query: string): void;
	(e: 'find-next-all', currentChannelId: string): void;
	(e: 'find-previous-all', currentChannelId: string): void;
}>();

// ---------------------------------------------------------------------------
// Stores + terminal composable
// ---------------------------------------------------------------------------

const sessionStore = useSessionStore();
const themeStore = useThemeStore();
const channelsStore = useChannelsStore();

/**
 * The host this pane speaks to is the one its terminal runs on, not the one the
 * rail has selected. Tabs are global, so a pane whose terminal is on another
 * host stays on screen while you look elsewhere — and every pane was handed the
 * selected host, which gave it that host's profile and had Restart try to bring
 * the terminal back on a machine it had never run on.
 *
 * A pane still owing its spawn has no channel yet: there it is the host the
 * spawn is for, which an empty pane's picker or the palette may have chosen on
 * another host than the one in view (#625), and the host in view otherwise.
 *
 * The spawn is the pending id's, not this pane's: a split or a move mounts
 * another pane over the same id, which takes it up where this one left it
 * (#980). So the pane holds the id's record while it shows the id.
 */
const spawnHostId: string | null =
	props.channelId !== null && props.channelId !== undefined
		? channelsStore.holdPendingSpawn(props.channelId)
		: null;
const paneHostId = computed<string | undefined>(() => {
	const channelId = props.channelId;
	if (channelId !== null && channelId !== undefined) {
		const known = channelsStore.channelHostMap.get(channelId);
		if (known !== undefined) return known;
	}
	return spawnHostId ?? props.hostId ?? undefined;
});
const writeLockStore = useWriteLockStore();
const configStore = useConfigStore();
const filesPanel = useFilesPanelStore();
const notificationStore = useNotificationStore();
const terminalContainer = ref<HTMLElement | null>(null);
const terminalArea = ref<HTMLElement | null>(null);
const ready = ref(false);
const error = ref<RuntimeDiagnostic | null>(null);
/**
 * The error shown is a spawn the page before this one owed (#992): one whose
 * SPAWN never went out, so nothing started, or one whose start was never
 * confirmed. Null for any other error.
 */
const interrupted = ref<'never-sent' | 'unconfirmed' | null>(null);
const errorText = computed(() => {
	if (!error.value) return '';
	if (interrupted.value && language.locale !== 'en-US') {
		return copyLanguage(interrupted.value === 'never-sent' ? runtimeErrorMessages.neverStarted : runtimeErrorMessages.startUnconfirmed);
	}
	return runtimeErrorText(language.locale, error.value, runtimeErrorMessages.openTerminal);
});
/**
 * Why the terminal this pane was to start is not there: its host asked for a
 * password or passphrase and none was given (#875). No shell started, so it is
 * neither an end nor a failure; Connect asks again.
 */
const notConnected = ref<SecretNotGiven | null>(null);
/**
 * Host of a spawn this pane owes, kept until the channel exists: the one App.vue
 * registered for this pane, kept so a retry can spawn it.
 */
const pendingHostId = ref<string | null>(spawnHostId);
/**
 * The pending id that spawn was registered under. The pane owes the spawn only
 * while it shows that id: given another terminal meanwhile, from the sidebar
 * say, it shows that one, and the spawn is no business of it (#971).
 */
const spawnFor: string | null = spawnHostId !== null ? (props.channelId ?? null) : null;
/**
 * Whether it still holds that id's record: until it shows another id, or is
 * unmounted, whichever comes first. Released in `onUnmounted`, after the pane
 * mounted over the id in the same render has taken hold of it.
 */
const holdsSpawn = ref(spawnFor !== null);
function releaseSpawn(): void {
	if (!holdsSpawn.value || spawnFor === null) return;
	holdsSpawn.value = false;
	channelsStore.releasePendingSpawn(spawnFor);
}
watch(
	() => props.channelId,
	(id) => {
		if (id !== spawnFor) releaseSpawn();
	},
	{ flush: 'sync' },
);
/** Its launch is owed or under way: the id it shows is this window's, not yet a terminal's. */
const launching = computed(() => holdsSpawn.value);
/** Unmounted: an open still running has nobody to open for, and starts nothing. */
let unmounted = false;
/** The BEL handler is told of every xterm's bells by `useTerminal`, so once is enough. */
let bellBound = false;
/** A reconnect landed while this pane was still opening: what it sent went out
 * on a socket that is gone, so the failure to come is not the channel's fault. */
let reconnectedWhileOpening = false;
/** A known end covered this pane without an answer, and its socket was replaced
 * meanwhile: once ready, it asks the new socket for the terminal (#927). */
let askAgainOnNewSocket = false;

const hostsStore = useHostsStore();

// The host's own theme (SC-03), from host.profileJson: the host of the
// terminal shown now, as its profile says now (#997).
const hostThemeName = computed<string | undefined>(() => {
	const paneHost = paneHostId.value;
	if (!paneHost) return undefined;
	const host = hostsStore.hosts.find((h) => h.id === paneHost);
	if (!host?.profileJson) return undefined;
	try {
		const parsed = JSON.parse(host.profileJson) as { theme?: string };
		return parsed.theme;
	} catch {
		return undefined;
	}
});

const {
	profile: resolvedProfile,
	resolvedFor,
	channelTheme,
	reload: reloadProfile,
} = useResolvedProfile(
	computed(() => paneHostId.value),
	computed(() => props.channelId ?? undefined),
);
const ownThemeName = computed(() => channelTheme.value ?? hostThemeName.value);

const {
	init,
	awaitFont,
	attachChannel,
	reattachChannel,
	isBoundTo,
	turnMouseReportingOff,
	bellMuted,
	onBell,
	onScroll,
	applyProfile,
	suppressNextResize,
	syncChannelSize,
	setDecidesSize,
	dispose,
	canWrite,
	currentDynamicTitle,
	search,
	terminal,
	pendingPaste,
	pasteFromClipboard,
	attachPending,
	confirmPaste,
	cancelPaste,
} = useTerminal(terminalContainer, sessionStore.wsClient, resolvedProfile.value, ownThemeName, {
	pasteWarning: () => resolvedProfile.value.pasteWarning,
});

// ---------------------------------------------------------------------------
// A paste waiting on its card (#1015)
// ---------------------------------------------------------------------------

const pasteCard = ref<{ card: HTMLElement | null } | null>(null);

/** Paste on the card: sent at once; "Don't ask again" is written beside it, never waited for. */
function onPasteConfirmed(dontAskAgain: 'host' | 'global' | null): void {
	confirmPaste();
	if (dontAskAgain === null) return;
	void configStore
		.savePasteNeverAsk(dontAskAgain, {
			hostId: paneHostId.value ?? null,
			channelId: effectiveChannelId.value,
		})
		.then((saved) => {
			if (!saved) useToastStore().show('error', copyLanguage(runtimeErrorMessages.neverAskFailed));
		});
}

function onPasteCancelled(): void {
	cancelPaste();
}

// The card going while it holds the keyboard, by Paste, Cancel, Esc or an
// attach, gives the keyboard back to the terminal. Checked before the card
// leaves the page, while the focus is still in it. Not when its terminal ended:
// the ended card takes the keyboard then.
watch(
	pendingPaste,
	(now, before) => {
		if (now !== null || before === null) return;
		const card = pasteCard.value?.card ?? null;
		const held = card !== null && card.contains(document.activeElement);
		if (held && !isDead.value && !hasEnded.value) void nextTick(() => terminal.value?.focus());
	},
	{ flush: 'pre' },
);

/** The keyboard for this pane: a paste's card, else an ended terminal's card, else the terminal. */
function focusPaneKeyboard(): void {
	(pasteCard.value?.card ?? exitCard.value ?? terminal.value)?.focus();
}

// ---------------------------------------------------------------------------
// Search config from config store
// ---------------------------------------------------------------------------

const searchConfig = computed(() => configStore.uiConfig.search ?? {});
const searchPosition = computed<'top-right' | 'bottom-right' | 'bottom-bar'>(
	() => searchConfig.value.position ?? 'top-right',
);
const highlightOnClose = computed<'clear' | 'fade' | 'persist'>(() => searchConfig.value.highlightOnClose ?? 'clear');
const searchHistorySize = computed(() => searchConfig.value.historySize ?? 20);
const searchHistory = useSearchHistory(searchHistorySize);

/**
 * The channel this pane is currently showing. When channelId prop is set,
 * we use that; otherwise we fall back to the channel we spawned internally.
 */
const internalChannelId = ref<string | null>(null);

const effectiveChannelId = computed<string | null>(() => props.channelId ?? internalChannelId.value);

// ---------------------------------------------------------------------------
// Notification: activity tracking + unread lines bar
// ---------------------------------------------------------------------------

const isActiveTab = computed(() => {
	const chId = effectiveChannelId.value;
	return chId !== null && channelsStore.selectedChannelId === chId;
});

useActivityTracker({
	channelId: effectiveChannelId,
	isActiveTab,
	wsClient: sessionStore.wsClient,
});

const notificationConfig = computed(() => configStore.uiConfig.notifications ?? {});
const scrollMode = computed(() => notificationConfig.value.scroll?.mode ?? 'auto');
const autoThreshold = computed(() => notificationConfig.value.scroll?.autoThreshold ?? 100);

const {
	showBar: showUnreadBar,
	barLineCount: unreadBarCount,
	markRead,
	jumpToBottom,
	onNaturalScrollToBottom,
} = useScrollBehavior({
	channelId: effectiveChannelId,
	isActiveTab,
	scrollMode: scrollMode.value,
	autoThreshold: autoThreshold.value,
	scrollToBottom: () => {
		terminal.value?.scrollToBottom();
	},
});

const { tabTitle: paneTitle } = useTabTitle(
	effectiveChannelId,
	toRef(channelsStore, 'channels'),
	currentDynamicTitle,
	{
		index: toRef(channelsStore, 'channelIndex'),
		// A settings change renames the pane at once (#1110); the ref is what
		// makes the new Max Title Length reach a pane already on screen.
		titleConfig: computed(() => configStore.uiConfig.title),
	},
);

// ---------------------------------------------------------------------------
// Visual profile (UX-07)
// ---------------------------------------------------------------------------

const paneHost = computed(() => {
	const hostId = paneHostId.value;
	if (!hostId) return undefined;
	return hostsStore.hosts.find((h) => h.id === hostId);
});

const paneHostGroupName = computed(() =>
	paneHost.value ? hostsStore.getHostGroupName(paneHost.value) : null,
);

const { profile: visualProfile, bannerText, borderStyle, tintStyle } = useVisualProfile(
	paneHost,
	paneHostGroupName,
);

const activeLineStyle = computed(() => {
	const { color, opacity } = visualProfile.value.tint;
	if (tintStyle.value === null) return {};
	return { "--nt-card-active-line": themeStore.activeLineOver(color, clampOpacity(opacity)) };
});

// ---------------------------------------------------------------------------
// Write-lock awareness
// ---------------------------------------------------------------------------

const isWriter = computed(() => {
	const chId = effectiveChannelId.value;
	return chId ? writeLockStore.isWriter(chId) : false;
});

// The writer also decides the terminal's size: its pane's fit is the PTY's,
// and every other pane draws the terminal at that size (#831).
watch(
	isWriter,
	(writerNow) => {
		canWrite.value = writerNow;
		setDecidesSize(writerNow);
	},
	{ immediate: true },
);

// ---------------------------------------------------------------------------
// Dead-channel awareness
// ---------------------------------------------------------------------------

// Whatever host is in view: the list only carries that host's channels, and
// a pane over another host's terminal must hear it end too (#556).
const isDead = computed(() => channelsStore.statusOf(effectiveChannelId.value) === 'dead');

const isDirectProcess = computed(() => {
	const chId = effectiveChannelId.value;
	if (!chId) return false;
	const channel = channelsStore.channels.find((c) => c.id === chId);
	// A terminal on a host not in view is in the index only.
	if (channel === undefined) return channelsStore.channelIndex.get(chId)?.directProcess === true;
	return channel.directProcess === true;
});

/**
 * A terminal this hub has no record of — deleted from another window, or left
 * over from a hub that is gone.
 *
 * It is shown here rather than announced: the pane is where this terminal is
 * looked at, and a red banner carrying its id says nothing to the person
 * reading it.
 */
const isGone = ref(false);

/** A Reconnect or a Restart is already asking for this terminal. */
const reattaching = ref(false);

/**
 * The last attach reached the terminal itself, and nothing since says it ended.
 *
 * Only such a pane has nothing to gain from attaching again when the hub says
 * its terminal is live. Every other one does: one on its banner, one over a
 * terminal that has ended and was brought back from elsewhere, one that never
 * attached because it knew its terminal had ended.
 */
let attachedLive = false;

/**
 * The terminal whose end this pane saw live (#927): reported while it was
 * attached, over a socket that stayed up since. Its screen then holds that
 * terminal's output through its end, more than the spool keeps, so the
 * re-attach after its socket comes back keeps the screen (`preserveContent`).
 * Kept across that loss and the refusals that follow; dropped when a terminal
 * attaches again or the pane's terminal changes.
 */
let endSeenLiveOf: string | null = null;

/**
 * The end id of the ending this pane's screen holds (#932): the end it saw
 * live, or the one whose last output it drew. A CHANNEL_DEAD naming another
 * end replaces the screen. Kept through a restart over the kept screen and a
 * cached answer that keeps it; dropped when a live answer replaces the screen
 * or the pane's terminal changes.
 */
let screenEndId: string | null = null;

/**
 * The end id of the last end this pane reacted to (`onTerminalEnded`), seen
 * live or found. A CHANNEL_DEAD naming it is not news: what the pane holds
 * about that end, a hold on an end right after its start included, stays.
 */
let reactedEndId: string | null = null;

// ---------------------------------------------------------------------------
// When the terminal ends (#574)
// ---------------------------------------------------------------------------

/**
 * "When a terminal ends", as this terminal's settings resolve it (globally, for
 * its host, or for it), and "Keep ended terminals in the sidebar", from Settings.
 */
const prefs = computed(() => endedPrefs(configStore.uiConfig.panes, resolvedProfile.value));

/**
 * Whether an end was seen as it happened, or found afterwards: only the first
 * is acted on. See `reactToEnd`.
 */
const endWatch = createEndWatch(() => performance.now());

// What the pane hears after its socket went is not live, whatever it says.
// Synchronous, so that no report arriving on the next socket is read first.
watch(
	() => sessionStore.connected,
	(connected) => {
		if (!connected) endWatch.lost();
	},
	{ flush: 'sync' },
);

/** Why the setting's restart did not happen, shown on the overlay. */
const heldBack = ref<HeldBack | null>(null);
const heldBackText = computed(() => (heldBack.value === null ? '' : heldBackMessage(heldBack.value, language.locale)));

/**
 * What about the end shown keeps this overlay asking, whatever "Always do
 * this" answers on another one (#586). Not shown: the setting may have been
 * "ask", and the overlay has nothing to explain then.
 */
const hold = ref<EndHold | null>(null);

// A reason is about one terminal: a pane handed another one drops it, and
// the end its screen held (#932).
watch(effectiveChannelId, () => {
	heldBack.value = null;
	hold.value = null;
	screenEndId = null;
	reactedEndId = null;
});

/**
 * Do what the setting says about an end, or show the overlay and why.
 *
 * `endReason` is what the hub's report said of it, when the hub ended the
 * terminal itself: stopped from elsewhere, nothing here undoes it (#580).
 * An end learnt otherwise takes what the hub has said of it in the list or at
 * connect (#592).
 */
function onTerminalEnded(end: EndSeen, endReason?: ChannelEndReason): void {
	const endId = channelsStore.reportOf(effectiveChannelId.value)?.endId ?? null;
	reactedEndId = endId;
	if (end.seen === 'live') {
		endSeenLiveOf = effectiveChannelId.value;
		screenEndId = endId;
	}
	const facts: EndFacts = {
		...end,
		directProcess: isDirectProcess.value,
		writer: isWriter.value,
		endReason: endReason ?? channelsStore.endReasonOf(effectiveChannelId.value),
	};
	// An end found later keeps what the one seen said, as the reason below does.
	const held = endHold(facts);
	if (held !== null || end.seen === 'live') hold.value = held;
	const reaction = reactToEnd(prefs.value, facts);
	if (reaction.kind === 'overlay') {
		// An end found later keeps the reason the one seen gave, which is still true.
		if (reaction.heldBack !== undefined) heldBack.value = reaction.heldBack;
		else if (end.seen === 'live') heldBack.value = null;
		// Found, and heard of here first: the setting answers it once its pane is
		// on screen, in the window with the focus (#592).
		if (end.seen === 'found' && end.again !== true) waitingAnswer.endFound(facts.endReason);
		return;
	}
	heldBack.value = null;
	// The setting's doing, not a click: see `onRestart`.
	if (reaction.kind === 'restart') void onRestart({ bySetting: true });
	else closeEnded(reaction.keep);
}

type AttachResult = Awaited<ReturnType<typeof reattachChannel>>;

/** Take what the hub answered to an attach about `chId`, and only that. */
function takeAnswer(chId: string, facts: AttachFacts): void {
	hasEnded.value = facts.ended;
	isGone.value = facts.gone;
	isDetached.value = facts.detached;
	attachedLive = !facts.ended && !facts.gone && !facts.detached;
	if (attachedLive) {
		endWatch.attached(chId);
		endSeenLiveOf = null;
		heldBack.value = null;
	} else if (facts.ended) {
		// Refused because it has ended: found, not seen happening.
		onTerminalEnded(endWatch.ended(chId));
	} else {
		endWatch.lost();
	}
}

/**
 * The screen stopped following the terminal, which ran on: answered from the
 * hub's memory, or its host disconnected by its user. It stays so until a live
 * answer, however the pane comes back (its Reconnect, the host connected from
 * elsewhere, the hub's news), and that answer replaces it (#1010). Its
 * scrollback goes with it: the agent's snapshot is its screen, and the only
 * record of what the terminal printed meanwhile.
 */
let missedOutput = false;

/**
 * Attach to the terminal, and let the hub's answer decide what covers it.
 *
 * Every attach goes through here: the pane opening, Reconnect, Restart, a new
 * channel id, the socket coming back. Each used to read the answer its own
 * way, and the one after the socket came back did not read it at all, so the
 * pane kept or dropped its banner whatever the hub said (#559).
 *
 * Resolves with the ATTACH_OK, or null when the hub answered that the terminal
 * has ended or that it has no record of it, and when the answer is no longer
 * this pane's concern: it asked for another terminal since, or shows another
 * one now (#929). Anything else is thrown: it says nothing about the terminal.
 */
async function attachAndCover(
	chId: string,
	opts?: { preserveContent?: boolean; replaceIfLive?: boolean; keepScreenIfEnded?: boolean },
): Promise<AttachResult | null> {
	let result: AttachResult;
	const keeps = opts?.preserveContent === true || opts?.keepScreenIfEnded === true;
	try {
		result = await reattachChannel(chId, {
			...opts,
			...(screenEndId !== null && { endShown: screenEndId }),
			// An answer for a terminal this pane has left writes nothing (#927).
			stillWanted: () => effectiveChannelId.value === chId,
		});
	} catch (err) {
		const refusal = (err ?? {}) as {
			code?: string;
			endId?: string;
			exitCode?: number;
			endReason?: ChannelEndReason;
		};
		const code = refusal.code;
		// Asked for another terminal since, or not showing this one any more: the
		// answer is not about this pane, and nothing is to be done with it (#929).
		if (code === ATTACH_SUPERSEDED) return null;
		// Reaching the host and not finding the terminal there is an answer, not
		// a failure to connect: dropping it left the pane saying "Not connected"
		// over a terminal that had ended (#556).
		const facts = factsFromRefusal(code);
		if (facts === null) throw err;
		const newerEnd =
			code === 'CHANNEL_DEAD' &&
			refusal.endId !== undefined &&
			screenEndId !== null &&
			refusal.endId !== screenEndId;
		if (newerEnd && refusal.endId !== reactedEndId) {
			// Another end than the one it showed, and one it has not answered:
			// nothing it held about the earlier one says anything of this one,
			// which it found (#932).
			heldBack.value = null;
			hold.value = null;
			endWatch.forget(chId);
		}
		if (code === 'CHANNEL_DEAD' && refusal.endId !== undefined && (!keeps || newerEnd)) {
			screenEndId = refusal.endId;
		}
		if (code === 'CHANNEL_DEAD') {
			// The card reads the end the hub names, whichever end this window
			// heard, and the reaction below reads its reason: taken first.
			channelsStore.takeEndedAnswer(chId, {
				...(refusal.endId !== undefined && { endId: refusal.endId }),
				...(refusal.exitCode !== undefined && { exitCode: refusal.exitCode }),
				...(refusal.endReason !== undefined && { endReason: refusal.endReason }),
			});
		}
		takeAnswer(chId, facts);
		return null;
	}
	// A cached answer over a kept screen leaves it: it still holds that end.
	if (!(result.cached === true && opts?.preserveContent === true)) screenEndId = null;
	takeAnswer(chId, factsFromAttachOk(result.cached));
	// A live answer: the screen follows the terminal again, kept or replaced.
	if (result.cached !== true) missedOutput = false;
	return result;
}

/**
 * Ask again for the terminal itself.
 *
 * The hub tries the host when a pane attaches, so attaching again is the whole
 * gesture: it either comes back with something live, answers from memory again
 * and the banner stays, or reaches the host and finds the terminal gone.
 */
async function onReconnect(): Promise<void> {
	const chId = effectiveChannelId.value;
	if (chId === null || reattaching.value) return;
	reattaching.value = true;
	try {
		// Over a screen that stopped following the terminal, the live answer
		// replaces it: it holds what the terminal printed meanwhile (#1010).
		await attachAndCover(chId, { preserveContent: true, replaceIfLive: missedOutput });
	} catch {
		// Still unreachable. The banner is already saying so.
	} finally {
		reattaching.value = false;
	}
}

/**
 * A banner click can ask for SSH approval in this window. The host Connect
 * route can reuse a live agent or ask for approval if the host is unreachable.
 * A cached attach can leave the host status looking live.
 */
async function onReconnectClicked(): Promise<void> {
	const hostId = paneHostId.value;
	if (hostId !== undefined && (paneHost.value?.type === 'ssh' || hostsStore.isDisconnectedByUser(hostId))) {
		try {
			const answer = await hostsStore.connectHost(hostId, { resumeTerminal: true });
			if (!answer.ok) {
				useToastStore().show('error', hostConnectionFailure(answer, language.locale));
				return;
			}
		} catch {
			// The hub cannot be reached: the banner is already saying so.
			return;
		}
	}
	await onReconnect();
}

/**
 * The hub answered this pane from what it remembers, with nothing attached to
 * the terminal itself.
 *
 * It happens when the host cannot be reached: a remote whose daemon is holding
 * the terminal, but whose connection could not be reopened. What is on screen
 * is the last thing the terminal showed, and what is typed into it goes
 * nowhere — so the pane has to say so rather than look ordinary.
 */
const isDetached = ref(false);

/**
 * The hub said this terminal has ended, whatever the channel list holds.
 *
 * `isDead` reads the list of the host in view, or what the hub has reported
 * since the page loaded, and the list is the current session's: a tab left
 * over from before a restart names a terminal the hub still knows, the list no
 * longer carries, and nothing has reported on. Trusting only those left such a
 * pane blank and inert — no message, no button, nothing to do.
 */
// The lock indicator reads this too: a terminal on another host that has
// ended is in no list, and may have had no report, so `isDead` can stay false
// there, and the pane offered "No lock" over a shell that no longer exists
// while the overlay said it had exited.
const hasEnded = ref(false);

// A paste held for a terminal that has ended goes, nothing of it sent.
watch(
	() => isDead.value || hasEnded.value,
	(ended) => {
		if (ended) cancelPaste();
	},
);
const goneMessage = computed(() => copyLanguage(endedPaneMessages.gone));

/**
 * A terminal brought back — from this pane or from the sidebar — is not the
 * one that ended. What the attach learnt when the page loaded stops being
 * true, and left standing it kept "Shell exited" over a live shell with its
 * prompt showing beneath.
 */
watch(
	() => channelsStore.statusOf(effectiveChannelId.value),
	(status) => {
		if (status === 'live' || status === 'born') {
			hasEnded.value = false;
			heldBack.value = null;
			// The end it saw was the previous run's: its screen no longer holds
			// what this one prints, which the hub's last output will (#929).
			if (endSeenLiveOf === effectiveChannelId.value) endSeenLiveOf = null;
		}
	},
);

/**
 * The terminals this pane has a restart under way for: over SSH one takes
 * seconds, and a button that does nothing visible for that long gets pressed
 * again. Each restart adds its own and takes it out when its request settles,
 * whatever the others do: a pane given another terminal meanwhile shows and
 * acts for that one, and finds the first still restarting if it comes back.
 */
const restartsUnderWay = ref<ReadonlySet<string>>(new Set());

/** A restart of the terminal this pane shows is under way. */
const restarting = computed(() => {
	const chId = effectiveChannelId.value;
	return chId !== null && restartsUnderWay.value.has(chId);
});

/**
 * The hub says this terminal is live while the pane is not attached to it.
 *
 * On its banner, the host was reached after the attach had stopped waiting
 * for it: a Reconnect slower than the attach left the pane saying "Not
 * connected" over a terminal it could now reach (#556). Over the exit
 * overlay, or never attached because it knew its terminal had ended, the
 * terminal was brought back from the sidebar or from another window, and the
 * pane went blank over it with nothing attached (#559). Either way it asks
 * again, as Reconnect would. A restart from this pane attaches by itself.
 */
watch(
	() => channelsStore.reportOf(effectiveChannelId.value),
	(report, previous) => {
		const chId = effectiveChannelId.value;
		if (report?.status === 'dead') {
			attachedLive = false;
			// The hub saying it ended: live if this pane was watching it run on
			// this socket, found otherwise (#574), and whether the hub ended it
			// itself (#580). A report repeating it is not news.
			if (chId !== null && previous?.status !== 'dead') {
				// The terminal shown ended: a program it ran may have left xterm
				// reporting the mouse, which takes the wheel and selection (#927).
				turnMouseReportingOff();
				onTerminalEnded(endWatch.ended(chId), report.endReason);
			}
		}
		if (report?.status !== 'live' || attachedLive || !ready.value || restarting.value) return;
		// Brought back from elsewhere while this pane was over it ended: a start
		// seen, which the attach below counts from.
		if (chId !== null && previous?.status === 'dead') endWatch.starting(chId);
		void onReconnect();
	},
);

/**
 * Its host's user disconnected it (#648). A daemon's terminal keeps running
 * there, out of reach: what is on screen is what it last showed, and typing
 * goes nowhere, as on an attach answered from memory.
 */
const hostDisconnectedByUser = computed(() => {
	const hostId = paneHostId.value;
	return hostId !== undefined && hostsStore.isDisconnectedByUser(hostId);
});

// Whether the screen missed output (#1010); its declaration is above
// attachAndCover, which reads it. Nor is the pane attached live while its
// host's user keeps the host disconnected: the hub's news that the terminal is
// live again, the host connected from anywhere, brings it back.
watch(
	() => isDetached.value || hostDisconnectedByUser.value,
	(away) => {
		if (!away) return;
		missedOutput = true;
		attachedLive = false;
	},
	{ immediate: true },
);

/** What the pane lays over its terminal, if anything. */
const cover = computed(() =>
	paneCover({
		status: channelsStore.statusOf(effectiveChannelId.value),
		ended: hasEnded.value,
		gone: isGone.value,
		// Still owed its spawn, it has no terminal to reconnect to: Reconnect
		// would ask the hub for the pending id. Retry or Connect is its way back
		// (#980).
		detached: !holdsSpawn.value && (isDetached.value || hostDisconnectedByUser.value),
	}),
);

const menuPasteAvailable = computed(() =>
	ready.value && canWrite.value && sessionStore.connected &&
	!reattaching.value && !attachPending.value && !isDead.value &&
	cover.value === null && notConnected.value === null,
);

/** Why the last attempt to bring this terminal back failed, if it did. */
const restartFailure = computed(() => {
	const chId = effectiveChannelId.value;
	return chId === null ? undefined : channelsStore.restartFailures.get(chId)?.reason;
});

const isDetachedHistory = computed(
	() => channelsStore.endReasonOf(effectiveChannelId.value) === 'ssh_daemon_detached',
);

const exitMessage = computed(() => {
	if (isDetachedHistory.value) return copyLanguage(endedPaneMessages.savedOutput);
	const chId = effectiveChannelId.value;
	if (!chId) return copyLanguage(endedPaneMessages.exited);
	const channel = channelsStore.channels.find((c) => c.id === chId);
	const direct = isDirectProcess.value;
	const code = channel?.exitCode ?? channelsStore.reportOf(chId)?.exitCode;
	if (code !== undefined && code !== null) {
		const exited = direct ? endedPaneMessages.processExitedCode : endedPaneMessages.shellExitedCode;
		return message(language.locale, exited, { code });
	}
	return copyLanguage(direct ? endedPaneMessages.processExited : endedPaneMessages.shellExited);
});

watch(isDead, (dead) => {
	if (dead) canWrite.value = false;
});

// ---------------------------------------------------------------------------
// Lifecycle: init terminal + attach/reattach channel
// ---------------------------------------------------------------------------

/**
 * Spawn or attach the pane's channel, and report what stopped it.
 *
 * Called on mount and again by a retry: the terminal itself is created once, by
 * init(), so this takes the size it already has. A spawn that never completed
 * keeps its host in `pendingHostId`, so the retry spawns rather than attaching a
 * channel that was never created.
 */
async function openChannel(cols: number, rows: number): Promise<void> {
	try {
		// The spawn it owes failed already, before a split or a move remounted
		// it: shown as it is, with Retry or Connect, without the hub. A
		// connection failing meanwhile would show its own error instead, which
		// the connection's return retries, Connect's included (#980).
		if (spawnFor !== null && pendingHostId.value !== null && props.channelId === spawnFor) {
			const earlier = channelsStore.pendingSpawnRun(spawnFor);
			if (earlier?.state === 'failed') await earlier.outcome;
		}
		await sessionStore.connect();

		if (props.channelId !== null && props.channelId !== undefined) {
			const opened = props.channelId;
			// Given another terminal since its spawn was owed: it attaches that one.
			if (pendingHostId.value !== null && opened !== spawnFor) pendingHostId.value = null;
			const hostId = pendingHostId.value;

			if (hostId !== null && spawnFor !== null) {
				// Closed before it was asked for: nobody wants it any more.
				if (unmounted) return;
				// Fresh spawn — PTY is created with actual terminal dimensions
				// so no RESIZE is needed → no SIGWINCH → no duplicate prompt.
				// Or the one a pane before this one over the same id started, or
				// what came of it (#980).
				const run = channelsStore.runPendingSpawn(spawnFor, cols, rows);
				if (run === null) return;
				const startedBefore = run.state === 'succeeded';
				const spawned = await run.outcome;
				// Unmounted meanwhile, or this very pane took it already: a Retry
				// clicked twice opens twice, and both opens wait on the one run.
				if (unmounted || pendingHostId.value === null) return;
				pendingHostId.value = null;
				const realId = spawned.channelId;
				// Given another terminal while the spawn took its time: the new
				// terminal is not this pane's, and the one it shows now is attached
				// below. Its parent is told nothing: the pending id is in no layout
				// any more, and the new terminal is in the sidebar's list (#971).
				if (props.channelId === spawnFor && startedBefore) {
					// It started before this pane asked: what it printed meanwhile
					// went to nobody here. Its parent puts the terminal in place of
					// the pending id, and the pane, once ready, attaches it below with
					// the hub's snapshot. Ready before that, both the report saying it
					// runs and the new id would attach it too.
					emit('channel-spawned', spawnFor, realId);
					await nextTick();
				} else if (props.channelId === spawnFor) {
					internalChannelId.value = realId;
					// PTY was spawned at the run's dims — suppress the RESIZE that
					// attachChannel would otherwise send (prevents SIGWINCH). A pane
					// of another size sends its own.
					suppressNextResize(spawned.cols, spawned.rows);
					attachChannel(realId, {
						adaptsInput: spawned.adaptsInput,
						streamsPaste: spawned.streamsPaste,
					});
					attachedLive = true;
					// Watched from its very start.
					endWatch.starting(realId);
					endWatch.attached(realId);
					// And now that there is a channel to tell: a font arriving while
					// it was being created refits the terminal, and that fit had
					// nobody to send its size to.
					syncChannelSize();
					emit('channel-spawned', spawnFor, realId);
				}
			} else {
				// A terminal already known to have ended is asked for all the same:
				// the hub's CHANNEL_DEAD carries what it last printed, which the
				// pane shows under its card (#927), and an ATTACH never starts it
				// (#559). The refusal covers it as the end it knew of would: what
				// told it may be the list of the host in view, which the rail
				// changes (#594). Found, not seen: the setting answers it once the
				// pane is on screen (#592). With no answer at all, the end it knew
				// of covers it, as it did before it asked, and a socket replaced
				// meanwhile gets the question again below. The pane still takes its
				// profile and its bell, for the terminal a restart brings back.
				if (isDead.value) {
					const chId = props.channelId;
					try {
						await attachAndCover(chId);
					} catch {
						// Only while the pane still shows it: one given another
						// terminal meanwhile attaches that one below (#929).
						if (effectiveChannelId.value === chId) takeAnswer(chId, factsFromKnownEnd());
						askAgainOnNewSocket = reconnectedWhileOpening;
						reconnectedWhileOpening = false;
					}
				} else {
					// Existing channel — reattach (fetch snapshot + tail).
					// Write-lock state is set by the WRITE_LOCK WS message handler
					// (fired by WriteLockManager.attach on the hub side), not from
					// the ATTACH_OK payload — avoids a microtask race where
					// setInitialHolder would overwrite a more recent WRITE_LOCK.
					// A terminal that has ended, whichever host it is on, is
					// answered as ended: the pane shows the exit overlay with
					// Restart, and nothing restarts it on its own (#559).
					await attachAndCover(props.channelId);
				}
			}
			ready.value = true;
			applyProfile(resolvedProfile.value);
			// The watcher waits for `ready`: a terminal given to this pane while
			// it opened is attached now (#927).
			const now = props.channelId;
			if (now !== null && now !== undefined && now !== opened) {
				askAgainOnNewSocket = false;
				endSeenLiveOf = null;
				void attachAndCover(now).catch((err) => {
					error.value = runtimeDiagnostic(err);
				});
			} else if (askAgainOnNewSocket) {
				askAgainOnNewSocket = false;
				void attachAndCover(opened).catch(() => {
					// Unanswered again: the card already says it has ended.
				});
			}
			// Register xterm.js BEL handler — fires on \x07 from PTY output
			// In whichever xterm the pane has, for the terminal that xterm holds (#966).
			if (bellBound) return;
			bellBound = true;
			onBell((chId) => {
				// A bell in what the hub kept rang when it was printed (#927).
				if (bellMuted()) return;
				// Increment bell badge (agent BELL WS message not reliable for all shells)
				if (resolvedProfile.value.bellBadge !== false) {
					notificationStore.incrementBellCount(chId);
					// Auto-clear badge after 1s if this is the active channel: the
					// terminal that rang, not the one the pane shows by then (#966).
					if (chId === channelsStore.selectedChannelId) {
						setTimeout(() => {
							if (chId === channelsStore.selectedChannelId) {
								notificationStore.clearBellAndActivity(chId);
							}
						}, 1000);
					}
				}
				const p = resolvedProfile.value;
				const sound = p.bellSound ?? 'mute';
				if (sound === 'mute') return;
				playBellSound({
					sound,
					...(p.bellCustomFile && { customSoundFile: p.bellCustomFile }),
				});
			});
		}
	} catch (err) {
		// A restored spawn's Retry that ended before its SPAWN, its connection
		// refused: the record shows that failure again, so a pane remounted over
		// the id waits for a click too, also one that replaced this pane while it
		// waited (#992). The store keeps any run already there.
		if (spawnFor !== null && props.channelId === spawnFor) {
			channelsStore.failRestoredSpawnBeforeSend(spawnFor, err);
		}
		// Unmounted meanwhile: nobody is shown what came of it.
		if (unmounted) return;
		// A spawn that failed after the pane was given another terminal: not
		// that terminal's failure. The pane owes nothing now, and opens what it
		// shows (#971).
		if (pendingHostId.value !== null && props.channelId !== spawnFor) {
			pendingHostId.value = null;
			await openChannel(cols, rows);
			return;
		}
		const msg = err instanceof Error ? err.message : String(err);
		const code = (err as { code?: string } | null)?.code;
		// The page before this one owed this spawn and went away before its
		// terminal was known to have started (#992). Shown, and nothing more:
		// only a click starts it.
		if (code === SPAWN_INTERRUPTED) {
			interrupted.value = (err as InterruptedSpawnError).neverSent ? 'never-sent' : 'unconfirmed';
			error.value = runtimeDiagnostic(err);
			return;
		}
		// The channel died between page load and ATTACH: the pane shows it dead,
		// which is a state, not an error.
		if (code === 'CHANNEL_DEAD' || msg.includes('is dead') || msg.includes('CHANNEL_DEAD')) {
			hasEnded.value = true;
			ready.value = true;
			return;
		}
		// The hub has no record of it — deleted from another window, or left over
		// from a hub that is gone. The same shape of news, shown the same way.
		if (code === 'CHANNEL_NOT_FOUND') {
			isGone.value = true;
			ready.value = true;
			return;
		}
		// The password or passphrase its host asked for was not given: no shell
		// started, so nothing exited and nothing failed (#812). The pane says it
		// is not connected, and its spawn stays owed, for Connect (#875).
		const notGiven = secretNotGiven(err);
		if (notGiven !== null) {
			notConnected.value = notGiven;
			return;
		}
		// AGENT_NOT_AVAILABLE is explained by the AgentDeployFailed modal, so the
		// pane does not repeat why. It still has to stop saying "Connecting…":
		// returning here left a pane waiting for ever on something that had
		// already failed, with nothing on it to click and no keystroke accepted.
		if (msg.startsWith('AGENT_NOT_AVAILABLE:')) {
			error.value = { code: 'HOST_UNREACHABLE', detail: runtimeErrorMessages.hostUnreachable[0] };
			return;
		}
		error.value = runtimeDiagnostic(err);
		console.error('[TerminalPane] Initialization failed:', err);
		// An attach lost with its socket is worth sending again by itself. A
		// spawn is not: the hub may have created the channel and only the answer
		// was lost, and a second one would leave a terminal nobody asked for.
		if (reconnectedWhileOpening && pendingHostId.value === null) {
			reconnectedWhileOpening = false;
			await onRetry();
		}
	}
}

onMounted(async () => {
	// Measure with the font the terminal will use: against a fallback the fit
	// counts columns the window does not have, and the PTY is spawned that wide.
	await awaitFont();
	const { cols, rows } = init();
	await openChannel(cols, rows);
});

/** Try again: the error's Retry, and Connect once a password or passphrase was not given. */
async function onRetry(): Promise<void> {
	error.value = null;
	interrupted.value = null;
	notConnected.value = null;
	// The spawn it owes failed: cleared as it is clicked, so the open below sends
	// it again, or a pane remounted over the id while this one waits does (#980).
	if (holdsSpawn.value && spawnFor !== null) channelsStore.clearFailedPendingSpawn(spawnFor);
	const term = terminal.value;
	await openChannel(term?.cols ?? 80, term?.rows ?? 24);
}

// Re-attach when the channelId prop changes (e.g. pane reuse after tab switch).
// Skip only a terminal the pane is bound to already: the one it has just
// spawned, whose pending id the parent swaps for the real one (replaceChannelId).
// A later return to a terminal it spawned is an attach like any other: skipping
// every one left the pane on the terminal it showed meanwhile (#965).
watch(
	() => props.channelId,
	async (newId) => {
		// A pane that failed to open never became ready, and what it says is the
		// failure of what it was opening, a spawn included: given another
		// terminal, it opens that one, as its Retry would (#971). One still
		// opening attaches it once it is ready; if that open fails before, the
		// pane shows its failure, with Retry.
		if (newId !== null && newId !== undefined && !ready.value) {
			if (error.value !== null || notConnected.value !== null) await onRetry();
			return;
		}
		if (newId !== null && newId !== undefined && ready.value) {
			if (isBoundTo(newId)) return;
			endSeenLiveOf = null;
			try {
				error.value = null;
				await attachAndCover(newId);
			} catch (err) {
				error.value = runtimeDiagnostic(err);
			}
		}
	},
);

// Re-attach terminal channels after hub reconnect (session persistence).
// When the hub restarts, WS auto-reconnects and session store increments
// reconnectCount. Each pane then re-attaches its channel to restore the
// snapshot from spool.db + connect to the new PTY output stream. What the
// hub answers now decides the cover, whatever the pane showed before: the
// terminal may have ended, come back, or become unreachable meanwhile (#559).
watch(
	() => sessionStore.reconnectCount,
	async () => {
		// A pane that failed to open never became ready: the connection coming
		// back is its chance to try again, which is what left it stuck before.
		// One whose password or passphrase was not given waits for its Connect:
		// trying again would ask again, unasked (#875).
		if (!ready.value) {
			if (notConnected.value !== null) return;
			// A spawn the page before this one owed starts on a click only, also
			// after a Retry that failed: it may have left a terminal (#992).
			if (holdsSpawn.value && spawnFor !== null && channelsStore.pendingSpawnRestored(spawnFor)) {
				if (error.value === null) reconnectedWhileOpening = true;
				return;
			}
			if (error.value !== null) await onRetry();
			// Still opening: the attempt in flight speaks to a socket that is
			// gone, so let it fail and try again then.
			else reconnectedWhileOpening = true;
			return;
		}
		if (effectiveChannelId.value) {
			const chId = effectiveChannelId.value;
			try {
				error.value = null;
				// Over an ending it watched, the screen holds more than the hub
				// keeps: it stays as it is if the hub says it still ended (#927).
				await attachAndCover(chId, endSeenLiveOf === chId ? { keepScreenIfEnded: true } : undefined);
			} catch (err) {
				error.value = runtimeDiagnostic(err);
			}
		}
	},
);

// Re-apply profile when the per-terminal resolved profile updates.
// useResolvedProfile fetches /api/config/cascade?host_id=X&channel_id=Y and
// re-fetches on relevant ProfileChangeEvents so each terminal reacts to its own overrides.
watch(
	resolvedProfile,
	(p) => {
		applyProfile(p);
	},
	{ deep: true },
);

onUnmounted(() => {
	unmounted = true;
	releaseSpawn();
	dispose();
});

// ---------------------------------------------------------------------------
// Exit overlay actions (direct process)
// ---------------------------------------------------------------------------

/**
 * Bring the terminal back: the card's Restart, the setting, a choice made on
 * another overlay, or, `automatic`, its host's return after a restart that
 * found it away (#605).
 *
 * `bySetting` is the setting, or a choice made on another overlay: like
 * `automatic`, nobody asked for this terminal. Both go to the hub as a start
 * nobody asked for, which does not connect a host its user disconnected, and
 * the pane waits for that host instead (#648). Only `automatic` changes what
 * a failure does (`afterRestartFailure`).
 */
async function onRestart(opts?: { automatic?: boolean; bySetting?: boolean }): Promise<void> {
	const chId = effectiveChannelId.value;
	if (chId === null || isDetachedHistory.value) return;

	// Every host takes the same road now: restarting a dead terminal is a spawn
	// under its own id, over the WS — which is what the SSH branch here existed
	// for, since that path carries the prompts a passphrase or a host key need.
	// It used to open a stranger and delete the terminal being restarted, which
	// is the opposite of what the button says.
	if (restartsUnderWay.value.has(chId)) return;
	restartsUnderWay.value = new Set(restartsUnderWay.value).add(chId);
	// Whatever this one meets decides afresh whether to wait for the host.
	hostWait.restartStarting();
	// The attach that follows counts from this start: an end within seconds of
	// it is one the setting does not restart again (#574).
	endWatch.starting(chId);
	heldBack.value = null;
	// The restarted terminal starts at the size this pane draws it at, as a
	// spawn from a new pane does: what it prints before its attach is
	// answered is written here, at that size (#930).
	const term = terminal.value;
	let ok: boolean;
	try {
		// Says every failure as `false`, with its reason on the card (#942).
		ok = await channelsStore.restartChannel(chId, paneHostId.value, {
			automatic: opts?.automatic === true || opts?.bySetting === true,
			...(term ? { cols: term.cols, rows: term.rows } : {}),
		});
	} finally {
		const underWay = new Set(restartsUnderWay.value);
		underWay.delete(chId);
		restartsUnderWay.value = underWay;
	}
	// Given another terminal meanwhile: this restart is not its business, and
	// nothing it met is to be shown, waited for or attached there (#929).
	if (effectiveChannelId.value !== chId) return;
	if (!ok) {
		endWatch.lost();
		// Its host away: wait for it, or try again now it is back; any other
		// failure shows the card and its reason (#605).
		hostWait.restartFailed(channelsStore.restartFailures.get(chId), opts?.automatic === true);
		return;
	}
	// This pane may be over a terminal no list shows — one on another
	// host — where the status watcher may not have heard it come back yet.
	hasEnded.value = false;
	// The end it saw was the previous run's (#929): see the status watcher.
	if (endSeenLiveOf === chId) endSeenLiveOf = null;
	reattaching.value = true;
	let result: AttachResult | null;
	try {
		result = await attachAndCover(chId, { preserveContent: true });
	} catch (err) {
		// No answer about the terminal: said as every other attach failure is,
		// with Retry (#942). Every caller starts this without waiting for it.
		error.value = runtimeDiagnostic(err);
		return;
	} finally {
		reattaching.value = false;
	}
	// Ended again at once, gone, or no longer this pane's: the answer is
	// already what covers it.
	if (result === null) return;
	if (result.writeLockHolder) {
		writeLockStore.handleWriteLock(chId, result.writeLockHolder);
	}
	// Restore write permission — isDead watcher set canWrite=false
	// when the channel died. If isWriter never changed (write-lock
	// persists across restart for same channel ID), the isWriter
	// watcher won't re-fire, so we must restore explicitly.
	canWrite.value = isWriter.value;
}

function onConfigure(): void {
	const chId = effectiveChannelId.value;
	if (chId !== null) {
		emit('configure-command', chId);
	}
}

function onClosePaneFromOverlay(): void {
	const chId = effectiveChannelId.value;
	if (chId !== null) {
		emit('close-pane', chId);
	}
}

/** Close the pane of a terminal that has ended, deleting it unless it is kept. */
function closeEnded(keep: boolean): void {
	const chId = effectiveChannelId.value;
	if (chId !== null) emit('close-pane', chId, { keep });
}

/**
 * The overlay's option: "Always do this", and where — this host, the
 * default, or everywhere. Picking where also checks the box: it only means
 * something then.
 */
const exitId = useId();
const alwaysOn = ref(false);
const alwaysWhere = ref<AlwaysScope>('host');
const paneRoot = ref<HTMLElement | null>(null);
const paneHeader = ref<HTMLElement | null>(null);
usePaneHeaderFit(paneHeader);
const exitCard = ref<HTMLElement | null>(null);

/**
 * Restart or Close, clicked on the overlay: done at once, and remembered as
 * the setting, for this host or everywhere, when "Always do this" says so.
 * Whether Close deletes the terminal is the "Keep" setting's to say.
 */
function onOverlayAction(action: OverlayAction): void {
	const { act, remember } = overlayChoice(
		action,
		alwaysScopeOf(alwaysOn.value, alwaysWhere.value),
		prefs.value.keepEnded,
	);
	if (remember !== null) {
		void configStore
			.saveWhenEnded(remember.whenEnded, remember.scope, {
				hostId: paneHostId.value ?? null,
				channelId: effectiveChannelId.value,
			})
			.then((saved) => {
				if (!saved) useToastStore().show('error', copyLanguage(runtimeErrorMessages.alwaysFailed));
			});
	}
	if (act.kind === 'restart') void onRestart();
	else closeEnded(act.keep);
}

/**
 * Give the overlay the keyboard, when the keyboard was on this pane.
 *
 * The terminal takes Tab for itself, so from there the overlay's buttons
 * could only be reached with a mouse. Focus held anywhere else — another pane,
 * a dialog, Settings — is left where it is.
 *
 * The card takes it, not Restart: the keys typed as the shell ended — the
 * Enter after `exit`, one pressed twice — would otherwise restart it. Tab
 * reaches the buttons from there.
 */
function focusOverlay(): void {
	const active = document.activeElement;
	const idle = active === null || active === document.body;
	if ((idle && isActiveTab.value) || (active !== null && paneRoot.value?.contains(active) === true)) {
		exitCard.value?.focus();
	}
}

// ---------------------------------------------------------------------------
// "Always do this" clicked on another overlay (#586)
// ---------------------------------------------------------------------------

/** The panes of the tab shown, told by the layout. */
const channelsOnScreen = inject(CHANNELS_ON_SCREEN_KEY, null);

/**
 * This pane is on screen: its tab is the one shown, whether or not it is the
 * pane selected in it. Without the layout to ask, only the selected one is.
 */
const inView = computed(() => {
	const chId = effectiveChannelId.value;
	if (chId === null) return false;
	return channelsOnScreen === null ? isActiveTab.value : channelsOnScreen.value.has(chId);
});

// What held an end back goes with its overlay.
watch(cover, (now) => {
	if (now !== 'exited') hold.value = null;
});

/**
 * Do what the overlay's button for `action` does, for a choice made on
 * another overlay: nothing to remember, that one already did.
 */
function followChoice(action: OverlayAction): void {
	const { act } = overlayChoice(action, null, prefs.value.keepEnded);
	if (act.kind === 'restart') void onRestart({ bySetting: true });
	else closeEnded(act.keep);
}

// An overlay already waiting when "Always do this" is clicked on another one
// in its scope does the same, once, when it is on screen: see `answerWaiting`.
// One over an end found rather than seen follows the setting, once, when it is
// on screen in the window with the focus: see `answerFoundEnd` (#592).
const waitingAnswer = useWaitingAnswer({
	waiting: computed(() => cover.value === 'exited' && !restarting.value),
	channelId: effectiveChannelId,
	hostId: paneHostId,
	hold,
	directProcess: isDirectProcess,
	whenEnded: computed(() => prefs.value.whenEnded),
	inView,
	endReason: computed(() => channelsStore.endReasonOf(effectiveChannelId.value)),
	// Read for this terminal, on its own host: see `settingReadFor`.
	settingKnown: computed(() =>
		settingReadFor(
			resolvedFor.value,
			effectiveChannelId.value,
			effectiveChannelId.value === null
				? undefined
				: channelsStore.channelHostMap.get(effectiveChannelId.value),
		),
	),
	focused: useWindowFocus(),
	act: followChoice,
});

// ---------------------------------------------------------------------------
// A restart whose host is away waits for it (#605)
// ---------------------------------------------------------------------------

// A restart that failed because the host is away, whoever asked for it, waits
// for that host and restarts the terminal once when it is back, whatever the
// view and the focus: see `afterRestartFailure`.
const hostWait = useWaitForHost({
	ended: computed(() => cover.value === 'exited'),
	channelId: effectiveChannelId,
	restart: () => void onRestart({ automatic: true }),
});

/** The host this pane waits for, as its line names it, or null. */
const waitingForHost = computed(() => {
	const hostId = hostWait.waitingFor.value;
	if (hostId === null) return null;
	return { label: hostsStore.hosts.find((h) => h.id === hostId)?.label };
});

/** Cancel, on "Waiting for <host>…": the card comes back, with the reason. */
function onCancelWaiting(): void {
	hostWait.cancel();
}

// ---------------------------------------------------------------------------
// The card, or a quiet line in its place (#595)
// ---------------------------------------------------------------------------

/**
 * What the pane shows over its ended terminal: the card when it is going to
 * ask, a quiet line while the setting restarts or closes it, or waits to. See
 * `endedPaneShows`.
 */
const endedView = computed(() =>
	endedPaneShows({
		cover: cover.value,
		opening: !ready.value,
		restarting: restarting.value,
		waitingForHost: waitingForHost.value,
		found: waitingAnswer.found.value,
		settingOverdue: waitingAnswer.settingOverdue.value,
		exitMessage: exitMessage.value,
	}, language.locale),
);

// Each time the card comes up, "Always do this" starts unchecked, on this
// host, and the card takes the keyboard. It comes up only to ask: at once, or
// after a quiet line, when the setting turns out to ask or a restart failed.
watch(
	() => endedView.value.kind === 'card',
	(shown) => {
		if (!shown) return;
		alwaysOn.value = false;
		alwaysWhere.value = 'host';
		void nextTick(focusOverlay);
	},
	{ immediate: true },
);

// ---------------------------------------------------------------------------
// Context menu
// ---------------------------------------------------------------------------

const contextMenuVisible = ref(false);
const windowsDesktop = isWindowsDesktop();
const contextMenu = ref<HTMLElement | null>(null);
const contextMenuX = ref(0);
const contextMenuY = ref(0);
const contextSelection = ref('');
let contextMenuKeyboard = false;
let contextMenuOrigin: HTMLElement | null = null;

function showContextMenu(event: MouseEvent): void {
	const target = event.target;
	const card = target instanceof Node
		? [pasteCard.value?.card, exitCard.value].find((candidate) => candidate?.contains(target))
		: undefined;
	openContextMenu(event.clientX, event.clientY, false, card);
}

function openContextMenu(x: number, y: number, keyboard = false, card?: HTMLElement | null): void {
	const bounds = paneRoot.value?.getBoundingClientRect();
	if (!bounds) return;
	contextMenuKeyboard = keyboard;
	contextMenuOrigin = card ?? terminal.value?.textarea ?? null;
	contextSelection.value = windowsDesktop ? terminal.value?.getSelection() ?? '' : '';
	contextMenuX.value = x - bounds.left;
	contextMenuY.value = y - bounds.top;
	contextMenuVisible.value = true;
	void nextTick(async () => {
		const menu = contextMenu.value;
		if (!menu) return;
		contextMenuX.value = Math.max(0, Math.min(contextMenuX.value, bounds.width - menu.offsetWidth));
		contextMenuY.value = Math.max(0, Math.min(contextMenuY.value, bounds.height - menu.offsetHeight));
		await nextTick();
		if ((windowsDesktop || keyboard) && contextMenu.value === menu) {
			menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
		}
	});
}

function openContextMenuWithKeyboard(): void {
	const bounds = terminalContainer.value?.getBoundingClientRect();
	if (bounds) openContextMenu(bounds.left, bounds.top, true);
}

function closeContextMenu(focusTerminal = false): void {
	const origin = contextMenuOrigin;
	contextMenuOrigin = null;
	contextMenuVisible.value = false;
	contextSelection.value = '';
	if (!focusTerminal) return;
	if (origin?.isConnected) origin.focus();
	else focusPaneKeyboard();
}

function closePointerContextMenu(): void {
	if (!contextMenuKeyboard) closeContextMenu(contextMenu.value?.contains(document.activeElement));
}

function onContextMenuFocusOut(event: FocusEvent): void {
	if ((windowsDesktop || contextMenuKeyboard) &&
		!(event.relatedTarget instanceof Node && contextMenu.value?.contains(event.relatedTarget))) {
		closeContextMenu();
	}
}

async function copyFromMenu(): Promise<void> {
	const text = contextSelection.value;
	closeContextMenu(true);
	if (!text) return;
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		useToastStore().show('error', copyLanguage(runtimeErrorMessages.copyFailed));
	}
}

function pasteFromMenu(): void {
	closeContextMenu(true);
	void pasteFromClipboard(() => menuPasteAvailable.value);
}

function onSplitRight(): void {
	closeContextMenu(windowsDesktop);
	const chId = effectiveChannelId.value;
	if (chId !== null) emit('split-right', chId);
}

function onSplitDown(): void {
	closeContextMenu(windowsDesktop);
	const chId = effectiveChannelId.value;
	if (chId !== null) emit('split-down', chId);
}

// ---------------------------------------------------------------------------
// Recording (#80)
// ---------------------------------------------------------------------------

const recordings = useRecordingsStore();

/** Its terminal's open recording, if any. */
const openRecording = computed(() => {
	const chId = effectiveChannelId.value;
	return chId === null ? undefined : recordings.open.get(chId);
});

/** A running terminal whose host is connected can start a recording. */
const mayStartRecording = computed(() => {
	const chId = effectiveChannelId.value;
	const hostId = paneHostId.value;
	if (chId === null || hostId === undefined) return false;
	if (isDead.value || hasEnded.value || isGone.value || notConnected.value !== null) return false;
	// Only a terminal the hub calls live: not one being born, nor an orphan awaiting its host.
	if (channelsStore.statusOf(chId) !== 'live') return false;
	return hostsStore.isHostConnected(hostId);
});

function onStartRecording(): void {
	closeContextMenu(windowsDesktop);
	const chId = effectiveChannelId.value;
	if (chId !== null) void recordings.start(chId);
}

/** The save dialog opens in this click, before any request. */
function onStopRecording(): void {
	closeContextMenu();
	const rec = openRecording.value;
	if (rec === undefined) return;
	void recordings.save({ id: rec.recordingId, title: rec.title, startedAt: rec.startedAt }, true);
}

// ---------------------------------------------------------------------------
// Uploads (#837)
// ---------------------------------------------------------------------------

const transfers = useTransfersStore();

// What a drop on this pane, or on the panel attached to its terminal, needs to know of it: its
// file-transfer settings as this pane resolved them, and whether it ended.
watch(
	() =>
		[
			effectiveChannelId.value,
			// The defaults stand in until the profile is read: "off" would not be known yet.
			resolvedFor.value === null ? null : (resolvedProfile.value.transferDrop ?? 'upload'),
			resolvedProfile.value.transferConfirmDrop,
			resolvedProfile.value.transferOnConflict,
			isDead.value || hasEnded.value || isGone.value,
		] as const,
	([channelId, drop, confirmDrop, onConflict, ended], before) => {
		const previous = before?.[0];
		if (previous !== undefined && previous !== null && previous !== channelId) {
			transfers.setTerminalSettings(previous, null);
		}
		if (channelId === null) return;
		transfers.setTerminalSettings(channelId, {
			drop,
			confirmDrop: confirmDrop !== false,
			onConflict: onConflict ?? 'ask',
			ended,
		});
	},
	{ immediate: true },
);
onUnmounted(() => {
	const channelId = effectiveChannelId.value;
	if (channelId !== null) transfers.setTerminalSettings(channelId, null);
});
// A read that failed is not made again by itself: files held over the terminal ask for it. Their
// drop would not do: a browser may end a refused one without an event that says so.
watch(
	() => {
		const hover = transfers.dropHover;
		return (
			hover?.decision.kind === 'refuse' &&
			hover.decision.reason === 'loading' &&
			hover.channelId === effectiveChannelId.value
		);
	},
	(refused) => {
		if (refused) void reloadProfile();
	},
);

/** Where the overlay starts: below the header and the banner. */
const terminalTop = ref(0);
watch(
	() =>
		transfers.dropHover?.paneId === props.paneId ||
		transfers.refusal?.paneId === props.paneId,
	(over) => {
		if (over) terminalTop.value = terminalArea.value?.offsetTop ?? 0;
	},
);

/** This window may upload from this terminal: it writes, or nobody does, and it has not ended. */
const mayUpload = computed(() => {
	const chId = effectiveChannelId.value;
	if (chId === null || isDead.value || hasEnded.value || isGone.value) return false;
	const holder = writeLockStore.locks.get(chId)?.holder ?? null;
	return holder === null || isWriter.value;
});

/** "Upload files here…": the picker, to this terminal's directory. */
function onUploadHere(): void {
	closeContextMenu();
	const chId = effectiveChannelId.value;
	if (chId === null) return;
	void transfers.pickAndUpload('files', {
		channelId: chId,
		paneId: props.paneId ?? null,
		dir: null,
		place: 'pane',
	});
}

/** The confirmation went: the keyboard goes back to the pane. */
function onUploadCardDone(): void {
	void nextTick(focusPaneKeyboard);
}

/** "Files": the panel opens on this pane's terminal, with the keyboard in it (#836). */
function onShowFiles(): void {
	closeContextMenu();
	const chId = effectiveChannelId.value;
	if (chId !== null) filesPanel.openFor(chId, { keyboard: true });
}

function onDetachPane(): void {
	closeContextMenu();
	const chId = effectiveChannelId.value;
	if (chId !== null) emit('detach-pane', chId);
}

function onClosePane(): void {
	closeContextMenu();
	const chId = effectiveChannelId.value;
	if (chId !== null) emit('close-pane', chId);
}

// Dismiss context menu on any outside click
function onDocumentClick(): void {
	closeContextMenu();
}

onMounted(() => document.addEventListener('click', onDocumentClick));
onUnmounted(() => document.removeEventListener('click', onDocumentClick));

// ---------------------------------------------------------------------------
// Multi-pane search registry (SC-11, SC-12)
// ---------------------------------------------------------------------------

const multiPaneSearch = inject(MULTI_PANE_SEARCH_KEY, null);
const searchScope = computed<SearchScope>(() => multiPaneSearch?.scope.value ?? 'pane');

/** Pane name shown in cross-pane match indicator. */
const matchPaneName = computed<string | null>(() => {
	if (!multiPaneSearch) return null;
	if (searchScope.value !== 'all') return null;
	const matchChId = multiPaneSearch.matchPaneChannelId.value;
	if (matchChId === null || matchChId === effectiveChannelId.value) return null;
	const ch = channelsStore.channels.find((c) => c.id === matchChId);
	return ch?.displayTitle ?? DEFAULT_CHANNEL_NAME;
});

/** Effective match count: aggregated when scope=all, local when scope=pane. */
const effectiveMatchCount = computed(() => {
	if (searchScope.value === 'all' && multiPaneSearch) {
		return multiPaneSearch.totalMatchCount.value;
	}
	return search.matchCount.value;
});

/** Effective current match: aggregated when scope=all, local when scope=pane. */
const effectiveCurrentMatch = computed(() => {
	if (searchScope.value === 'all' && multiPaneSearch) {
		return multiPaneSearch.totalCurrentMatch.value;
	}
	return search.currentMatch.value;
});

// Register this pane's search handle with the multi-pane registry
onMounted(() => {
	if (multiPaneSearch) {
		const chId = effectiveChannelId.value;
		if (chId) {
			multiPaneSearch.register({
				channelId: chId,
				search: search.search,
				findNext: search.findNext,
				findPrevious: search.findPrevious,
				clear: search.clear,
				matchCount: search.matchCount,
				currentMatch: search.currentMatch,
			});
		}
	}
});

// Update registration when channelId changes (after pending spawn resolves)
watch(effectiveChannelId, (newId, oldId) => {
	if (!multiPaneSearch) return;
	if (oldId) multiPaneSearch.unregister(oldId);
	if (newId) {
		multiPaneSearch.register({
			channelId: newId,
			search: search.search,
			findNext: search.findNext,
			findPrevious: search.findPrevious,
			clear: search.clear,
			matchCount: search.matchCount,
			currentMatch: search.currentMatch,
		});
	}
});

onUnmounted(() => {
	if (multiPaneSearch) {
		const chId = effectiveChannelId.value;
		if (chId) multiPaneSearch.unregister(chId);
	}
});

// ---------------------------------------------------------------------------
// Search overlay
// ---------------------------------------------------------------------------

function onSearchClose(): void {
	const mode = highlightOnClose.value;

	if (mode === 'persist') {
		// Close overlay but keep decorations visible
		search.isOpen.value = false;
	} else if (mode === 'fade') {
		// Close overlay, then fade decorations after 300ms
		search.isOpen.value = false;
		setTimeout(() => {
			search.clear();
		}, 300);
	} else {
		// "clear" (default): close and clear immediately
		search.close();
	}

	if (multiPaneSearch && searchScope.value === 'all') {
		multiPaneSearch.clearAll();
		multiPaneSearch.setScope('pane');
	}
	// Refocus the pane so keyboard input resumes, on a paste's card if one waits
	focusPaneKeyboard();
}

function onSearchOptionsUpdate(opts: import('../composables/useTerminalSearch.js').SearchOptions): void {
	search.options.value = opts;
	// Re-trigger search with new options
	if (search.query.value) {
		search.search(search.query.value);
		// If scope=all, re-search on all panes
		if (searchScope.value === 'all' && multiPaneSearch) {
			emit('search-all-panes', search.query.value);
		}
	}
}

function onScopeUpdate(newScope: SearchScope): void {
	if (!multiPaneSearch) return;
	multiPaneSearch.setScope(newScope);
	if (newScope === 'all' && search.query.value) {
		// Broadcast current query to all panes
		emit('search-all-panes', search.query.value);
	}
}

function onSearchEmit(query: string): void {
	search.search(query);
	if (searchScope.value === 'all' && multiPaneSearch) {
		emit('search-all-panes', query);
	}
}

function onFindNext(): void {
	if (searchScope.value === 'all' && multiPaneSearch && effectiveChannelId.value) {
		emit('find-next-all', effectiveChannelId.value);
	} else {
		search.findNext();
	}
}

function onFindPrevious(): void {
	if (searchScope.value === 'all' && multiPaneSearch && effectiveChannelId.value) {
		emit('find-previous-all', effectiveChannelId.value);
	} else {
		search.findPrevious();
	}
}

function onSelectHistory(entry: SearchHistoryEntry): void {
	// Set regex state from history entry
	search.options.value = { ...search.options.value, regex: entry.regex };
	// Trigger search with the stored query
	search.search(entry.query);
	if (searchScope.value === 'all' && multiPaneSearch) {
		emit('search-all-panes', entry.query);
	}
}

function onAddToHistory(query: string, regex: boolean): void {
	searchHistory.add(query, regex);
}

function toggleSearchOption(key: keyof import('../composables/useTerminalSearch.js').SearchOptions): void {
	onSearchOptionsUpdate({
		...search.options.value,
		[key]: !search.options.value[key],
	});
}

useSearchShortcuts(search.isOpen, {
	onToggleCase: () => toggleSearchOption('caseSensitive'),
	onToggleRegex: () => toggleSearchOption('regex'),
	onToggleWholeWord: () => toggleSearchOption('wholeWord'),
});

// Wire natural scroll-to-bottom detection (EFF-07 / F-007).
// When the viewport reaches the bottom of the scrollback buffer,
// clear unread badges and hide the unread lines bar.
// Every xterm the pane makes, and none it has left for another terminal (#966).
onScroll((term) => {
	const buf = term.buffer.active;
	// Viewport is at bottom when baseY equals the scrollback position
	// (i.e., no lines are hidden below the viewport)
	if (buf.baseY === buf.viewportY) {
		onNaturalScrollToBottom();
	}
});

// The terminal that becomes the selected one takes the keyboard: a new
// terminal, or a tab switched to, left it on the page body, so the first keys
// went nowhere until a click.
// Once the pane has an xterm, not each time it makes a new one for another
// terminal: that one takes the keyboard only if the old one had it (#966).
watch(
	[isActiveTab, () => terminal.value !== null],
	([active, present]) => {
		// Over a terminal that has ended, the keyboard goes to the overlay's card.
		if (active && present) void nextTick(focusPaneKeyboard);
	},
	{ immediate: true },
);

// The keys xterm must not handle itself: the app's shortcuts, search's, paste and
// copy (terminalKeyHandler). The handler runs for every key event; returning
// false keeps the event from xterm, so the browser or our own handler acts.
watch(terminal, (term) => {
	if (!term) return;
	term.attachCustomKeyEventHandler(
		terminalKeyHandler({
			openSearch: () => search.open(),
			isSearchOpen: () => search.isOpen.value,
			hasSelection: () => term.hasSelection(),
			...(windowsDesktop && { openContextMenu: openContextMenuWithKeyboard }),
		}),
	);
});

// ---------------------------------------------------------------------------
// Drag-and-drop (cross-tab pane DnD)
// ---------------------------------------------------------------------------

function onDragStart(event: DragEvent): void {
	if (!event.dataTransfer) return;
	const chId = effectiveChannelId.value;
	if (chId === null) return;

	event.dataTransfer.effectAllowed = 'move';

	const hostId = channelsStore.activeHostId ?? null;

	event.dataTransfer.setData(
		'text/x-lasterm-pane',
		JSON.stringify({
			channelId: chId,
			paneId: props.paneId,
			hostId,
		}),
	);

	document.body.classList.add('lasterm-dragging');
}

function onDragEnd(): void {
	document.body.classList.remove('lasterm-dragging');
}
</script>

<style scoped>
.terminal-pane {
	position: relative;
	width: 100%;
	height: 100%;
	overflow: hidden;
	display: flex;
	flex-direction: column;
}

/* The active pane, where a tab shows several terminals: its card's line takes the accent. An
   environment border keeps its sides, and the accent runs just inside it, over what is there. */
.terminal-pane--marked {
	border-color: var(--nt-card-active-line);
}

.terminal-pane--marked.terminal-pane--border-subtle::after,
.terminal-pane--marked.terminal-pane--border-strong::after {
	content: "";
	position: absolute;
	inset: 0;
	z-index: 20;
	pointer-events: none;
	border: 0 solid var(--nt-card-active-line);
	border-left-width: 1px;
	border-radius: 9px 9px 9px 8px;
}

.terminal-pane--marked.terminal-pane--border-strong::after {
	border-right-width: 1px;
	border-bottom-width: 1px;
	border-radius: 9px 9px 7px 7px;
}

/* The header and the terminal each paint the card's ground, once, at the terminal's opacity. */
.pane-header {
	display: flex;
	align-items: center;
	gap: 6px;
	height: 28px;
	padding: 0 6px 0 10px;
	overflow: hidden;
	background: rgba(var(--nt-card-rgb), var(--nt-terminal-alpha));
	color: var(--s-soft);
	flex-shrink: 0;
	cursor: grab;
}

.pane-header:active {
	cursor: grabbing;
}

/* The first to give way, down to a few letters (usePaneHeaderFit). */
.pane-title {
	flex: 1 1 0;
	min-width: 32px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 12px;
	font-weight: 600;
	color: var(--s-text);
}

.pane-rec {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 1px 6px;
	border-radius: 4px;
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.06em;
	/* The danger colour is made to read on the card: the mark keeps that ground, opaque. */
	color: var(--s-danger);
	background: var(--s-ground);
	border: 1px solid currentColor;
	user-select: none;
	white-space: nowrap;
	flex-shrink: 0;
}

.pane-rec__dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	background: currentColor;
}

.terminal-area {
	--pane-tint: transparent;
	container-type: size;
	position: relative;
	flex: 1;
	min-height: 0;
	display: flex;
	flex-direction: column;
}

.terminal-container {
	flex: 1;
	overflow: hidden;
	/* The one layer carrying the terminal's opacity, for the whole pane.
	   xterm paints the same colour at the same opacity on its own element,
	   which multiplied the two — 69 % asked for, 90 % on screen — and that
	   element stops on a whole row, leaving a strip along the bottom with no
	   tint at all. Its background is taken back in base.css so this one is
	   alone, and the pane is of one piece. Its colour is that of the pane's own
	   theme, set by useTerminal: the window's is the terminal in front's (#1382). */
	--terminal-ground-rgb: var(--nt-bg-rgb);
	background: rgba(var(--terminal-ground-rgb), var(--nt-terminal-alpha));
	position: relative;
	z-index: 2;
}

/* The text's distance to the card's line. On xterm's own element, which the fit takes it from. */
.terminal-container :deep(.xterm) {
	padding: 0 0 4px 6px;
}

/* A pane that does not decide its terminal's size draws it at the PTY's,
   which another client decides (#831): top-left, the rest of the pane the
   window's ground, so that what the terminal has is told from what the pane
   has. The ground is painted round the terminal, never under it: under each point
   lies one layer (#1378). A pane smaller than that scrolls, its text unscaled, and
   shows its scrollbars whatever the scrollbar style (base.css, #845). useTerminal
   sets the class, and xterm's width. */
.terminal-container.terminal-container--follows {
	overflow: auto;
	background: transparent;
}

.terminal-container--follows :deep(.xterm) {
	position: relative;
	background: rgba(var(--terminal-ground-rgb), var(--nt-terminal-alpha));
	box-shadow:
		1px 1px 0 var(--nt-card-line),
		0 0 0 10000px rgba(var(--nt-ground-rgb), var(--nt-tab-bar-alpha));
}

/* Under a strip at the top, whose buttons it would hide. */
.terminal-area:has(> .detached-banner, > .unread-lines-bar) > .search-overlay--top-right {
	top: 44px;
}

.tint-overlay {
	position: absolute;
	inset: 0;
	pointer-events: none;
	z-index: 3;
	will-change: opacity;
}

/* Over the terminal alone, where another client gives it its size: not on the ground beside it. */
.terminal-container--follows + .tint-overlay {
	display: none;
}

.terminal-container--follows :deep(.xterm)::after {
	content: "";
	position: absolute;
	inset: 0;
	z-index: 20;
	pointer-events: none;
	background: var(--pane-tint);
}

.terminal-loading,
.terminal-error {
	position: absolute;
	inset: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	font-size: 13px;
	pointer-events: none;
	/* Above .terminal-container (2) and .tint-overlay (3): below them, the
	   terminal's own background hid every message a pane had to give. */
	z-index: 4;
}

/* The pane keeps whatever the terminal already showed, so the message needs a
   ground of its own to be read over it. */
.terminal-loading span,
.terminal-error__box {
	padding: 6px 12px;
	border-radius: 8px;
	background: var(--s-ground);
	color: var(--s-soft);
	border: 1px solid var(--s-line);
}

.terminal-error__box {
	color: var(--s-danger);
}

/* A password or passphrase not given is no error (#875): said in the text colour
   the theme makes to read on its ground, as the exit card's. */
.terminal-error--not-connected .terminal-error__box {
	color: var(--s-text);
}

.terminal-error__box {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 10px;
	padding: 14px 18px;
	overflow-wrap: anywhere;
	text-align: center;
	/* The overlay lets clicks through to the terminal; its buttons must not. */
	pointer-events: auto;
}

.terminal-error__actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: center;
	gap: 8px;
}

/* Context menu */
.context-menu {
	position: absolute;
	background: var(--nt-bg);
	border: 1px solid var(--nt-tab-hover);
	border-radius: 6px;
	padding: 4px 0;
	box-sizing: border-box;
	min-width: min(140px, 100%);
	max-width: 100%;
	max-height: 100%;
	overflow: auto;
	z-index: 100;
	box-shadow: var(--nt-shadow);
}

.context-menu__item {
	display: block;
	width: 100%;
	padding: 6px 12px;
	background: none;
	border: none;
	color: var(--nt-fg);
	font-size: 12px;
	font-family: inherit;
	text-align: left;
	overflow-wrap: anywhere;
	cursor: pointer;
	transition: background 0.1s;
}

.context-menu__item:disabled {
	color: var(--nt-fg-muted);
	cursor: default;
}

.context-menu__item:not(:disabled):hover,
.context-menu__item:focus-visible {
	background: var(--nt-border);
}

.context-menu__item--danger {
	color: var(--nt-badge);
}

/* An item and its chord, as the palette shows it. */
.context-menu__item--shortcut {
	display: flex;
	justify-content: space-between;
	gap: 16px;
}

.context-menu__keys {
	color: var(--nt-text-secondary);
	font-size: 11px;
}

.context-menu__divider {
	border: none;
	border-top: 1px solid var(--nt-border);
	margin: 4px 0;
}

/* Exit overlay: a card of an opaque surface, over the pane, with a neutral scrim only
   over a terminal the hub has no record of (below). The surface's text reads on its
   ground in every theme, so what lies behind — the terminal's content, a wallpaper, a
   translucent terminal — never decides whether it reads. */
/* No scrim and no blur: what the terminal last printed stays readable, and
   the wheel and selection reach it everywhere but on the card (#927). */
.exit-overlay {
	position: absolute;
	inset: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 16px;
	pointer-events: none;
	z-index: 10;
}

/* Over a terminal the hub has no record of, the screen is not that terminal's:
   it keeps the scrim, the blur and the pointer (#927). */
.exit-overlay--gone {
	background: var(--nt-overlay);
	backdrop-filter: blur(2px);
	pointer-events: auto;
}

/* The overlay lets pointer events through: the card takes its own back. */
.exit-card {
	pointer-events: auto;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 12px;
	max-width: min(36rem, 100%);
	padding: 16px 20px;
	border-radius: 10px;
	background: var(--s-ground);
	color: var(--s-text);
	border: 1px solid var(--s-line);
	box-shadow: var(--nt-shadow);
	text-align: center;
}

/* The card holds the keyboard only so that nothing on it acts on a stray key. */
.exit-card:focus {
	outline: none;
}

.exit-message {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
}

.exit-reason {
	margin: 0;
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.exit-actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: center;
	gap: 8px;
}

.exit-option input:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 2px;
}

.exit-options {
	display: flex;
	flex-wrap: wrap;
	justify-content: center;
	gap: 6px 16px;
}

.exit-option {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	font-size: 12px;
	cursor: pointer;
}

.exit-option input {
	margin: 0;
	accent-color: var(--s-mark);
	cursor: pointer;
}

/* Where "Always do this" applies: two segments, the chosen one lit and outlined
   in the accent. Softer while the box is unchecked, but still there to click:
   picking one checks the box. */
.exit-scope {
	display: inline-flex;
	gap: 2px;
}

.exit-scope-option {
	position: relative;
	padding: 2px 10px;
	border: 1px solid transparent;
	border-radius: 6px;
	font-size: 12px;
	color: var(--s-soft);
	cursor: pointer;
}

.exit-scope-option:hover {
	background: var(--s-hover);
}

.exit-scope-option--on,
.exit-scope-option--on:hover {
	background: var(--s-selected);
	color: var(--s-text);
	border-color: var(--s-mark);
}

.exit-scope--off .exit-scope-option--on {
	background: var(--s-hover);
	color: var(--s-soft);
	border-color: transparent;
}

/* The radio itself is not drawn; the segment is. It stays in the page for the
   keyboard and screen readers. */
.exit-scope-option input {
	position: absolute;
	inset: 0;
	margin: 0;
	opacity: 0;
	cursor: pointer;
}

.exit-scope-option:has(input:focus-visible) {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
}

/* The quiet line in place of the card (#595): no scrim, nothing to click, the
   terminal left as it was. Above the terminal and its tint, like "Connecting…",
   on the card's own opaque ground so that it reads over anything. */
.exit-status {
	position: absolute;
	inset: 0;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 8px;
	padding: 16px;
	pointer-events: none;
	z-index: 4;
}

/* Cancel, under "Waiting for <host>…" (#605): the one thing on the line that
   takes a click, on the same opaque ground as the line. */
.exit-status .exit-status__cancel {
	pointer-events: auto;
	background: linear-gradient(var(--s-hover), var(--s-hover)) var(--s-ground);
}

.exit-status .exit-status__cancel:hover {
	background: linear-gradient(var(--s-selected), var(--s-selected)) var(--s-ground);
}

.exit-status .exit-status__cancel:active {
	background: linear-gradient(var(--s-pressed), var(--s-pressed)) var(--s-ground);
}

.exit-status__text {
	padding: 6px 12px;
	border-radius: 8px;
	background: var(--s-ground);
	color: var(--s-text);
	border: 1px solid var(--s-line);
	font-size: 13px;
	text-align: center;
}

/* A strip across the top of the terminal, which is remembered, not live. */
.detached-banner {
	position: absolute;
	top: 0;
	left: 0;
	right: 0;
	z-index: 6;
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 6px 10px;
	background: var(--s-ground);
	color: var(--s-text);
	border-bottom: 1px solid var(--s-line);
	font-size: 12px;
}

.detached-text {
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.reconnecting-overlay {
	position: absolute;
	inset: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	background: rgba(0, 0, 0, 0.55);
	backdrop-filter: blur(2px);
	z-index: 10;
	pointer-events: none;
}

.reconnecting-text {
	padding: 6px 12px;
	border-radius: 8px;
	background: var(--s-ground);
	color: var(--s-text);
	border: 1px solid var(--s-line);
	font-size: 14px;
	font-weight: 500;
}

.reconnecting-dots::after {
	content: "";
	animation: dots 1.4s steps(4, end) infinite;
}

@keyframes dots {
	0% {
		content: "";
	}
	25% {
		content: ".";
	}
	50% {
		content: "..";
	}
	75% {
		content: "...";
	}
}
</style>
