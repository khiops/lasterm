<template>
	<div class="app-root" :class="{ 'app-root--transparent': windowUsesTransparentBackground }">
		<TitleBar />
		<!-- Write-request dialog — rendered globally, outside layout, via Teleport -->
		<WriteRequestDialog />

		<!-- Auth-prompt dialog — SSH password / passphrase, rendered via Teleport -->
		<AuthPromptDialog />

		<!-- Host key warning dialog — SSH host key mismatch (TOFU), rendered via Teleport -->
		<HostKeyWarning />

		<!-- Agent binary verify dialog — remote agent SHA256 TOFU, rendered via Teleport -->
		<AgentBinaryVerify />

		<!-- Agent deploy failed dialog — AGENT_NOT_AVAILABLE error with retry, rendered via Teleport -->
		<AgentDeployFailed />

		<!-- Global in-app toast notifications (SSH errors, spawn failures, etc.) -->
		<ToastContainer />

		<!-- The hub serves a newer UI than this tab runs (#560) -->
		<HubUpdateBanner />

		<!-- Command Palette — Teleport to body, triggered by Ctrl+Shift+P / Cmd+Shift+P -->
		<CommandPalette />

		<!-- Every shortcut, and the keys inside each area — Teleport to body, Ctrl+/ (#639) -->
		<ShortcutsOverlay />

		<!-- Settings panel — rendered globally, outside layout, via Teleport -->
		<SettingsPanel
			:visible="showSettings"
			:desktop-version="desktopVersion"
			@close="showSettings = false"
			@pair-device="showPairingGenerator = true"
		/>

		<HubExitedModal :code="hubExitCode" />
		<!-- Someone disconnected this device (#96). Without a hub there is nothing to come back to. -->
		<DeviceDisconnectedDialog :visible="windowDisconnected && hubExitCode === undefined" />
		<!-- A newer desktop version in the Microsoft Store (#1214) -->
		<UpdateDialog />
		<CloseModal
			v-if="!closeDialogObscured"
			v-model:remember="desktopCloseRemember"
			:visible="desktopCloseAttempt !== null"
			:busy="false"
			@select="onCloseModalSelect"
			@cancel="onCloseModalCancel"
		/>

		<!-- Configure Command dialog — opened from tab context menu or exit overlay -->
		<ConfigureCommandDialog
			:visible="showConfigureDialog"
			:channel-id="configureChannelId"
			@close="showConfigureDialog = false"
			@applied="showConfigureDialog = false"
		/>

		<!-- Confirm dialog — used for Close All / Close Others confirmations -->
		<ConfirmDialog
			:key="confirmDialog.visible ? 'confirm-action' : agentVerifyStore.pendingMigration?.promptId ?? 'confirm-action'"
			:visible="confirmDialog.visible || agentVerifyStore.pendingMigration !== null"
			:title="confirmDialog.visible ? confirmDialog.title : copy(appMessages.startAgentQuestion)"
			:message="confirmDialog.visible ? confirmDialog.message
				: copy(appMessages.previousAgentUnavailable, { host: agentVerifyStore.pendingMigration?.destination ?? '' })"
			:confirm-label="confirmDialog.visible ? confirmDialog.confirmLabel : copy(appMessages.startAgent)"
			:show-remember="confirmDialog.visible && confirmDialog.showRemember"
			:primary="!confirmDialog.visible"
			@confirm="confirmDialog.visible ? onConfirmAction($event) : agentVerifyStore.respondToMigration(true)"
			@cancel="confirmDialog.visible ? onCancelConfirm() : agentVerifyStore.respondToMigration(false)"
		/>

		<!-- Add/Edit Host modal — opened from rail "+" or host context menu -->
		<HostModal
			v-if="showHostModal"
			:visible="true"
			:edit-host="editingHost"
			@close="showHostModal = false; editingHost = null"
			@saved="onHostSaved"
			@batch-import="showHostModal = false; showBatchImport = true"
		/>

		<!-- Context menus — host badge and group header right-click -->
		<HostContextMenu
			:visible="hostContextMenu !== null"
			:host-id="hostContextMenu?.hostId ?? ''"
			:x="hostContextMenu?.x ?? 0"
			:y="hostContextMenu?.y ?? 0"
			@close="hostContextMenu = null"
			@edit="onEditHost"
			@ssh-ports="sshPortsHostId = $event"
			@delete="onDeleteHost"
			@connect="onConnectHost"
			@reconnect="onReconnectHost"
			@disconnect="onDisconnectHost"
			@stop-agent="onStopAgent"
			@keep-agent="onKeepAgent"
			@replace-agent="onReplaceAgent"
			@new-group="onNewGroupForHost"
		/>
		<SshPortsDialog
			v-if="sshPortsHost"
			:key="sshPortsHost.id"
			:host-id="sshPortsHost.id"
			:host-label="sshPortsHost.label"
			:connection-action="sshPortsConnectionAction"
			:unusable-jump="sshPortsJumpUnavailable"
			@close="closeSshPorts"
		/>

		<GroupContextMenu
			:visible="groupContextMenu !== null"
			:group-id="groupContextMenu?.groupId ?? ''"
			:group-name="groupContextMenu?.groupName ?? ''"
			:x="groupContextMenu?.x ?? 0"
			:y="groupContextMenu?.y ?? 0"
			@close="groupContextMenu = null"
			@rename="onRenameGroup"
			@delete-group="onDeleteGroup"
		/>

		<!-- Rail background context menu -->
		<RailContextMenu
			:visible="railContextMenu !== null"
			:x="railContextMenu?.x ?? 0"
			:y="railContextMenu?.y ?? 0"
			@close="railContextMenu = null"
			@add-host="showHostModal = true"
			@add-group="onAddGroupFromRail"
			@open-recordings="showRecordings = true"
		/>

		<!-- Recordings waiting to be saved, and the player (#80) -->
		<RecordingsModal v-if="showRecordings" @close="showRecordings = false" />

		<!-- Rename group dialog -->
		<GroupActionDialog
			v-if="renameGroupId !== null"
			:visible="true"
			:title="copy(appMessages.renameGroup)"
			:message="copy(appMessages.renameGroupPrompt, { name: renameGroupCurrentName })"
			:confirm-label="copy(appMessages.rename)"
			:input-label="copy(appMessages.newName)"
			:input-value="renameGroupCurrentName"
			:input-placeholder="copy(appMessages.groupName)"
			:error="hostGroupDialogError"
			@close="renameGroupId = null"
			@confirm="onRenameGroupConfirmed"
		/>

		<!-- Delete group confirmation -->
		<GroupActionDialog
			v-if="deleteGroupId !== null"
			:visible="true"
			:title="copy(appMessages.deleteGroup)"
			:message="copy(appMessages.deleteGroupPrompt, { name: deleteGroupCurrentName })"
			:confirm-label="copy(appMessages.delete)"
			:confirm-danger="true"
			:error="hostGroupDialogError"
			@close="deleteGroupId = null"
			@confirm="onDeleteGroupConfirmed"
		/>

		<!-- Create host-group dialog (triggered from rail context menu) -->
		<GroupActionDialog
			:visible="createGroupDialogVisible"
			:title="copy(appMessages.createGroup)"
			:message="copy(appMessages.createHostGroupPrompt)"
			:confirm-label="copy(appMessages.create)"
			:input-label="copy(appMessages.groupNameLabel)"
			:input-placeholder="copy(appMessages.enterGroupName)"
			:error="hostGroupDialogError"
			@close="createGroupDialogVisible = false"
			@confirm="onCreateGroupConfirmed"
		/>

		<!-- Sidebar background context menu -->
		<SidebarContextMenu
			:visible="sidebarContextMenu !== null"
			:x="sidebarContextMenu?.x ?? 0"
			:y="sidebarContextMenu?.y ?? 0"
			@close="sidebarContextMenu = null"
			@add-group="onAddChannelGroupFromSidebar"
		/>

		<!-- Create channel-group dialog -->
		<GroupActionDialog
			:visible="createChannelGroupDialogVisible"
			:title="copy(appMessages.createGroup)"
			:message="copy(appMessages.createChannelGroupPrompt)"
			:confirm-label="copy(appMessages.create)"
			:input-label="copy(appMessages.groupNameLabel)"
			:input-placeholder="copy(appMessages.enterGroupName)"
			@close="createChannelGroupDialogVisible = false"
			@confirm="onCreateChannelGroupConfirmed"
		/>

		<!-- Delete host confirmation modal -->
		<DeleteHostModal
			:visible="deleteHostId !== null"
			:host-id="deleteHostId ?? ''"
			@close="deleteHostId = null"
			@deleted="deleteHostId = null; void hostsStore.fetchHosts()"
		/>

		<!-- Batch import from SSH config -->
		<BatchImportModal
			v-model:show="showBatchImport"
			@imported="void hostsStore.fetchHosts()"
		/>

		<!-- Pairing code generator dialog -->
		<Teleport to="body">
			<DialogFrame
				v-if="showPairingGenerator"
				ref="pairingGenerator"
				class="pairing-gen-card"
				role="dialog"
				aria-modal="true"
				aria-describedby="pairing-gen-desc"
				:title="copy(appMessages.pairDevice)"
				:close-label="copy(appMessages.close)"
				:layer="2000"
				@close="showPairingGenerator = false"
				@backdrop="showPairingGenerator = false"
				@keydown="onPairingGeneratorKeydown"
			>
				<p id="pairing-gen-desc" class="pairing-gen-desc">{{ copy(appMessages.pairDevicePrompt) }}</p>
				<PairingCodeGenerator />
			</DialogFrame>
		</Teleport>

		<!-- Pairing overlay — shown when no token yet, or AUTH_FAIL -->
		<PairingScreen
			v-if="needsPairing"
			@connecting="pairingConnects = $event"
			@authenticated="onAuthenticated"
		/>

		<!-- Loading screen — shown while config/theme loads after auth -->
		<div v-else-if="!appReady" class="app-loading">
			<div class="app-loading-spinner" />
		</div>

		<template v-else>
			<!-- Window-wide wallpaper — one layer behind every app region -->
			<TransitionGroup
				name="window-wallpaper-fade"
				tag="div"
				class="window-wallpaper"
				aria-hidden="true"
			>
				<div
					v-if="windowWallpaperStyle"
					:key="`bg:${windowWallpaperLayerKey}`"
					class="window-wallpaper__bg"
					:style="[windowWallpaperStyle, wallpaperFade]"
				/>
				<div
					v-if="windowWallpaperDimStyle"
					:key="`dim:${windowWallpaperLayerKey}`"
					class="window-wallpaper__dim"
					:style="[windowWallpaperDimStyle, wallpaperFade]"
				/>
			</TransitionGroup>

			<!-- Main layout — only shown when authenticated and WS ready -->
			<div class="app-layout" :class="{ 'app-layout--compact': compactWindow }" :style="layoutStyle">
			<HostRail
				v-show="sidePanels.railShown.value"
				class="host-rail"
				:class="{ 'floating-panel': panelsFloat === 'both' }"
				:data-keeps-keyboard="panelsFloat === 'none' ? undefined : ''"
				:columns="compactWindow ? 1 : railResize.columns.value"
				:badge-size="compactWindow ? 'large' : railBadgeSize"
				@activate-host="sidePanels.floatList()"
				@toggle-settings="showSettings = !showSettings"
				@toggle-palette="commandPalette.toggle()"
				@add-host="showHostModal = true"
				:recording-count="recordingsStore.rows.length"
				:recordings-full="recordingsStore.capBytes > 0 && recordingsStore.usedBytes >= recordingsStore.capBytes"
				@open-recordings="showRecordings = true"
				@rail-context-menu="onRailContextMenu"
				@host-context-menu="onHostContextMenu"
				@group-context-menu="onGroupContextMenu"
			/>
			<!-- Resize handle after host rail: it snaps to whole columns -->
			<div
				v-if="sidePanels.railDocked.value"
				class="resize-handle"
				role="separator"
				aria-orientation="vertical"
				:aria-label="copy(appMessages.resizeHostRail)"
				:style="{ left: railResize.width.value + 'px' }"
				@mousedown="railResize.onMouseDown"
				@dblclick="railResize.reset"
			/>
			<ChannelSidebar
				v-show="sidePanels.listShown.value"
				class="channel-sidebar"
				:class="{ 'floating-panel': panelsFloat !== 'none' }"
				:data-keeps-keyboard="panelsFloat === 'none' ? undefined : ''"
				:fold="compactWindow ? null : panelsFloat === 'none' ? 'docked' : 'floating'"
				@fold="onFoldList"
				@select-channel="onListRowPressed"
				@open-channel="onListRowEntered"
				@open-new-tab="(id) => showTerminalFromPanels(() => onSidebarOpenNewTab(id))"
				@open-current-tab="(id) => showTerminalFromPanels(() => onSidebarOpenCurrentTab(id))"
				@restart-channel="(id) => showTerminalFromPanels(() => void channelsStore.restartChannel(id))"
				@configure-command="onConfigureCommand"
				@set-welcome="onSetWelcome"
				@sidebar-context-menu="onSidebarContextMenu"
				@add-channel-group="onAddChannelGroupFromSidebar"
				@purge-dead="onPurgeDead"
				@delete-channel="onDeleteChannel"
				@kill-channel="onKillChannel"
				@new-channel="showTerminalFromPanels(onAddTab)"
			/>
			<!-- Resize handle after channel sidebar -->
			<div
				v-if="sidePanels.listDocked.value"
				class="resize-handle"
				:style="{ left: (railResize.width.value + listWidth) + 'px' }"
				@mousedown="sidebarResize.onMouseDown"
				@dblclick="sidebarResize.reset"
			/>

			<!-- Terminal main: tab bar + recursive pane layout -->
			<div class="terminal-main" @pointerdown.capture="onMainPressed" @focusin="onMainFocused">
				<!-- The button is beside the tabs, never scrolled with them, and above the veil: it closes
				     what it opened (#1560). -->
				<div class="top-bar surface-ground" data-focus-zone="tabs">
				<div class="panels-button">
					<AppButton
						kind="quiet"
						size="small"
						icon
						class="panels-button__control"
						:label="panelsLabel"
						:title="shortcutLabel('panels.toggle') ? `${panelsLabel} (${shortcutLabel('panels.toggle')})` : panelsLabel"
						:data-keeps-keyboard="panelsButtonKeepsKeyboard ? '' : undefined"
						@click="togglePanels"
						@blur="panelsButtonKeepsKeyboard = false"
					>
						<AppIcon name="sidebar" />
						<span v-if="hiddenActivity" class="panels-button__dot" aria-hidden="true"></span>
					</AppButton>
				</div>
				<TabBar
					:inert="compactPanelsOpen"
					:tabs="layout.tabs.value"
					:active-tab-index="layout.activeTabIndex.value"
					:get-tab-label="layout.getTabLabel"
					:get-active-channel-id="layout.getActiveChannelId"
					:get-tab-channel-ids="tabChannelIds"
					:visible-tab-ids="tabsInView"
					@select-tab="layout.setActiveTab"
					@close-tab="onCloseTab"
					@close-others="onCloseOthers"
					@close-to-right="layout.closeToRight"
					@close-all="onCloseAll"
					@add-tab="onNewTab"
					@rename-tab="onRenameTab"
					@split="onSplit"
					@set-welcome="onSetWelcome"
					@move-to-new-tab="onMoveToNewTab"
					@reorder-tab="layout.reorderTab"
					@configure-command="onConfigureCommand"
				/>
				</div>
				<!-- The panes, and beside them the files panel (#836): docked, it narrows every pane
				     of the tab; floating or as a sheet, it covers them and resizes nothing. -->
				<div
					ref="terminalBody"
					class="terminal-body"
					:inert="compactPanelsOpen"
					:class="{ 'terminal-body--files-left': filesPanelSide === 'left' }"
				>
				<div class="pane-area" data-focus-zone="pane" :inert="filesFillsTab">
					<div
						v-for="(tab, idx) in layout.tabs.value"
						:key="tab.id"
						v-show="idx === layout.activeTabIndex.value"
						class="pane-tab-container"
					>
						<PaneLayout
							v-if="layout.layouts.value[tab.id]"
							:node="layout.layouts.value[tab.id]!"
							:host-id="channelsStore.activeHostId"
							:tab-id="tab.id"
							:has-multiple-panes="tabHasMultiplePanes(tab.id)"
							:active-pane-id="activePaneOf(tab.id)"
							:mark-active="tabHasSeveralTerminals(tab.id)"
							@split="(channelId, direction) => onSplit(channelId, direction, tab.id)"
							@close-pane="onClosePane"
							@detach-pane="onDetachPane"
							@update-ratio="layout.updateRatio"
							@channel-spawned="onChannelSpawned"
							@fill-vacant="onFillVacant"
							@new-terminal-vacant="onNewTerminalVacant"
							@rearrange-vacant="onRearrangeVacant"
							@add-host="onAddHostFromPane"
							@drop-pane="onDropPane"
							@focus-pane="onFocusPane"
							@configure-command="onConfigureCommand"
							@search-all-panes="onSearchAllPanes"
							@find-next-all="onFindNextAll"
							@find-previous-all="onFindPreviousAll"
						/>
					</div>
					<div v-if="layout.tabs.value.length === 0" class="pane-empty app-card surface-card">
						<!-- Selecting a host does not connect it: its first terminal does. -->
						<template v-if="activeHostLabel !== null">
							<AppButton kind="main" size="large" class="pane-empty-action" @click="onAddTab">
								{{ copy(appMessages.openTerminalOn, { host: activeHostLabel }) }}
							</AppButton>
							<span class="pane-empty-hint">{{ copy(appMessages.selectHostChannel) }}</span>
						</template>
						<template v-else>{{ copy(appMessages.selectChannelOrOpen) }}</template>
					</div>
				</div>
				<template v-if="filesPanelShown">
					<!-- Maximized, the panel covers the panes; this keeps the room it took, so that no
					     terminal is resized by it (#1208): its own and its resize handle's. -->
					<div
						v-if="filesFillsTab && filesForm === 'docked'"
						class="files-dock-spacer"
						:style="{ width: `${filesPanelWidth + FILES_HANDLE_WIDTH}px` }"
					/>
					<div
						v-else-if="filesForm === 'docked'"
						class="files-resize-handle"
						role="separator"
						aria-orientation="vertical"
						:aria-label="copy(appMessages.resizeFilesPanel)"
						tabindex="0"
						:aria-valuenow="filesPanelWidth"
						:aria-valuemin="TRANSFER_PANEL_WIDTH_MIN"
						:aria-valuemax="filesPanelDragMax"
						@mousedown="filesPanelResize.onMouseDown"
						@dblclick="onFilesWidthReset"
						@keydown="onFilesWidthKey"
					/>
					<FilesPanel
						:data-keeps-keyboard="filesForm === 'sheet' ? '' : undefined"
						:form="filesFillsTab ? 'sheet' : filesForm"
						:side="filesPanelSide"
						:width="filesPanelWidth"
						:over="filesForm === 'overlay' && !filesFillsTab ? filesFloatOver : null"
						:attached-on-screen="filesAttachedOnScreen"
						:maximized="filesFillsTab"
						@close="closeFilesPanel"
						@toggle-maximize="toggleFilesMaximized"
						@show-terminal="showFilesTerminal"
					/>
				</template>
				</div>
			</div>
			<!-- The keys of the rail, the list or the tab bar while the keyboard is in one of
			     them: under the rail and the list, never over a terminal (#639). -->
			<KeyHintStrip v-if="sidePanels.railDocked.value" class="zone-key-hints surface-ground" :resolve="windowKeyHints" />
			<!-- Over all the rest while the panels float in a compact window: a press closes them. -->
			<button
				v-if="compactPanelsOpen"
				type="button"
				class="panels-veil"
				tabindex="-1"
				:aria-label="copy(appMessages.hidePanels)"
				@mousedown.prevent
				@click="closePanelsFloat('back')"
			></button>
			</div>
		</template>
	</div>
</template>

<script setup lang="ts">
import type { Host, HostRailBadgeSize, LayoutConfig } from '@lasterm/shared';
import {
	DEFAULT_CHANNEL_NAME,
	DEFAULT_LAYOUT_CONFIG,
	DEFAULT_TRANSFER_PANEL_WIDTH,
	generateId,
	hostRailWidth,
	isHostRailBadgeSize,
	isHostRailColumns,
	isTransferPanelWidth,
	parseJumpSpec,
	TRANSFER_PANEL_WIDTH_MIN,
} from '@lasterm/shared';
import { computed, nextTick, onMounted, onUnmounted, provide, ref, toRef, watch } from 'vue';
import AgentBinaryVerify from './components/AgentBinaryVerify.vue';
import AgentDeployFailed from './components/AgentDeployFailed.vue';
import AppButton from './components/AppButton.vue';
import AppIcon from './components/AppIcon.vue';
import AuthPromptDialog from './components/AuthPromptDialog.vue';
import BatchImportModal from './components/BatchImportModal.vue';
import ChannelSidebar from './components/ChannelSidebar.vue';
import CloseModal from './components/CloseModal.vue';
import DeviceDisconnectedDialog from './components/DeviceDisconnectedDialog.vue';
import HubExitedModal from './components/HubExitedModal.vue';
import UpdateDialog from './components/UpdateDialog.vue';
import HubUpdateBanner from './components/HubUpdateBanner.vue';
import CommandPalette from './components/CommandPalette.vue';
import KeyHintStrip from './components/KeyHintStrip.vue';
import ShortcutsOverlay from './components/ShortcutsOverlay.vue';
import ConfigureCommandDialog from './components/ConfigureCommandDialog.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import DeleteHostModal from './components/DeleteHostModal.vue';
import DialogFrame from './components/DialogFrame.vue';
import FilesPanel from './components/files/FilesPanel.vue';
import GroupActionDialog from './components/GroupActionDialog.vue';
import GroupContextMenu from './components/GroupContextMenu.vue';
import { stopAgentWithConsent } from './utils/stop-agent.js';
import HostContextMenu from './components/HostContextMenu.vue';
import SshPortsDialog from './components/SshPortsDialog.vue';
import HostKeyWarning from './components/HostKeyWarning.vue';
import HostModal from './components/HostModal.vue';
import HostRail from './components/HostRail.vue';
import PairingCodeGenerator from './components/PairingCodeGenerator.vue';
import PairingScreen from './components/PairingScreen.vue';
import PaneLayout from './components/PaneLayout.vue';
import RailContextMenu from './components/RailContextMenu.vue';
import RecordingsModal from './components/RecordingsModal.vue';
import { useRecordingsStore } from './stores/recordings.js';
import SidebarContextMenu from './components/SidebarContextMenu.vue';
import SettingsPanel from './components/settings/SettingsPanel.vue';
import TabBar from './components/TabBar.vue';
import TitleBar from './components/TitleBar.vue';
import ToastContainer from './components/ToastContainer.vue';
import WriteRequestDialog from './components/WriteRequestDialog.vue';
import {
	shouldUseTransparentBackground,
	useActiveWallpaper,
} from './composables/useActiveWallpaper.js';
import { useAutoSwitch } from './composables/useAutoSwitch.js';
import { giveLostKeyboardBack, setWindowPlace, useModalFocus } from './composables/useModalFocus.js';
import { usePairingTheme } from './composables/usePairingTheme.js';
import { useCommandPalette } from './composables/useCommandPalette.js';
import { useHostRailResize } from './composables/useHostRailResize.js';
import { useHubUpdate } from './composables/useHubUpdate.js';
import type { DropZone } from './composables/useLayout.js';
import {
	collectTerminalChannelIds,
	countPanes,
	hostToBringIntoView,
	newTabOpens,
	purgeDeadTabs,
	purgeOrphanedTabs,
	useLayout,
} from './composables/useLayout.js';
import {
	CHANNELS_ON_SCREEN_KEY,
	channelsOnScreen,
	DISPLAYED_CHANNELS_KEY,
	displayedChannelIds,
} from './composables/displayedChannels.js';
import { MULTI_PANE_SEARCH_KEY, useMultiPaneSearch } from './composables/useMultiPaneSearch.js';
import { usePaneBox } from './composables/usePaneBox.js';
import { findFirstLeafPaneId, isAutomaticallyClosable, MAX_PANE_COUNT, type PaneNode } from './composables/usePaneTree.js';
import { useResizable } from './composables/useResizable.js';
import { useSidePanels } from './composables/useSidePanels.js';
import { useKeyboardFocus } from './composables/useKeyboardFocus.js';
import { compactListWidth, wideListWidth } from './utils/side-panels.js';
import { useShortcutsOverlay } from './composables/useShortcutsOverlay.js';
import { useTabTitle } from './composables/useTabTitle.js';
import {
	isTauriRuntime,
	usePlatformInfo,
	useWindowEffects,
	WINDOW_BACKGROUND_RESTART_EVENT,
	type WindowBackgroundRestartDetail,
} from './composables/useWindowEffects.js';
import { useWindowTitle } from './composables/useWindowTitle.js';
import { appMessages } from './i18n/app-messages.js';
import { formatCount, isSingular, message, type LocalizedMessage } from './i18n/messages.js';
import { confirmationMessages } from './i18n/confirmation-messages.js';
import { runtimeErrorMessages } from './i18n/runtime-error-messages.js';
import { terminalMessages } from './i18n/terminal-messages.js';
import { windowEffectMessages, windowMessages } from './i18n/window-messages.js';
import { useServiceWorker } from './pwa/service-worker.js';
import { useAgentVerifyStore } from './stores/agent-verify.js';
import { useAuthPromptStore } from './stores/auth-prompt.js';
import { useAuthStore } from './stores/auth.js';
import { useChannelsStore } from './stores/channels.js';
import { useConfigStore } from './stores/config.js';
import { useDisplayLanguageStore } from './stores/display-language.js';
import { useDownloadsStore } from './stores/downloads.js';
import { useFilesPanelStore } from './stores/files-panel.js';
import { useHostVerifyStore } from './stores/host-verify.js';
import { useKeybindingsStore } from './stores/keybindings.js';
import { useNotificationStore } from './stores/notifications.js';
import { useHostsStore } from './stores/hosts.js';
import { useProfilesStore } from './stores/profiles.js';
import { useSessionStore } from './stores/session.js';
import { useDesktopUpdatesStore } from './stores/desktopUpdates.js';
import { useSettingsStore } from './stores/settings.js';
import { useThemeStore } from './stores/theme.js';
import { useToastStore } from './stores/toast.js';
import { useTransfersStore } from './stores/transfers.js';
import { useWriteLockStore } from './stores/writelock.js';
import { loadDesktopVersion } from './utils/desktop-version.js';
import { endedPrefs, endedToDelete } from './utils/exit-action.js';
import {
	closeConnectionWithConsent,
	type HostConnectionAction,
	type HostConnectionQuestion,
	hostConnectionFailure,
} from './utils/host-connection.js';
import { hubUnreachable, whyRefused } from './utils/hub-answer.js';
import { runtimeErrorText } from './utils/runtime-error.js';
import {
	createFolderOpener,
	folderRequestsAvailable,
	hasOpenFolderRequests,
	listenOpenFolderRequested,
	takeOpenFolderRequests,
} from './utils/desktop-open-folder.js';
import { createExplorerProfilePublisher } from './utils/desktop-explorer-menu.js';
import { isWindowsDesktop } from './utils/tauri-runtime.js';
import { hubBaseUrl, initAssetAccess, initHubPort } from './utils/hub-url.js';
import { WALLPAPER_FADE_MS } from './composables/useWallpaper.js';
import { hubFetch } from './utils/hub-fetch.js';
import { type ReplaceAgentResponse, replaceAgentQuestion, replaceAgentWithConsent } from './utils/replace-agent.js';
import {
	type AppActionId,
	isDefaultShortcut,
	keyboardPlaceOf,
	matchingShortcuts,
	type PaneDirection,
	paneMoveOf,
	readShortcutsFrom,
	runsInModalDialog,
	shortcutLabel,
	tabNumberOf,
} from './utils/app-shortcuts.js';
import {
	recordShortcutKey,
	routeSettingsShortcut,
	ShortcutPresses,
} from './utils/shortcut-presses.js';
import { DOCKED_PANES_MIN_WIDTH, filesPanelForm, filesPanelMaxWidth } from './utils/files-panel.js';
import {
	type FilesPart,
	type FocusZone,
	filesPartAfter,
	focusZoneOf,
	focusZoneOrder,
	zoneAfter,
} from './utils/focus-zones.js';
import { firstTabbable, isFocusable, isRendered, isTabbable, tabbables, topModalDialog } from './utils/focusable.js';
import { windowKeyHints } from './utils/key-hints.js';
import { windowDisconnected } from './utils/window-disconnected.js';
import { type PaneLeaf, paneInDirection, paneLeaves, resizeTowards } from './utils/pane-geometry.js';
import { type TabSwitch, tabToSwitchTo } from './utils/tab-switch.js';

const authStore = useAuthStore();
const sessionStore = useSessionStore();
const configStore = useConfigStore();
const keybindingsStore = useKeybindingsStore();
const shortcutPresses = new ShortcutPresses();
readShortcutsFrom(() => keybindingsStore.snapshot?.overrides ?? null);
const toastStore = useToastStore();
const language = useDisplayLanguageStore();
const copy = (key: LocalizedMessage, parameters?: Readonly<Record<string, string | number>>) =>
	message(language.locale, key, parameters);

// A browser tab that outlived a hub upgrade finds out on its next connection (#560).
const hubUpdate = useHubUpdate();
const stopHubUpdate = hubUpdate.start(() => sessionStore.connected);
// The installable PWA's worker, where the browser allows one; its next version
// is announced through the same watcher (#561).
void useServiceWorker().register(hubUpdate.signalUpdate);

// ─── Resizable panels ────────────────────────────────────────────────────────

function saveLayout(values: Partial<LayoutConfig>): void {
	if (authStore.token === null) return;
	void configStore.saveUiSettings('layout', values);
}

// The host rail keeps its columns and its badge size, both global; its width
// follows from them (#623).
const railBadgeSize = computed<HostRailBadgeSize>(() => {
	const size = configStore.uiConfig.layout?.hostRailBadgeSize;
	return isHostRailBadgeSize(size) ? size : DEFAULT_LAYOUT_CONFIG.hostRailBadgeSize;
});
const railColumns = computed(() => {
	const columns = configStore.uiConfig.layout?.hostRailColumns;
	return isHostRailColumns(columns) ? columns : DEFAULT_LAYOUT_CONFIG.hostRailColumns;
});
/** In a compact window the rail is one column of badges a finger can press, whatever is set. */
const COMPACT_RAIL_WIDTH = hostRailWidth(1, 'large');
const railResize = useHostRailResize({
	columns: railColumns,
	badgeSize: railBadgeSize,
	onColumnsChange: (columns) => saveLayout({ hostRailColumns: columns }),
});

const sidebarResize = useResizable({
	initialWidth: 200,
	minWidth: 140,
	maxWidth: 400,
	drawnWidth: () => listWidth.value,
	collapseThreshold: 80,
	onCollapse: () => onFoldList(true, null),
	onResizeEnd: (width) => saveLayout({ sidebarWidth: width }),
});

// The window's width, which the form of the side panels and of the files panel depends on.
const windowWidth = ref(typeof window === 'undefined' ? 1024 : window.innerWidth);
function onWindowResize(): void {
	windowWidth.value = window.innerWidth;
}

/** `sidebar_width = 0`, from when the list was folded for every device: this browser's default. */
const listFoldedByConfig = ref(false);
const sidePanels = useSidePanels({ windowWidth, foldedByDefault: listFoldedByConfig });
const compactWindow = sidePanels.compact;
const panelsFloat = sidePanels.floating;
const compactPanelsOpen = computed(() => panelsFloat.value === 'both');
const listWidth = computed(() =>
	compactWindow.value
		? compactListWidth(windowWidth.value, COMPACT_RAIL_WIDTH)
		: wideListWidth(sidebarResize.width.value, windowWidth.value, railResize.width.value),
);

// An edge that goes while it is dragged takes its drag with it.
watch(
	[sidePanels.railDocked, sidePanels.listDocked],
	([rail, list]) => {
		if (!rail) railResize.cancel();
		if (!list) sidebarResize.cancel();
	},
	{ flush: 'sync' },
);

// Apply the persisted sidebar width once the config loads (after auth).
watch(
	() => configStore.uiConfig.layout,
	(layout) => {
		if (!layout) return;
		const sw = layout.sidebarWidth;
		if (sw === 0) {
			listFoldedByConfig.value = true;
		} else if (sw > 0) {
			sidebarResize.width.value = sw;
		}
	},
	{ once: true },
);

const layoutStyle = computed(() => {
	const railWidth = compactWindow.value ? COMPACT_RAIL_WIDTH : railResize.width.value;
	return {
		// The columns, which only docked panels take.
		'--rail-w': `${sidePanels.railDocked.value ? railWidth : 0}px`,
		'--sidebar-w': `${sidePanels.listDocked.value ? listWidth.value : 0}px`,
		// Where what floats is placed.
		'--float-rail-w': `${railWidth}px`,
		'--float-list-w': `${listWidth.value}px`,
	};
});
const hostsStore = useHostsStore();
const channelsStore = useChannelsStore();
const themeStore = useThemeStore();
const writeLockStore = useWriteLockStore();

const autoSwitch = useAutoSwitch();
const layout = useLayout();
// The spawns the page before this one owed are kept for the panes that show
// them; one whose id the saved layout no longer holds has none, and goes (#992).
// A layout that could not be read says nothing of them: they stay.
/** Every terminal a tab's panes show. */
function tabChannelIds(tabId: string): string[] {
	const root = layout.layouts.value[tabId];
	return root === null || root === undefined ? [] : collectTerminalChannelIds(root);
}

if (layout.loadedSavedLayout) {
	channelsStore.forgetPendingSpawnsNotIn(
		new Set(
			layout.tabs.value.map((tab) => layout.layouts.value[tab.id]).flatMap((root) =>
				root === null || root === undefined ? [] : collectTerminalChannelIds(root),
			),
		),
	);
}

/**
 * The tabs the bar shows, by id, or null when it shows them all.
 *
 * The same answer the layout gives itself when it closes "the others", so the
 * bar and those gestures always mean the same set.
 */
const tabsInView = computed(() => layout.tabsInView());
const {
	wallpaperStyle: windowWallpaperStyle,
	dimStyle: windowWallpaperDimStyle,
	backgroundMode: windowBackgroundMode,
	displayedEffectState: windowDisplayedEffectState,
} = useActiveWallpaper({
	activeTab: layout.activeTab,
	getActiveChannelId: layout.getActiveChannelId,
	channelHostMap: toRef(channelsStore, 'channelHostMap'),
});
const windowPlatformInfo = usePlatformInfo();
useWindowEffects({
	displayedEffectState: windowDisplayedEffectState,
	platformInfo: windowPlatformInfo,
});
const windowUsesTransparentBackground = computed(() =>
	shouldUseTransparentBackground(windowBackgroundMode.value, isTauriRuntime()),
);
/**
 * The layers' fade, from the constant `useWallpaper` times its releases by: a
 * replaced wallpaper's blob is released only once the layer fading it out has
 * gone (#194), so the two must not drift apart.
 */
const wallpaperFade = {
	transitionProperty: 'opacity',
	transitionDuration: `${WALLPAPER_FADE_MS}ms`,
	transitionTimingFunction: 'ease',
};
const windowWallpaperLayerKey = computed(() => {
	const style = windowWallpaperStyle.value;
	if (!style) return 'none';
	return [
		style.backgroundImage ?? '',
		style.filter ?? '',
		windowWallpaperDimStyle.value?.background ?? '',
	]
		.map(String)
		.join('|');
});
const multiPaneSearch = useMultiPaneSearch();
provide(MULTI_PANE_SEARCH_KEY, multiPaneSearch);
provide(
	DISPLAYED_CHANNELS_KEY,
	computed(() => displayedChannelIds(layout.layouts.value)),
);
const shownChannels = computed(() =>
	channelsOnScreen(layout.layouts.value, layout.activeTab.value?.id ?? null),
);
provide(CHANNELS_ON_SCREEN_KEY, shownChannels);

// ─── The files panel (#836) ──────────────────────────────────────────────────

const filesPanel = useFilesPanelStore();
/**
 * On a terminal this window reads, the panel shows as its reader chose there, following the
 * writer's by default (#838).
 */
const filesPanelShown = computed(() => filesPanel.shown);
const filesPanelSide = computed<'left' | 'right'>(() =>
	configStore.uiConfig.transfer?.panelSide === 'left' ? 'left' : 'right',
);

// The terminal area's width, which the panel's form depends on.
const terminalBody = ref<HTMLElement | null>(null);
const terminalBodyWidth = ref(0);
watch(terminalBody, (el, _before, onCleanup) => {
	if (el === null || typeof ResizeObserver === 'undefined') return;
	terminalBodyWidth.value = el.clientWidth;
	const observer = new ResizeObserver(() => {
		terminalBodyWidth.value = el.clientWidth;
	});
	observer.observe(el);
	onCleanup(() => observer.disconnect());
});

/**
 * The widest the panel can be: half of the area the panes and the panel share (#1208). A saved
 * `[layout] transfer_panel_width` over it shows clamped, and comes back with the room.
 */
const filesPanelMax = computed(() => filesPanelMaxWidth(terminalBodyWidth.value));

/** The gap between the panes and the docked panel, which the handle fills. */
const FILES_HANDLE_WIDTH = 4;
/** The widest its handle makes it: past what the panes keep, it would float and have no handle. */
const filesPanelDragMax = computed(() =>
	Math.max(
		TRANSFER_PANEL_WIDTH_MIN,
		Math.min(
			filesPanelMax.value,
			terminalBodyWidth.value - DOCKED_PANES_MIN_WIDTH - FILES_HANDLE_WIDTH,
		),
	),
);
const filesPanelResize = useResizable({
	initialWidth: DEFAULT_TRANSFER_PANEL_WIDTH,
	minWidth: TRANSFER_PANEL_WIDTH_MIN,
	maxWidth: () => filesPanelDragMax.value,
	// Its edge faces the panes: dragging it towards them widens it.
	grows: () => (filesPanelSide.value === 'right' ? -1 : 1),
	onResizeEnd: (width) => saveLayout({ transferPanelWidth: width }),
});

/** The width it shows: the one dragged or saved, within what the window allows. */
const filesPanelWidth = computed(() => Math.min(filesPanelResize.width.value, filesPanelMax.value));

// `[layout] transfer_panel_width`, as it loads and as another window sets it.
watch(
	() => configStore.uiConfig.layout?.transferPanelWidth,
	(width) => {
		if (isTransferPanelWidth(width)) filesPanelResize.width.value = width;
	},
	{ immediate: true },
);

/** The width handle, from the keyboard: the arrows move its edge, as a drag would. */
function onFilesWidthKey(event: KeyboardEvent): void {
	const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
	if (step === 0) return;
	event.preventDefault();
	const grows = filesPanelSide.value === 'right' ? -1 : 1;
	const width = Math.min(
		filesPanelDragMax.value,
		Math.max(TRANSFER_PANEL_WIDTH_MIN, filesPanelWidth.value + step * grows),
	);
	filesPanelResize.width.value = width;
	saveLayout({ transferPanelWidth: width });
}

function onFilesWidthReset(): void {
	filesPanelResize.reset();
	saveLayout({ transferPanelWidth: DEFAULT_TRANSFER_PANEL_WIDTH });
}

/**
 * The terminal whose pane has the focus in the tab shown, which the panel attaches to: the
 * tab's active pane, else its first terminal; none for an empty pane, or without a tab.
 */
const focusedTerminal = computed<string | null>(() => {
	const tab = layout.activeTab.value;
	const root = tab === null ? undefined : layout.layouts.value[tab.id];
	if (tab === null || root === null || root === undefined) return null;
	const leaves = paneLeaves(root);
	const activeId = layout.activePaneIds.value[tab.id] ?? findFirstLeafPaneId(root);
	const leaf = leaves.find((candidate) => candidate.id === activeId) ?? leaves[0];
	return leaf?.node.type === 'terminal' ? leaf.node.channelId : null;
});
/** The pane of the focused terminal: where a picker's confirmation shows. */
const focusedPaneId = computed<string | null>(() => {
	const tab = layout.activeTab.value;
	const root = tab === null ? undefined : layout.layouts.value[tab.id];
	if (tab === null || root === null || root === undefined) return null;
	const leaves = paneLeaves(root);
	const activeId = layout.activePaneIds.value[tab.id] ?? findFirstLeafPaneId(root);
	const leaf = leaves.find((candidate) => candidate.id === activeId) ?? leaves[0];
	return leaf?.node.type === 'terminal' ? leaf.node.paneId : null;
});
watch(focusedTerminal, (channelId) => filesPanel.setFocused(channelId), { immediate: true });
// The terminal of the active pane becomes the selected one (#1379): the sidebar and the activity
// and bell marks read the selection, which an empty pane leaves as it was. After a selection has opened its tab, so that the pane it left does not take it back.
watch(
	focusedTerminal,
	(channelId) => {
		if (channelId !== null) channelsStore.selectChannel(channelId);
	},
	{ flush: 'post' },
);
const transfers = useTransfersStore();
const downloads = useDownloadsStore();
watch(
	() => displayedChannelIds(layout.layouts.value),
	(ids) => {
		filesPanel.setChannelsInTabs(new Set(ids));
		// Closing a pane or a tab stops none of its transfers: a toast says so (#837, #840).
		transfers.noteChannelsInTabs(new Set(ids));
		downloads.noteChannelsInTabs(new Set(ids));
	},
	{ immediate: true },
);
// The uploads of the terminals shown, once the hub can be asked: a reload's, the writer's.
watch(
	() => sessionStore.authenticated,
	(ready) => {
		if (ready) transfers.readShownChannels();
	},
	{ immediate: true },
);

/**
 * Files dragged into the window open the panel on the focused terminal (`[transfer]
 * open_on_drag`), so that its folders are there to drop on.
 */
let stopTransferGuards: (() => void) | null = null;
let stopFollowingDownloads: (() => void) | null = null;

function onWindowDragEnter(event: DragEvent): void {
	if (!event.dataTransfer?.types.includes('Files')) return;
	const channelId = focusedTerminal.value;
	if (filesPanel.shown || channelId === null) return;
	if (configStore.uiConfig.transfer?.openOnDrag === false) return;
	// A terminal this window only reads takes no drop: a drag there leaves its reader's choice
	// of panel (#838) as it was.
	const holder = writeLockStore.locks.get(channelId)?.holder ?? null;
	if (holder !== null && !writeLockStore.isWriter(channelId)) return;
	filesPanel.openFor(null);
}

/** The terminal the panel shows is in the tab shown; pinned elsewhere, it offers to show it. */
const filesAttachedOnScreen = computed(() => {
	const channelId = filesPanel.attachedChannelId;
	return (
		channelId !== null &&
		channelsOnScreen(layout.layouts.value, layout.activeTab.value?.id ?? null).has(channelId)
	);
});

// An entry point named a terminal whose pane is not the focused one: its pane takes the focus,
// which attaches the panel to it.
watch(
	() => filesPanel.paneRequest,
	(request) => {
		const tab = layout.activeTab.value;
		const root = tab === null ? undefined : layout.layouts.value[tab.id];
		if (request === null || tab === null || root === null || root === undefined) return;
		const leaf = paneLeaves(root).find(
			(candidate) =>
				candidate.node.type === 'terminal' && candidate.node.channelId === request.channelId,
		);
		if (leaf !== undefined) layout.setActivePaneId(tab.id, leaf.id);
	},
);

/**
 * Docked, floating or a sheet. The window's own panel docks, narrowing every pane of the tab, so
 * the terminals this window writes there get their new size (#831); the writer's panel a reader
 * only follows floats over that terminal's pane, and resizes nothing (#838).
 */
const filesForm = computed(() =>
	filesPanelForm({
		windowWidth: windowWidth.value,
		areaWidth: terminalBodyWidth.value,
		panelWidth: filesPanelWidth.value + FILES_HANDLE_WIDTH,
		follows: filesPanel.followsWriter,
	}),
);

/**
 * The panel fills the tab over the panes (#1208): per window, never saved, and not kept once the
 * panel closes. The panes keep their size and run on behind it; a sheet already fills the tab.
 */
const filesMaximized = ref(false);
const filesFillsTab = computed(
	() => filesPanelShown.value && filesMaximized.value && filesForm.value !== 'sheet',
);
watch([filesPanelShown, filesForm], ([shown, form]) => {
	if (!shown || form === 'sheet') filesMaximized.value = false;
});

function toggleFilesMaximized(): void {
	filesMaximized.value = !filesMaximized.value;
}

/** The pane of the terminal the panel is attached to, in the tab shown, when it follows the writer's. */
const filesFollowedPaneId = computed<string | null>(() => {
	const channelId = filesPanel.attachedChannelId;
	const tab = layout.activeTab.value;
	const root = tab === null ? undefined : layout.layouts.value[tab.id];
	if (!filesPanel.followsWriter || channelId === null || root === null || root === undefined) {
		return null;
	}
	const leaf = paneLeaves(root).find(
		(candidate) => candidate.node.type === 'terminal' && candidate.node.channelId === channelId,
	);
	return leaf?.id ?? null;
});
/** Where the writer's panel a reader follows floats: over that pane, below its header. */
const filesFloatOver = usePaneBox(
	terminalBody,
	() => filesFollowedPaneId.value,
	() => [layout.layouts.value, layout.activeTab.value?.id],
);

/** Whether the keyboard is in the files panel. */
function keyboardInFilesPanel(): boolean {
	return focusZoneOf(document.activeElement) === 'files';
}

/**
 * The Files Panel shortcut opens on the focused terminal with the keyboard in it; open, the
 * keyboard goes into it; with the keyboard in it already, it closes, back to the pane.
 */
function toggleFilesPanel(): void {
	if (filesPanel.shown && keyboardInFilesPanel()) closeFilesPanel();
	else filesPanel.openFor(null, { keyboard: true });
}

/** Close the panel; the keyboard, if it was in it, goes back to the pane. */
function closeFilesPanel(): void {
	const inside = keyboardInFilesPanel();
	filesPanel.close();
	if (inside) void nextTick(focusActivePane);
}

/** "Show terminal", on a panel pinned to a terminal of another tab: that tab comes to the front. */
function showFilesTerminal(): void {
	const channelId = filesPanel.attachedChannelId;
	const tabId = channelId === null ? null : layout.findTabForChannel(channelId);
	const index = layout.tabs.value.findIndex((tab) => tab.id === tabId);
	if (index !== -1) layout.setActiveTab(index);
}

// An entry point asked for the keyboard in the panel: once it is drawn, its Files part takes it.
watch(
	() => filesPanel.keyboardRequests,
	() => void nextTick(() => filesZoneEntry(1)?.focus()),
);

const commandPalette = useCommandPalette();
const shortcutsOverlay = useShortcutsOverlay();
const profilesStore = useProfilesStore();
// In the settings store, so that a panel can open Settings at a place of its own (#835).
const showSettings = toRef(useSettingsStore(), 'panelOpen');

// The desktop's update state (#1214), followed from the start.
const desktopUpdates = useDesktopUpdatesStore();
const desktopVersion = ref<string | undefined>(undefined);
const desktopCloseAttempt = ref<number | null>(null);
const desktopCloseRemember = ref(false);
const showConfigureDialog = ref(false);
const configureChannelId = ref<string | null>(null);
const showHostModal = ref(false);
const editingHost = ref<Host | null>(null);
const deleteHostId = ref<string | null>(null);
const showBatchImport = ref(false);

const showPairingGenerator = ref(false);
const pairingGenerator = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown: onPairingGeneratorKeydown } = useModalFocus({
	open: () => showPairingGenerator.value,
	root: computed(() => pairingGenerator.value?.card ?? null),
	close: () => {
		showPairingGenerator.value = false;
	},
});
let desktopCloseUnlisten: (() => void) | null = null;
let hubExitUnlisten: (() => void) | null = null;
/** Set once the desktop reports that its hub died (#143). */
const hubExitCode = ref<number | null | undefined>(undefined);
let desktopCloseExpiryUnlisten: (() => void) | null = null;
const authPromptStore = useAuthPromptStore();
const hostVerifyStore = useHostVerifyStore();
const agentVerifyStore = useAgentVerifyStore();

watch(
	() => authStore.clientId,
	(clientId) => {
		void syncShutdownCallerClientId(clientId);
	},
	{ immediate: true },
);

// Sync auto-switch composable with server appearance config (SC-14)
// This ensures OS dark/light preference is respected at boot, not just when Settings is open.
// IMPORTANT: Set theme names BEFORE enabled — the enabled watcher is flush:sync
// and calls start() immediately, which reads darkThemeName/lightThemeName.
watch(
	() => themeStore.appearance,
	(cfg) => {
		autoSwitch.darkThemeName.value = cfg.autoSwitch.darkTheme;
		autoSwitch.lightThemeName.value = cfg.autoSwitch.lightTheme;
		autoSwitch.enabled.value = cfg.autoSwitch.enabled;
		// Switching it on applies its pick; staying on did not, so a dark or light
		// theme changed in another window — or the colours of the one in use —
		// waited for the OS to change its mind. A no-op when it is off.
		autoSwitch.applyCurrentPreference();
	},
	{ immediate: true },
);

// Wire up palette external actions (add-host, settings, ssh-import, toggle-sidebar, pairing-code),
// and the rows of the actions a shortcut runs, so a row and its chord do the same (#631).
commandPalette.onExternalAction.value = (actionId: string) => {
	switch (actionId) {
		case 'action:new-channel':
			runAppAction('tab.new');
			break;
		case 'action:close-pane':
			runAppAction('pane.close');
			break;
		// No chord closes the whole tab any more (Ctrl+Shift+W closes a pane, #637): the
		// palette's row still does, as the tab's × does.
		case 'action:close-tab':
			if (layout.activeTab.value !== null) onCloseTab(layout.activeTabIndex.value);
			break;
		case 'action:split-right':
			runAppAction('pane.splitRight');
			break;
		case 'action:split-down':
			runAppAction('pane.splitDown');
			break;
		case 'action:add-host':
			editingHost.value = null;
			showHostModal.value = true;
			break;
		case 'action:settings':
			showSettings.value = true;
			break;
		case 'action:ssh-import':
			showBatchImport.value = true;
			break;
		case 'action:toggle-sidebar':
			runAppAction('panels.toggle');
			break;
		case 'action:pairing-code':
			showPairingGenerator.value = true;
			break;
		case 'action:keyboard-shortcuts':
			shortcutsOverlay.open();
			break;
		// "Files: Show panel": on the focused terminal, with the keyboard in it (#836).
		case 'action:files-show':
			closePanelsFloat('leave');
			filesPanel.openFor(null, { keyboard: true });
			break;
		// "Files: Upload to this terminal's directory…": the picker, without a drag (#837).
		case 'action:files-upload':
			if (focusedTerminal.value !== null) {
				void transfers.pickAndUpload('files', {
					channelId: focusedTerminal.value,
					paneId: focusedPaneId.value,
					dir: null,
					place: 'pane',
				});
			}
			break;
		default:
			console.warn('[CommandPalette] unhandled external action:', actionId);
	}
};
// Enter on a host in the palette: a new tab with a terminal on it (#625). With
// the bar showing one host's tabs, that host comes into view with it.
// A terminal chosen in the palette is shown as one chosen in the sidebar is.
commandPalette.onShowChannel.value = (channelId: string) => {
	closePanelsFloat('leave');
	onOpenChannelFromList(channelId);
};
commandPalette.onSpawnProfile.value = () => closePanelsFloat('leave');
commandPalette.onOpenHost.value = (hostId: string) => {
	closePanelsFloat('leave');
	const tabId = openPendingTab(hostId);
	if (configStore.uiConfig.tabs?.scope === 'perHost') bringIntoViewWithTab(hostId, tabId);
};
/**
 * The host and stable id of the tab bringing it into view, until the selected-host
 * watcher reads them for that selection: its welcome tab opens behind (#1239).
 */
let hostComingWithTab: { hostId: string; tabId: string } | null = null;
/** Bring into view the host of the terminal the tab in front just took. */
function bringIntoViewWithTab(hostId: string, tabId: string): void {
	hostComingWithTab = { hostId, tabId };
	hostsStore.selectHost(hostId);
}
/** How many times a host was selected: what tells a selection's run it is still the last. */
let hostSelections = 0;
const hostContextMenu = ref<{
	hostId: string;
	x: number;
	y: number;
} | null>(null);
const sshPortsHostId = ref<string | null>(null);
const sshPortsHost = computed(() => hostsStore.hosts.find(
	(host) => host.id === sshPortsHostId.value && host.type === 'ssh',
));

// An acknowledged close attempt waits while covered, up to the native presentation expiry.
const closeDialogObscured = computed(() =>
	authPromptStore.currentPrompt !== null ||
	hostVerifyStore.currentPrompt !== null ||
	agentVerifyStore.currentPrompt !== null ||
	agentVerifyStore.deployError !== null ||
	hubExitCode.value !== undefined,
);

const sshPortsConnectionAction = computed(() => {
	const status = hostsStore.getHostStatus(sshPortsHostId.value ?? '');
	return status === 'offline' || status === 'disconnected' ? 'Connect' : 'Reconnect';
});
const sshPortsJumpUnavailable = computed(() => {
	const jumpId = sshPortsHost.value?.sshProxyHostId?.trim();
	if (jumpId) {
		const bastion = hostsStore.hosts.find((host) => host.id === jumpId);
		return bastion?.type !== 'ssh' || !bastion.sshHost || bastion.sshAuth === undefined;
	}
	const spec = sshPortsHost.value?.sshProxySpec?.trim();
	return Boolean(spec && parseJumpSpec(spec).kind !== 'spec');
});
watch(sshPortsHost, (host) => {
	if (host === undefined && sshPortsHostId.value !== null) closeSshPorts();
});
const groupContextMenu = ref<{
	groupId: string;
	groupName: string;
	x: number;
	y: number;
} | null>(null);
/** A menu closes when the group it was opened for goes. */
watch(() => {
	const id = groupContextMenu.value?.groupId;
	return id !== undefined && !hostsStore.hostGroups.some((group) => group.id === id);
}, (gone) => {
	if (gone) groupContextMenu.value = null;
});
const railContextMenu = ref<{ x: number; y: number } | null>(null);
const showRecordings = ref(false);
const recordingsStore = useRecordingsStore();
// Create host-group dialog
const createGroupDialogVisible = ref(false);
// ID of the group being renamed/deleted
const renameGroupId = ref<string | null>(null);
const renameGroupCurrentName = ref<string>('');
const deleteGroupId = ref<string | null>(null);
const deleteGroupCurrentName = ref<string>('');
// Why the hub refused the open host-group dialog's confirm (#734): the dialog
// stays open and says it. One at a time is open; opening one clears it.
const hostGroupDialogError = ref<string | null>(null);
// Channel-group create dialog + sidebar context menu
const sidebarContextMenu = ref<{ x: number; y: number } | null>(null);
const createChannelGroupDialogVisible = ref(false);

// ─── Per-channel theme cascade ───────────────────────────────────────────────

/**
 * The terminal in front, whose own theme the window takes: the one of the active pane; with an
 * empty pane active, the one selected last while its tab still shows it; else none (#1382).
 */
const terminalInFront = computed<string | null>(() => {
	if (focusedTerminal.value !== null) return focusedTerminal.value;
	const tab = layout.activeTab.value;
	const root = tab === null ? null : (layout.layouts.value[tab.id] ?? null);
	const selected = channelsStore.selectedChannelId;
	if (root === null || selected === null) return null;
	return collectTerminalChannelIds(root).includes(selected) ? selected : null;
});

/** The latest reading of the own theme of the terminal in front: an older answer is dropped. */
let cascadeThemeRequest = 0;

/**
 * Read the own theme of a terminal, its host's or its own, and give it to the theme store: null
 * when it has none, or names one the hub does not have. The answer counts only while no other
 * terminal came in front since.
 */
async function applyCascadeTheme(channelId: string): Promise<void> {
	const request = ++cascadeThemeRequest;
	if (themeStore.availableThemes.length === 0) return;
	const hostId = channelsStore.channelHostMap.get(channelId) ?? null;
	if (authStore.token === null) return;
	try {
		const params = new URLSearchParams();
		if (hostId) params.set('host_id', hostId);
		params.set('channel_id', channelId);
		const res = await hubFetch(`${hubBaseUrl()}/api/config/cascade?${params.toString()}`, {
			headers: { Authorization: `Bearer ${authStore.token}` },
		});
		if (!res.ok) return;
		const data = (await res.json()) as {
			terminal: {
				resolved: { theme?: string };
				host?: { theme?: string } | null;
				channel?: { theme?: string } | null;
			};
		};
		if (request !== cascadeThemeRequest || channelId !== terminalInFront.value) return;
		// Only apply scope override if there's an explicit host or channel theme
		const hasChannelOverride = data.terminal.channel?.theme != null;
		const hasHostOverride = data.terminal.host?.theme != null;
		if (!hasChannelOverride && !hasHostOverride) {
			// No explicit scope override — use global appearance theme
			themeStore.setScopeOverride(null);
			return;
		}
		const themeName = data.terminal.resolved.theme;
		themeStore.setScopeOverride(
			themeStore.availableThemes.find((t) => t.name === themeName) ?? null,
		);
	} catch {
		// Non-critical — leave current theme applied
	}
}

/** The host of the terminal in front, known only once the terminals are listed. */
const hostInFront = computed(() => channelsStore.channelHostMap.get(terminalInFront.value ?? ''));

// Read again when its host or that host's settings change, whichever way they were changed (the
// list of hosts tells), and with the list of themes, which may hold new colours for the one shown.
watch(
	[
		terminalInFront,
		hostInFront,
		() => hostsStore.hosts.find((host) => host.id === hostInFront.value)?.profileJson,
		() => themeStore.availableThemes,
	],
	async ([channelId]) => {
		if (channelId === null) {
			cascadeThemeRequest++;
			themeStore.setScopeOverride(null);
			return;
		}
		await applyCascadeTheme(channelId);
	},
);

// The settings of the terminal in front changed, here or in another window.
const stopCascadeTheme = configStore.onProfileChange((event) => {
	const channelId = terminalInFront.value;
	if (channelId === null || event.scope !== 'channel' || event.channelId !== channelId) return;
	void applyCascadeTheme(channelId);
});
onUnmounted(stopCascadeTheme);

// ─── Window title ────────────────────────────────────────────────────────────

const windowTitleEnabled = computed(() => configStore.uiConfig.title?.windowTitle !== false);

const windowTitleFormat = computed(
	() => configStore.uiConfig.title?.windowFormat ?? 'lasterm - {prefix}{host} - {title}',
);

const activeChannelId = computed(() => {
	const tab = layout.activeTab.value;
	if (tab === null) return null;
	return layout.getActiveChannelId(tab.id);
});
/** Resolved title of the active tab's channel (no prefix, no truncation). */
const { resolvedTitle: _resolvedTitle } = useTabTitle(
	activeChannelId,
	toRef(channelsStore, 'channels'),
	undefined,
	{ index: toRef(channelsStore, 'channelIndex') },
);
const activeTitle = computed(() => (activeChannelId.value === null ? '' : _resolvedTitle.value));

/** Label of the host that owns the active tab's channel. */
const activeHost = computed(() => {
	const hostId = hostsStore.selectedHostId;
	if (hostId === null) return '';
	const host = hostsStore.hosts.find((h) => h.id === hostId);
	return host?.label ?? '';
});

/** Per-host prefix from config (global default from [title] section). */
const activePrefix = computed(() => {
	return configStore.uiConfig.title?.prefix ?? '';
});

useWindowTitle({
	enabled: windowTitleEnabled,
	format: windowTitleFormat,
	activeTitle,
	activeHost,
	activePrefix,
});

// ─── Confirm dialog state ────────────────────────────────────────────────────

const confirmDialog = ref({
	visible: false,
	title: '',
	message: '',
	confirmLabel: '',
	action: null as (() => void) | null,
	actionKey: '' as string,
	// Offered once, for one choice: there is nothing to remember about it.
	showRemember: true,
});

/**
 * Check if a confirmation should be skipped based on localStorage preferences.
 */
function shouldSkipConfirm(action: string): boolean {
	if (localStorage.getItem(`lasterm:skip${action}`) === 'true') return true;
	const hostId = channelsStore.activeHostId;
	if (hostId) {
		if (localStorage.getItem(`lasterm:skip${action}:${hostId}`) === 'true') return true;
	}
	return false;
}

/**
 * Handle confirm dialog result, including "Remember" persistence.
 */
/**
 * A background the running window cannot wear: offer the launch that can.
 *
 * A window is built see-through or built for a material, and which it is is
 * settled when it is created — so this one waits for a new window, and the
 * choice of when belongs to whoever asked for it.
 */
function onWindowBackgroundNeedsRestart(event: Event): void {
	const detail = (event as CustomEvent<WindowBackgroundRestartDetail>).detail;
	if (!detail) return;
	const effectName = windowEffectMessages[detail.effect];
	confirmDialog.value = {
		visible: true,
		title: copy(appMessages.restartBackground, {
			name: effectName === undefined ? detail.effect : copy(effectName),
		}),
		message: copy(appMessages.restartBackgroundPrompt),
		confirmLabel: copy(appMessages.restartNow),
		action: () => {
			void (async () => {
				try {
					const { invoke } = await import('@tauri-apps/api/core');
					await invoke('restart_desktop');
				} catch (error) {
					console.error('[App] restart failed:', error);
					toastStore.show('error', copy(appMessages.restartFailed));
				}
			})();
		},
		actionKey: 'ConfirmBackgroundRestart',
		showRemember: false,
	};
}

/** What a question asked through `askToConfirm` does on Cancel: answer no. */
let confirmCancelled: (() => void) | null = null;

/**
 * Put a question in the confirm dialog and resolve with the answer: true on
 * its button, false on Cancel or when another question takes its place.
 */
function askToConfirm(question: HostConnectionQuestion): Promise<boolean> {
	confirmCancelled?.();
	return new Promise<boolean>((resolve) => {
		confirmCancelled = () => resolve(false);
		confirmDialog.value = {
			visible: true,
			title: question.title,
			message: question.message,
			confirmLabel: question.confirmLabel,
			action: () => resolve(true),
			actionKey: 'ConfirmHostConnection',
			showRemember: false,
		};
	});
}

function onCancelConfirm(): void {
	confirmDialog.value.visible = false;
	const cancelled = confirmCancelled;
	confirmCancelled = null;
	cancelled?.();
}

function onConfirmAction(remember: { host: boolean; global: boolean }): void {
	confirmCancelled = null;
	const action = confirmDialog.value.action;
	const actionKey = confirmDialog.value.actionKey;

	if (remember.global) {
		localStorage.setItem(`lasterm:skip${actionKey}`, 'true');
	}
	if (remember.host && channelsStore.activeHostId) {
		localStorage.setItem(`lasterm:skip${actionKey}:${channelsStore.activeHostId}`, 'true');
	}

	action?.();
	confirmDialog.value.visible = false;
}

/**
 * Show pairing screen when:
 * - No token stored in localStorage, OR
 * - The hub responded AUTH_FAIL (token revoked / rotated on server)
 * - Post-auth config is still loading (prevents flash of default theme)
 */
const appReady = ref(false);
const postAuthLoading = ref(false);
/** The pairing screen connects with the token it has just been given. */
const pairingConnects = ref(false);
const needsPairing = computed(() =>
	authStore.token === null || sessionStore.authFailed || pairingConnects.value || postAuthLoading.value);
usePairingTheme(() => needsPairing.value);

/**
 * Helper: open a tab backed by a pending spawn (TerminalPane handles the actual SPAWN).
 * `opts.cwd`: a folder from File Explorer it starts in (#1236).
 */
function openPendingTab(hostId: string, opts?: { cwd?: string; explorerProfileId?: string }): string {
	const tempId = generateId();
	channelsStore.registerPendingSpawn(tempId, hostId, opts);
	return layout.openTab(tempId);
}

// ── Folders from File Explorer (#1236) ──────────────────────────────────────
//
// At startup with a folder waiting, the local host's first watcher run opens
// neither its welcome tab nor its default tab: the folder's tab is the one. While
// whether one waits is unknown ('pending'), that run defers its opening, which
// runs once if the first batch turns out empty. The state never outlives startup.
// Pending from the start in the desktop app: the host list may load before the desktop has said
// whether a folder waits.
let folderStartup: 'none' | 'pending' | 'folder' = folderRequestsAvailable() ? 'pending' : 'none';
let deferredStartupOpening: (() => void) | null = null;
let folderWaitToast: number | null = null;
let stopFolderEvents: (() => void) | null = null;
// What the desktop answered at mount when asked whether a folder waits, null when it could not
// tell: handed to the opener once the startup has tried the host list.
let folderStartupAnswer: boolean | null = false;
// The preferences' read the folder opener asked for, while it runs.
let folderPrefsRead: Promise<void> | null = null;

/** A host list received, whose last load did not fail. */
function hostsUsable(): boolean {
	return hostsStore.hostListsLoaded > 0 && hostsStore.error === null;
}

function explorerLocalHost() {
	return hostsStore.sortedHosts.find((host) => host.type === 'local');
}

if (isWindowsDesktop()) {
	const publishExplorerProfiles = createExplorerProfilePublisher();
	watch([
		() => hostsUsable() ? explorerLocalHost()?.id : undefined,
		() => sessionStore.authenticated && !sessionStore.refreshingHostsAfterReconnect ? authStore.token : null,
		() => sessionStore.explorerProfilesRevision,
	], ([hostId, token]) => void publishExplorerProfiles(hostId, token), { immediate: true, flush: 'sync' });
}

const folderOpener = createFolderOpener({
	// Without the preferences, `tabs.scope` is unknown: which host the folder's tab brings into view.
	ready: () => hostsUsable() && configStore.uiConfigLoaded,
	waiting: () => hasOpenFolderRequests(),
	take: (token) => takeOpenFolderRequests(token),
	process: (folders) => {
		for (const request of folders) {
			const folder = typeof request === 'string' ? request : request.path;
			const local = explorerLocalHost();
			if (local === undefined) {
				toastStore.show('warning', copy(appMessages.noLocalHost, { folder }));
				if (folderStartup === 'pending') folderStartup = 'none';
				continue;
			}
			// As the palette opens a terminal on a host: the tab, then the host in view.
			openPendingTab(local.id, {
				cwd: folder,
				...(typeof request !== 'string' && { explorerProfileId: request.profileId }),
			});
			if (configStore.uiConfig.tabs?.scope === 'perHost') hostsStore.selectHost(local.id);
		}
	},
	firstBatch: (nonEmpty) => {
		if (folderStartup !== 'pending') return;
		const deferred = deferredStartupOpening;
		deferredStartupOpening = null;
		if (deferred !== null) {
			// The startup run already passed: it opened nothing, and opens its tabs now only if no
			// folder came.
			folderStartup = 'none';
			if (!nonEmpty) deferred();
			return;
		}
		folderStartup = nonEmpty ? 'folder' : 'none';
	},
	reload: () => {
		if (!hostsUsable()) hostsStore.hubChanged('hosts');
		// One read of the preferences at a time: a slow one is not stacked with more.
		if (!configStore.uiConfigLoaded && folderPrefsRead === null) {
			folderPrefsRead = configStore.loadUiConfig().finally(() => {
				folderPrefsRead = null;
			});
		}
	},
	showWaitNotice: (onUserDismiss) => {
		folderWaitToast = toastStore.show(
			'info',
			copy(appMessages.folderWaitingForHub),
			null,
			undefined,
			() => {
				folderWaitToast = null;
				onUserDismiss();
			},
		);
	},
	hideWaitNotice: () => {
		if (folderWaitToast !== null) toastStore.dismiss(folderWaitToast);
		folderWaitToast = null;
	},
});

/**
 * Takes and opens the folders File Explorer sent, once the desktop says some wait. During the
 * startup, the opener only remembers the call, for `startFolders`.
 */
function drainFolders(): void {
	void folderOpener.drain();
}

/**
 * The startup has tried the host list, or failed before it could: folders from File Explorer may
 * open from now on, once the preferences have loaded (#1236). Only the first call counts.
 */
function startFolders(): void {
	if (folderRequestsAvailable()) folderOpener.start(folderStartupAnswer);
}

/** Listens for folders from File Explorer, and learns whether one waits at startup. */
async function startFolderRequests(): Promise<void> {
	if (!folderRequestsAvailable()) return;
	try {
		stopFolderEvents = await listenOpenFolderRequested(drainFolders);
	} catch (error) {
		console.warn('[desktop] cannot listen for folders from File Explorer; asking every 2 s:', error);
		const interval = setInterval(drainFolders, 2000);
		stopFolderEvents = () => clearInterval(interval);
	}
	try {
		folderStartupAnswer = await hasOpenFolderRequests();
	} catch (error) {
		console.warn('[desktop] cannot tell whether a folder from File Explorer waits:', error);
		folderStartupAnswer = null;
	}
	if (folderStartupAnswer === false && !folderOpener.holdingBatch()) startupWithoutFolder();
}

/** No folder waits at startup: the local host's own tabs open, if its first run deferred them. */
function startupWithoutFolder(): void {
	if (folderStartup !== 'pending') return;
	folderStartup = 'none';
	const deferred = deferredStartupOpening;
	deferredStartupOpening = null;
	deferred?.();
}

watch(
	() => hostsStore.hostListsLoaded,
	() => {
		if (folderRequestsAvailable()) drainFolders();
	},
);
watch(
	() => configStore.uiConfigLoaded,
	(loaded) => {
		if (loaded && folderRequestsAvailable()) drainFolders();
	},
);

/**
 * On mount: if we have a token, connect the WebSocket and fetch hosts.
 */
onMounted(async () => {
	// Capture phase: the palette's shortcut is seen before any element's handler.
	window.addEventListener('keydown', onGlobalKeydown, { capture: true });
	window.addEventListener('keypress', onShortcutPhase, { capture: true });
	window.addEventListener('keyup', onShortcutPhase, { capture: true });
	window.addEventListener('focusin', onShortcutContextChange, { capture: true });
	window.addEventListener('blur', onShortcutContextChange);
	window.addEventListener('compositionstart', onShortcutContextChange, { capture: true });
	window.addEventListener('resize', onWindowResize);
	window.addEventListener('dragenter', onWindowDragEnter, { capture: true });
	// While this window sends uploads, a browser asks before leaving, and the desktop shell is
	// told so it can ask before closing or quitting (#837).
	stopTransferGuards = transfers.startWindowGuards();
	if (isTauriRuntime()) stopFollowingDownloads = downloads.follow();
	window.addEventListener(WINDOW_BACKGROUND_RESTART_EVENT, onWindowBackgroundNeedsRestart);
	try {
		const { listen } = await import('@tauri-apps/api/event');
		desktopCloseUnlisten = await listen<{ attemptId: number }>(
			'desktop-close-requested',
			async (event) => {
				try {
					const { invoke } = await import('@tauri-apps/api/core');
					await invoke('acknowledge_desktop_close', { attemptId: event.payload.attemptId });
					if (desktopCloseAttempt.value !== event.payload.attemptId) {
						desktopCloseRemember.value = false;
					}
					desktopCloseAttempt.value = event.payload.attemptId;
				} catch (error) {
					console.warn('[desktop] failed to acknowledge close presentation:', error);
				}
			},
		);
		hubExitUnlisten = await listen<{ code: number | null }>('hub-exited', (event) => {
			hubExitCode.value = event.payload.code;
		});
		desktopCloseExpiryUnlisten = await listen<{ attemptId: number }>('desktop-close-expired', (event) => {
			if (desktopCloseAttempt.value === event.payload.attemptId) {
				desktopCloseAttempt.value = null;
			}
		});
	} catch (error) {
		console.warn('[desktop] failed to register close presentations:', error);
	}

	// Folders from File Explorer (#1236): on their own, so no other listener's failure skips them,
	// and before the hosts load, so the startup run knows whether one waits.
	await startFolderRequests();

	// In Tauri desktop, resolve the hub port BEFORE any API calls so that
	// hubBaseUrl() / hubWsUrl() use the correct port (zero_conf may pick != 4100).
	try {
		await initHubPort();
	} catch (error) {
		// Outside the desktop runtime there is nothing to resolve and this cannot
		// throw. Inside it, the shell resolves the port before showing this window
		// and stops with a dialog when it cannot, so reaching here means the shell
		// itself is broken. Logging loudly is the right response: throwing would
		// leave an unhandled rejection and a spinner, and the layer that can explain
		// the failure to the user has already had its turn.
		console.error(
			'[App] the desktop shell did not report a hub port; nothing will connect:',
			error,
		);
	}

	desktopVersion.value = await loadDesktopVersion();
	void desktopUpdates.connect();

	// In Tauri desktop, fetch the hub auth token via invoke BEFORE the
	// token check — connect() is gated by token !== null, so the invoke
	// inside _doConnect() was never reached on first launch.
	try {
		const { invoke } = await import('@tauri-apps/api/core');
		const tauriToken = await invoke<string | null>('get_hub_auth_token');
		if (tauriToken) {
			authStore.setToken(tauriToken);
		}
	} catch {
		// Not in Tauri context — ignore
	}

	if (authStore.token !== null) {
		try {
			await sessionStore.connect();
			await initAssetAccess(authStore.token);
			await configStore.loadFonts();
			// Load resolved profile + UI behaviour config now that auth is established
			await configStore.loadProfile();
			await configStore.loadUiConfig();
			// Auto-switch watcher fires here (immediate: true) — if enabled,
			// it applies the OS-preferred theme. Otherwise the saved theme.
			await themeStore.reloadAppearance();
			await hostsStore.fetchHosts();
			// Folders from File Explorer (#1236): the host list has been tried.
			startFolders();
			await profilesStore.fetchProfiles();
			// The own theme of the terminal in front, if there is one
			if (terminalInFront.value !== null) {
				await applyCascadeTheme(terminalInFront.value);
			}
		} catch (err) {
			console.error('[App] startup connect failed:', err);
		}
	}
	// A step before the host list failed, or there is no token: the folders' wait starts all the
	// same (a no-op once started).
	startFolders();
	appReady.value = true;
});

onUnmounted(() => {
	window.removeEventListener('keydown', onGlobalKeydown, { capture: true });
	window.removeEventListener('keypress', onShortcutPhase, { capture: true });
	window.removeEventListener('keyup', onShortcutPhase, { capture: true });
	window.removeEventListener('focusin', onShortcutContextChange, { capture: true });
	window.removeEventListener('blur', onShortcutContextChange);
	window.removeEventListener('compositionstart', onShortcutContextChange, { capture: true });
	shortcutPresses.clear();
	readShortcutsFrom(() => ({}));
	window.removeEventListener('resize', onWindowResize);
	window.removeEventListener(WINDOW_BACKGROUND_RESTART_EVENT, onWindowBackgroundNeedsRestart);
	desktopCloseUnlisten?.();
	hubExitUnlisten?.();
	desktopCloseExpiryUnlisten?.();
	stopFolderEvents?.();
	folderOpener.stop();
	stopHubUpdate();
	window.removeEventListener('dragenter', onWindowDragEnter, { capture: true });
	stopTransferGuards?.();
	stopFollowingDownloads?.();
});

async function onCloseModalSelect(decision: { action: 'quit' | 'tray'; remember: boolean }): Promise<void> {
	try {
		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('answer_desktop_close', {
			attemptId: desktopCloseAttempt.value,
			action: decision.action,
			remember: decision.remember,
		});
		desktopCloseAttempt.value = null;
	} catch (error) {
		console.error('[desktop] failed to answer close choice:', error);
		const message = error instanceof Error ? error.message : String(error);
	toastStore.show('error', copy(appMessages.closeFailed, { error: message }), 10_000);
	}
}

function onCloseModalCancel(): void {
	const attemptId = desktopCloseAttempt.value;
	desktopCloseAttempt.value = null;
	if (attemptId === null) return;
	void import('@tauri-apps/api/core').then(({ invoke }) =>
		invoke('cancel_desktop_close', { attemptId }),
	);
}

async function syncShutdownCallerClientId(clientId: string | null): Promise<void> {
	if (!isTauriRuntime()) return;
	const { invoke } = await import('@tauri-apps/api/core');
	await invoke('set_shutdown_caller_client_id', { clientId });
}



/**
 * When the selected host changes, fetch the channel list for that host.
 * This is the primary trigger for populating the ChannelSidebar.
 * On first run (no existing channels), auto-spawn a local terminal.
 */
watch(
	() => hostsStore.selectedHostId,
	async (hostId) => {
		const selection = ++hostSelections;
		// Keep the initiating tab's identity through the list request: a fallback selected after
		// that tab closes is not the tab that brought this host into view (#1239).
		const withTab = hostComingWithTab?.hostId === hostId ? hostComingWithTab : null;
		hostComingWithTab = null;
		if (hostId === null) return;
		await channelsStore.fetchChannels(hostId);
		// Another selection was made meanwhile. This one's list was not published,
		// and what follows would act on the list in view as if it were its own:
		// it opened that host's welcome tab over the tab in front (#1239).
		if (selection !== hostSelections) return;
		// Tabs are global: some of them front terminals on other hosts. One
		// unfiltered listing is what lets those tabs keep their name and say
		// which host they are on.
		void channelsStore.fetchChannelIndex();
		// Clear stale write-lock entries for dead channels
		const deadIds = new Set(channelsStore.channels.filter((c) => c.status === 'dead').map((c) => c.id));
		writeLockStore.pruneDeadLocks(deadIds);
		// A tab whose terminals this host no longer lists is a tab of terminals
		// that have ended — the same thing as a dead one, and it answers to the
		// same setting. Closing it regardless used to make tabs vanish on the way
		// back to a host, with nothing said and nothing left to restart.
		if (configStore.uiConfig.onChannelDead === 'close') {
			purgeOrphanedTabs(
				channelsStore.channels,
				layout.tabs.value,
				layout.closeTab,
				hostId,
				channelsStore.channelHostMap,
				layout.layouts.value,
			);
			purgeDeadTabs(channelsStore.channels, layout.tabs.value, layout.closeTab, layout.layouts.value);
		}
		// With the bar showing one host, the tab that was active may belong to
		// the host just left. Land on one that is actually on screen, rather
		// than on an index pointing at something nobody can see.
		const inView = layout.tabsInView();
		if (inView !== null) {
			const active = layout.tabs.value[layout.activeTabIndex.value];
			if (active === undefined || !inView.has(active.id)) {
				const first = layout.tabs.value.findIndex((t) => inView.has(t.id));
				if (first !== -1) layout.setActiveTab(first);
			}
		}

		// A folder from File Explorer at startup (#1236): the local host's first run opens
		// neither the welcome tab nor the default tab; another host's run ends the wait.
		const host = hostsStore.hosts.find((h) => h.id === hostId);
		if (folderStartup !== 'none') {
			if (host?.type !== 'local') {
				folderStartup = 'none';
			} else if (folderStartup === 'pending') {
				deferredStartupOpening = () => openStartupTabs(hostId);
				return;
			} else {
				folderStartup = 'none';
				return;
			}
		}
		openStartupTabs(hostId, withTab?.tabId ?? null);
	},
	{ immediate: true },
);

/** The tabs a host's selection opens by itself: its welcome tab, and on the local host a first terminal. */
function openStartupTabs(hostId: string, initiatingTabId: string | null = null): void {
	// Auto-open welcome tab if one exists and is alive — unless Settings ›
	// Startup says not to: the toggle was offered and stored, and this opened
	// the tab whatever it said.
	const welcomeCh = channelsStore.channels.find((c) => c.isWelcome && c.status !== 'dead');
	if (welcomeCh && configStore.uiConfig.startup?.autoOpenWelcome !== false) {
		// Only the tab that initiated this host switch keeps the welcome tab behind it.
		// Opening or reusing it in the background avoids an intermediate activation and
		// its synchronous wallpaper update. If that tab closed, the welcome tab comes
		// to the front instead of whichever fallback happened to become active (#1239).
		const front = layout.tabs.value.find((tab) => tab.id === initiatingTabId) ?? null;
		const inView = layout.tabsInView();
		const staysInFront = front !== null && (inView === null || inView.has(front.id));
		layout.openTab(welcomeCh.id, { activate: !staysInFront });
	}

	// Auto-spawn only for local hosts with no live channels and no tabs open.
	// SSH hosts require an explicit connection — auto-spawn would timeout.
	const host = hostsStore.hosts.find((h) => h.id === hostId);
	const hasAliveChannels = channelsStore.channels.some((c) => c.status !== 'dead');
	if (host?.type === 'local' && !hasAliveChannels && layout.tabs.value.length === 0) {
		openPendingTab(hostId);
	}
}

/**
 * When a channel is selected programmatically (e.g. fetchChannels
 * auto-select), open its tab.
 */
watch(
	() => channelsStore.selectedChannelId,
	(channelId) => {
		if (channelId === null) return;
		// The tab in front already stands for it. With an empty pane active that is its first
		// terminal, which must not take the active pane from the empty one.
		const tab = layout.activeTab.value;
		if (tab !== null && layout.getActiveChannelId(tab.id) === channelId) return;
		layout.openTab(channelId);
	},
);

/**
 * Sidebar click handler. Always opens a tab — even when re-clicking the
 * same channel (the watcher above only fires on value *changes*).
 */
function onSelectChannel(channelId: string): void {
	layout.openTab(channelId);
	channelsStore.selectChannel(channelId);
}

/**
 * Reverse sync: when the active tab changes (e.g. user clicks a tab),
 * update the sidebar selection to match.
 */
watch(
	() => layout.activeTab.value,
	(tab) => {
		if (tab !== null) {
			const activeChId = layout.getActiveChannelId(tab.id);
			if (activeChId !== null && activeChId !== channelsStore.selectedChannelId) {
				channelsStore.selectChannel(activeChId);
			}
		}
	},
	{ immediate: true },
);

/**
 * React to channels transitioning to "dead" or being removed.
 * - "close" mode: immediately close the tab when a channel dies.
 * - "readonly" mode: keep the tab (Closed badge, read-only content).
 * - Explicit removal (DELETE): always close the tab regardless of mode.
 */
watch(
	() => ({
		// The list is the channels *of the host in view*: without saying which
		// host it was for, a change of host reads as every channel vanishing.
		hostId: channelsStore.activeHostId,
		channels: channelsStore.channels.map(({ id, status, endReason }) => ({ id, status, endReason })),
	}),
	(currentState, previousState) => {
		if (!previousState) return;
		// A host switch replaced the list wholesale. Nothing was deleted and
		// nothing died; the tabs of the host being left keep their terminals,
		// and closing them here is what made tabs vanish on changing host.
		if (previousState.hostId !== currentState.hostId) return;
		const current = currentState.channels;
		const previous = previousState.channels;

		// Close tabs for channels that died (only in "close" mode).
		// In the new model, only close a tab if ALL its terminal panes are dead.
		if (configStore.uiConfig.onChannelDead === 'close') {
			const deadIds = new Set(current.filter(isAutomaticallyClosable).map((c) => c.id));
			for (const ch of current) {
				if (!deadIds.has(ch.id)) continue;
				const prev = previous.find((p) => p.id === ch.id);
				if (prev && prev.status !== 'dead') {
					// Find which tab contains this channel
					const tabId = layout.findTabForChannel(ch.id);
					if (tabId === null) continue;
					// Only close if ALL terminal panes in the tab are dead
					const root = layout.layouts.value[tabId];
					if (root !== null && root !== undefined) {
						const termIds = collectTerminalChannelIds(root);
						if (termIds.length > 0 && termIds.every((id) => deadIds.has(id))) {
							const idx = layout.tabs.value.findIndex((t) => t.id === tabId);
							if (idx !== -1) layout.closeTab(idx);
						}
					}
				}
			}
		}

		// Always close tabs for channels removed from the list (explicit DELETE).
		// Only close a tab if the deleted channel was the ONLY terminal in the tab.
		const currentIds = new Set(current.map((c) => c.id));
		for (const prev of previous) {
			if (!currentIds.has(prev.id)) {
				const tabId = layout.findTabForChannel(prev.id);
				if (tabId === null) continue;
				const root = layout.layouts.value[tabId];
				if (root !== null && root !== undefined) {
					const termIds = collectTerminalChannelIds(root);
					// Only auto-close tab if this was the only channel in it
					if (termIds.length === 1 && termIds[0] === prev.id) {
						const idx = layout.tabs.value.findIndex((t) => t.id === tabId);
						if (idx !== -1) layout.closeTab(idx);
					}
				}
			}
		}
	},
	{ deep: true },
);

/**
 * Returns true when a terminal PTY element has keyboard focus.
 * xterm.js routes input through a hidden textarea inside the .xterm container.
 * We guard Ctrl+Shift+1..9 shortcuts so they pass through to the PTY when focused (INV-13).
 */
function isPtyFocused(): boolean {
	const el = document.activeElement;
	if (el === null) return false;
	return el.closest('.xterm') !== null;
}

/**
 * Global keydown handler attached to the app root.
 * Runs the app's shortcuts (utils/app-shortcuts.ts: the palette, the tabs, the panes
 * and the focus zones), wherever the keyboard is (#624, #631, #637). A terminal's key
 * handler keeps those chords from its PTY, since xterm ignores preventDefault. A chord
 * for outside a terminal (F6) is left to the terminal when the keyboard is in one.
 * Intercepts Ctrl+Shift+1..9 to spawn profile N (INV-13: only when PTY is NOT focused).
 */
function onGlobalKeydown(event: KeyboardEvent): void {
	shortcutPresses.observeModifiers(event);
	if (event.target instanceof Element && event.target.closest('[data-app-menu]') !== null) {
		onMenuKeydown(event);
		return;
	}
	const dialog = topModalDialog();
	const settingsOwnKeyboard = dialog?.classList.contains('settings-panel') === true;
	const own = dialog?.getAttribute('data-own-shortcut') ?? null;
	const inside = event.target instanceof Node && dialog?.contains(event.target);
	const portsOwnKeyboard = dialog?.classList.contains('ports-dialog') === true;
	const matches = matchingShortcuts(event, keyboardPlaceOf(event.target));
	const pane = matches.length > 0 ? focusedPane() : null;
	const candidates = matches.filter((match) =>
		isDefaultShortcut(match) || !filesSeparatorOwns(event));
	const allowedInDialog = candidates.filter(({ id }) =>
		sshPortsHost.value === undefined && (dialog === null || runsInModalDialog(id, own) ||
			(settingsOwnKeyboard && inside && (id === 'zone.next' || id === 'zone.previous'))));
	// A pane's shortcut does nothing under the panels of a compact window: it could delete an ended
	// terminal nobody sees (#1560).
	const coveredPaneKey = compactPanelsOpen.value && dialog === null &&
		candidates.some((match) => match.id.startsWith('pane.') && isDefaultShortcut(match));
	const allowed = allowedInDialog.filter(({ id }) =>
		!(compactPanelsOpen.value && id.startsWith('pane.')) && shortcutHasTarget(id, pane));
	const loneMatch = allowedInDialog.length === 1 ? allowedInDialog[0] : undefined;
	const shortcut = allowed.length === 1 ? allowed[0] ?? null : null;
	// A lone built-in arrow still stays out of the shell at the pane edge.
	const builtInPaneKey = pane !== null && allowed.length === 0 && loneMatch !== undefined &&
		paneMoveOf(loneMatch.id) !== null && isDefaultShortcut(loneMatch);
	// Preserve the existing modal fence for built-in chords. A remapped editing
	// key stays with the focused control when its app action cannot run there.
	const blocked = builtInPaneKey || coveredPaneKey || (allowedInDialog.length === 0 && candidates.some((match) =>
		portsOwnKeyboard || !inside || isDefaultShortcut(match)));
	const context = [dialog, event.target, layout.activeTab.value?.id, pane?.leaf.id];
	if (event.repeat) {
		const press = shortcutPresses.repeat(event, context, shortcut);
		if (press?.owned) {
			event.preventDefault();
			if (press.invalidated || shortcut === null) event.stopPropagation();
			else runShortcut(event, shortcut.id, settingsOwnKeyboard);
			return;
		}
		// A repeat of an ordinary press must never acquire a newly assigned action.
	} else {
		const captured = recordShortcutKey(event);
		shortcutPresses.start(event, context, captured || shortcut !== null || blocked,
			captured ? null : shortcut);
		if (captured) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (shortcut !== null) {
			event.preventDefault();
			runShortcut(event, shortcut.id, settingsOwnKeyboard);
			return;
		}
	}

	const modalActionKey = event.key === 'Enter' || event.key === 'Escape';
	const profile = event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey
		? parseInt(event.key, 10)
		: 0;
	const profileChord = profile >= 1 && profile <= 9;

	if (modalActionKey) {
		// A held key can outlive the dialog that accepted it.
		const ownsActionKey = dialog !== null;
		if (!event.repeat) {
			if (ownsActionKey) heldActionKeys.add(event.key);
			else heldActionKeys.delete(event.key);
		} else if (ownsActionKey || heldActionKeys.has(event.key)) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
	}
	if (blocked) {
		event.preventDefault();
		// The focused dialog can still use its own navigation.
		if (portsOwnKeyboard || !inside) event.stopPropagation();
		return;
	}
	if (dialog !== null && !(event.target instanceof Node && dialog.contains(event.target))) {
		event.preventDefault();
		event.stopPropagation();
		if (event.ctrlKey || event.altKey || event.metaKey) return;
		if (event.key === 'Tab') {
			tabbables(dialog).at(event.shiftKey ? -1 : 0)?.focus();
		} else if (event.key === 'Escape' && !event.shiftKey) {
			if (portsOwnKeyboard) closeSshPorts();
			else if (dialog.classList.contains('settings-panel')) showSettings.value = false;
			// Its "Generate" button is disabled with the keyboard on it.
			else if (dialog.classList.contains('pairing-gen-card')) showPairingGenerator.value = false;
		}
		return;
	}

	if (compactPanelsOpen.value && dialog === null && trapTabInPanels(event)) return;

	// Esc closes the side panels that float, before anything under them has it (#1560); held down, it
	// does nothing more.
	if (
		event.key === 'Escape' &&
		panelsFloat.value !== 'none' &&
		!event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.shiftKey &&
		!isTextField(event.target) &&
		dialog === null
	) {
		event.preventDefault();
		event.stopPropagation();
		// Held since a text field or a menu had it: the press was theirs.
		if (event.repeat) return;
		heldActionKeys.add(event.key);
		closePanelsFloat('back');
		return;
	}

	// Esc brings the panes back from a maximized files panel, the keyboard to the pane (#1208). A
	// text field, a question that Esc cancels and a dialog keep theirs.
	if (
		event.key === 'Escape' &&
		filesFillsTab.value &&
		!event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.shiftKey &&
		!isTextField(event.target) &&
		!ownsEscape(event.target) &&
		dialog === null
	) {
		event.preventDefault();
		filesMaximized.value = false;
		void nextTick(focusActivePane);
		return;
	}

	// Esc on the rail, the terminal list, the tab bar or in the files panel goes back to the pane
	// (#637, #836). A text field there, such as a tab being renamed, keeps its own Esc, and so
	// does a question that Esc cancels (`data-own-escape`: the panel's "Keep this for").
	if (
		event.key === 'Escape' &&
		!event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.shiftKey &&
		!isTextField(event.target) &&
		!ownsEscape(event.target) &&
		dialog === null
	) {
		const zone = focusZoneOf(event.target);
		if (zone !== null && zone !== 'pane' && focusActivePane()) {
			event.preventDefault();
			return;
		}
	}

	// Ctrl+Shift+1..9 — spawn profile N (INV-13: skip when PTY has focus)
	if (profileChord) {
		if (dialog !== null) {
			event.preventDefault();
			return;
		}
		if (isPtyFocused()) return;
		// The Nth profile of this host's menu, as the dropdown lists it — not
		// the Nth of every profile, which on Windows launched a Linux shell.
		event.preventDefault();
		closePanelsFloat('back');
		void profilesStore.spawnNthHostProfile(profile);
		return;
	}

	if (event.key === 'Escape' && showSettings.value && dialog === null) {
		showSettings.value = false;
	}
}

/**
 * A key pressed in an open menu (AppMenu.vue) is the menu's, whose own handler runs after this one:
 * no shortcut of the window acts, nor the browser's under a built-in chord. The press is the menu's
 * until it is released: held down once the menu has closed, it does nothing in what comes next.
 */
function onMenuKeydown(event: KeyboardEvent): void {
	const field = isTextField(event.target);
	const matches = matchingShortcuts(event, keyboardPlaceOf(event.target));
	const profileChord = event.ctrlKey && event.shiftKey && /^[1-9]$/.test(event.key);
	if (profileChord || matches.some((match) => !field || isDefaultShortcut(match))) event.preventDefault();
	if (event.repeat) return;
	heldActionKeys.delete(event.key);
	const typed = field && !['Enter', 'Escape', 'Tab'].includes(event.key);
	shortcutPresses.start(event, [event.target], !typed, null);
}

const heldActionKeys = new Set<string>();

function runShortcut(event: KeyboardEvent, id: AppActionId, settingsOwnKeyboard: boolean): void {
	if (settingsOwnKeyboard && (id === 'zone.next' || id === 'zone.previous')) {
		routeSettingsShortcut(event, id);
		return;
	}
	event.stopPropagation();
	// Held down, the chord hides or shows the panels once.
	if (id === 'panels.toggle' && event.repeat) return;
	runAppAction(id);
}

function filesSeparatorOwns(event: KeyboardEvent): boolean {
	if (!(event.target instanceof Element)) return false;
	if (event.target.closest('.files-resize-handle')) {
		return event.key === 'ArrowLeft' || event.key === 'ArrowRight';
	}
	if (event.target.closest('.files-split')) {
		return ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key);
	}
	return !!event.target.closest('.files-resize') && !event.ctrlKey && !event.altKey && !event.metaKey &&
		['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key);
}

function onShortcutPhase(event: KeyboardEvent): void {
	if (event.type === 'keyup') heldActionKeys.delete(event.key);
	if (!shortcutPresses.phase(event)) return;
	event.preventDefault();
	event.stopPropagation();
}

function onShortcutContextChange(): void {
	shortcutPresses.contextChanged();
}

watch(() => keybindingsStore.snapshot, () => shortcutPresses.bindingsChanged(), { flush: 'sync' });
watch([showSettings, commandPalette.isOpen, shortcutsOverlay.isOpen, sshPortsHost],
	onShortcutContextChange, { flush: 'sync' });

// Settings gives the keyboard back to where it was when it opened; opened from the palette,
// that was nowhere any more, and the keyboard goes to the window's place (#637). The panel stays in
// the page for its leave transition, its control still focused: a keyboard still in it was given
// back nowhere, and would fall to the page once the panel is gone (#940).
watch(showSettings, (open) => {
	if (open) return;
	void nextTick(() => {
		const active = document.activeElement;
		if (active === null || active === document.body || active.closest('.settings-panel') !== null)
			windowPlace()?.focus();
	});
});

/**
 * An app shortcut's action, which the palette's row for it runs too: what the
 * tab bar and the panes do. A new tab is the "+" button's, the split is the
 * focused pane's, under the pane limit, and the focused pane closes as its own
 * "Close Pane" closes it. The tabs, the panes and the zones take the keyboard
 * with them (#637).
 */
function runAppAction(action: AppActionId): void {
	const tabSwitch = shortcutTabSwitch(action);
	if (tabSwitch !== null || action === 'tab.new') closePanelsFloat('leave');
	if (tabSwitch !== null) {
		switchTab(tabSwitch);
		return;
	}
	const paneMove = paneMoveOf(action);
	if (paneMove !== null) {
		if (paneMove.move === 'focus') moveFocusToPane(paneMove.direction);
		else resizeFocusedPane(paneMove.direction);
		return;
	}
	const pane = focusedPane();
	const terminal = pane?.leaf.node.type === 'terminal' ? pane.leaf.node.channelId : null;
	switch (action) {
		case 'palette.open':
			commandPalette.toggle();
			break;
		case 'settings.open':
			showSettings.value = !showSettings.value;
			break;
		case 'help.shortcuts':
			shortcutsOverlay.toggle();
			break;
		case 'tab.new':
			onNewTab();
			break;
		case 'pane.splitRight':
			if (pane !== null && terminal !== null) splitFocused(pane, terminal, 'vertical');
			break;
		case 'pane.splitDown':
			if (pane !== null && terminal !== null) splitFocused(pane, terminal, 'horizontal');
			break;
		case 'pane.close':
			closeFocusedPane();
			break;
		case 'zone.next':
			cycleFocusZone(1);
			break;
		case 'zone.previous':
			cycleFocusZone(-1);
			break;
		case 'files.toggle':
			// Under the panels of a compact window, it is opened or comes back to the keyboard.
			if (compactPanelsOpen.value) {
				closePanelsFloat('leave');
				filesPanel.openFor(null, { keyboard: true });
			} else toggleFilesPanel();
			break;
		case 'panels.toggle':
			togglePanels();
			break;
	}
}

// ─── Keyboard: tabs, panes and focus zones (#637) ────────────────────────────

/** An element that takes Esc itself, to cancel what it asks. */
function ownsEscape(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest('[data-own-escape]') !== null;
}

function isTextField(target: EventTarget | null): boolean {
	return (
		target instanceof Element &&
		target.closest('input, textarea, select, [contenteditable="true"]') !== null &&
		// A choice drawn as a row of buttons, such as the filter of the transfers.
		target.closest('.app-segments') === null
	);
}

/**
 * The pane the keyboard is in, in the tab shown, and that tab: the pane holding
 * the focus, or else the tab's active pane, or else its first terminal, or else
 * its first empty pane. Null without a tab.
 */
function focusedPane(): { tabId: string; root: PaneNode; leaf: PaneLeaf } | null {
	const tab = layout.activeTab.value;
	const root = tab === null ? undefined : layout.layouts.value[tab.id];
	if (tab === null || root === null || root === undefined) return null;
	const leaves = paneLeaves(root);
	const holder = document.activeElement?.closest('[data-pane-id]')?.getAttribute('data-pane-id');
	const active = layout.activePaneIds.value[tab.id];
	const firstTerminal = findFirstLeafPaneId(root);
	for (const id of [holder, active, firstTerminal, leaves[0]?.id]) {
		const leaf = leaves.find((candidate) => candidate.id === id);
		if (leaf !== undefined) return { tabId: tab.id, root, leaf };
	}
	return null;
}

/**
 * The element that takes a pane's keyboard: a terminal's ended card when it
 * shows one, else xterm's own input, as the pane itself focuses; an empty
 * pane's search field, where its picker puts the keyboard itself, else its
 * first control.
 */
function paneFocusTarget(paneId: string): HTMLElement | null {
	const pane = document.querySelector(`.pane-area [data-pane-id="${CSS.escape(paneId)}"]`);
	if (pane === null) return null;
	if (pane.querySelector('.terminal-pane') !== null) {
		// A paste waiting on its card first (#1015): it holds the keyboard until answered.
		return (
			pane.querySelector<HTMLElement>('.paste-confirm') ??
			pane.querySelector<HTMLElement>('.exit-card') ??
			pane.querySelector<HTMLElement>('.xterm-helper-textarea')
		);
	}
	const controls = tabbables(pane);
	return (
		controls.find((el) => el instanceof HTMLInputElement && el.type === 'text') ??
		controls[0] ??
		null
	);
}

/** Make a pane of the tab shown the active one, and give it the keyboard. */
function focusPane(tabId: string, paneId: string): void {
	layout.setActivePaneId(tabId, paneId);
	paneFocusTarget(paneId)?.focus();
}

/** Where the keyboard goes back to: the focused pane, or the empty area's button without a tab. */
function activePaneTarget(): HTMLElement | null {
	const pane = focusedPane();
	if (pane === null) return document.querySelector<HTMLElement>('.pane-empty button');
	return paneFocusTarget(pane.leaf.id);
}

/** The files panel covers every pane of the tab: maximized, or a sheet. */
const filesCoverPanes = computed(
	() => filesFillsTab.value || (filesPanelShown.value && filesForm.value === 'sheet'),
);

/**
 * The window's own place for the keyboard, when what had it is gone (#1398): the focused pane, or
 * the files panel when it covers the panes; without a terminal, the
 * pairing code, or else the window's first control.
 */
function windowPlace(): HTMLElement | null {
	const place = filesCoverPanes.value ? filesZoneEntry(1) : activePaneTarget();
	if (place !== null && isFocusable(place)) return place;
	const code = document.querySelector<HTMLElement>('.code-input');
	return code !== null && isFocusable(code) ? code : firstTabbable(document.body);
}
setWindowPlace(windowPlace);

// A terminal deleted takes its row with it once the hub has answered, long after the menu it was
// asked from gave the keyboard back to that row.
watch(() => channelsStore.channels.length, () => {
	const had = document.activeElement;
	void nextTick(() => {
		if (had?.isConnected === false) giveLostKeyboardBack(null);
	});
});

/** Give the keyboard back to the focused pane; whether anything took it. */
function focusActivePane(): boolean {
	const target = activePaneTarget();
	target?.focus();
	return target !== null;
}

/** The one item of a zone that takes Tab, its roving tabindex: a tab, a host, a terminal's row. */
function zoneItem(zone: FocusZone): HTMLElement | null {
	const item = document.querySelector<HTMLElement>(
		`[data-focus-zone="${zone}"] [data-zone-item][tabindex="0"]`,
	);
	return item !== null && isTabbable(item) ? item : null;
}

/**
 * The element F6 lands on in a zone, or null for a zone hidden or with nothing to focus. The
 * files panel's is in its first part going forward, its last going back (`step`).
 */
function zoneEntry(zone: FocusZone, step: 1 | -1 = 1): HTMLElement | null {
	if (zone === 'pane') {
		const target = activePaneTarget();
		// Inert under a maximized files panel, or under the side panels of a compact window.
		return target !== null && isFocusable(target) ? target : null;
	}
	if (zone === 'files') return filesZoneEntry(step);
	const el = document.querySelector<HTMLElement>(`[data-focus-zone="${zone}"]`);
	// A zone folded away (`display: none`) is passed over.
	if (el === null || !isRendered(el)) return null;
	const item = zoneItem(zone);
	if (item !== null) return item;
	// The button beside the tabs, without a tab; a floating list without a row, its first control.
	const first = zone === 'tabs' ? !compactPanelsOpen.value : panelsFloat.value !== 'none';
	return first ? firstTabbable(el) : null;
}

/**
 * Where the keyboard lands in a part of the files panel: the list's row that takes Tab, or the
 * part's own entry (Transfers' header), else its first control.
 */
function filesPartEntry(part: FilesPart): HTMLElement | null {
	const el = document.querySelector<HTMLElement>(
		`[data-focus-zone="files"] [data-files-part="${part}"]`,
	);
	if (el === null || !isRendered(el)) return null;
	const item =
		el.querySelector<HTMLElement>('[data-zone-item][tabindex="0"]') ??
		el.querySelector<HTMLElement>('[data-files-entry]');
	if (item !== null && isTabbable(item)) return item;
	return tabbables(el)[0] ?? null;
}

/** The files panel's entry: Files going forward, Transfers coming back, either when alone. */
function filesZoneEntry(step: 1 | -1): HTMLElement | null {
	return step === 1
		? (filesPartEntry('files') ?? filesPartEntry('transfers'))
		: (filesPartEntry('transfers') ?? filesPartEntry('files'));
}

/**
 * F6 and Shift+F6: the next zone that can take the keyboard, the files panel's where it sits.
 * Inside the panel, F6 goes from Files to Transfers before it leaves it.
 */
function cycleFocusZone(step: 1 | -1): void {
	const active = document.activeElement;
	const current = focusZoneOf(active) ?? 'pane';
	if (current === 'files') {
		const part = active?.closest('[data-files-part]')?.getAttribute('data-files-part');
		if (part === 'files' || part === 'transfers') {
			const nextPart = filesPartAfter(part, step, (p) => filesPartEntry(p) !== null);
			if (nextPart !== null) {
				filesPartEntry(nextPart)?.focus();
				return;
			}
		}
	}
	const next = zoneAfter(
		current,
		step,
		(zone) => zoneEntry(zone, step) !== null,
		focusZoneOrder(filesPanelSide.value),
	);
	if (next !== null) zoneEntry(next, step)?.focus();
}

function shortcutTabSwitch(action: AppActionId): TabSwitch | null {
	if (action === 'tab.next') return 'next';
	if (action === 'tab.previous') return 'previous';
	const tabNumber = tabNumberOf(action);
	return tabNumber === null ? null : { goTo: tabNumber };
}

function shortcutHasTarget(action: AppActionId, pane: ReturnType<typeof focusedPane>): boolean {
	if (action === 'pane.splitRight' || action === 'pane.splitDown') {
		return pane?.leaf.node.type === 'terminal';
	}
	if (action === 'pane.close') return pane !== null;
	const paneMove = paneMoveOf(action);
	if (paneMove !== null) {
		if (pane === null) return false;
		const { root, leaf } = pane;
		return paneMove.move === 'focus'
			? paneInDirection(root, leaf.id, paneMove.direction) !== null
			: resizeTowards(root, leaf.id, paneMove.direction) !== null;
	}
	const tabSwitch = shortcutTabSwitch(action);
	return tabSwitch === null || tabSwitchIndex(tabSwitch) !== null;
}

function tabSwitchIndex(target: TabSwitch): number | null {
	return tabToSwitchTo(
		target,
		layout.tabs.value.map((tab) => tab.id),
		layout.activeTabIndex.value,
		layout.tabsInView(),
	);
}

/** Ctrl+Tab, Ctrl+Shift+Tab and Ctrl+Alt+digit, among the tabs the bar shows. */
function switchTab(target: TabSwitch): void {
	const index = tabSwitchIndex(target);
	if (index === null) return;
	layout.setActiveTab(index);
	// Under the files panel, no terminal takes the keyboard: it stays where it is, if it can.
	void nextTick(() => (filesCoverPanes.value ? giveLostKeyboardBack(null) : focusActivePane()));
}

/** Alt+arrow: the focus goes to the pane on that side; nothing at the tab's edge. */
function moveFocusToPane(direction: PaneDirection): void {
	const pane = focusedPane();
	if (pane === null) return;
	const next = paneInDirection(pane.root, pane.leaf.id, direction);
	if (next !== null) focusPane(pane.tabId, next);
}

/** Alt+Shift+arrow: the nearest divider moves that way, as far as the mouse could drag it. */
function resizeFocusedPane(direction: PaneDirection): void {
	const pane = focusedPane();
	if (pane === null) return;
	const change = resizeTowards(pane.root, pane.leaf.id, direction);
	if (change !== null) layout.updateRatio(change.path, change.ratio);
}

/**
 * Ctrl+Shift+W: the focused pane closes as its own "Close Pane" closes it — a
 * live terminal keeps running, an ended one is deleted unless the setting keeps
 * it, an empty pane gives its room to its neighbour. The tab's last pane closes
 * the tab, as its × does (Windows Terminal's behaviour).
 */
function closeFocusedPane(): void {
	const tab = layout.activeTab.value;
	if (tab === null) return;
	const root = layout.layouts.value[tab.id];
	if (root === null || root === undefined || root.type !== 'split') {
		onCloseTab(layout.activeTabIndex.value);
	} else {
		const pane = focusedPane();
		if (pane === null) return;
		if (pane.leaf.node.type === 'terminal') onClosePane(pane.leaf.node.channelId);
		else onRearrangeVacant(pane.leaf.node.id);
	}
	void nextTick(focusActivePane);
}

/**
 * Enter on a terminal in the list: it opens as a click opens it, and the
 * keyboard goes into its pane (#637).
 */
function onOpenChannelFromList(channelId: string): void {
	onSelectChannel(channelId);
	void nextTick(() => {
		const tab = layout.activeTab.value;
		const root = tab === null ? undefined : layout.layouts.value[tab.id];
		if (tab === null || root === null || root === undefined) return;
		const leaf = paneLeaves(root).find(
			(candidate) => candidate.node.type === 'terminal' && candidate.node.channelId === channelId,
		);
		if (leaf !== undefined) focusPane(tab.id, leaf.id);
		// Under the files panel, no terminal takes it.
		if (filesCoverPanes.value) windowPlace()?.focus();
	});
}

// ─── The side panels: hidden, folded, floating (#1560) ───────────────────────

const panelsNotifications = useNotificationStore();
/** A terminal that is not on screen has something new, and the list that would say it is not shown. */
const hiddenActivity = computed(() => {
	if (sidePanels.listShown.value) return false;
	const marked = [
		...[...panelsNotifications.activityDots].filter(([, marked]) => marked).map(([id]) => id),
		...[...panelsNotifications.bellCounts].filter(([, count]) => count > 0).map(([id]) => id),
	];
	return marked.some(
		(id) =>
			!shownChannels.value.has(id) &&
			// Marks outlive a deleted terminal: only one the window still knows counts.
			channelsStore.channelHostMap.has(id) &&
			(channelsStore.channelIndex.has(id) || channelsStore.channels.some((c) => c.id === id)),
	);
});

const panelsLabel = computed(() => {
	const shown = sidePanels.railShown.value;
	if (hiddenActivity.value)
		return copy(shown ? appMessages.hidePanelsActivity : appMessages.showPanelsActivity);
	return copy(shown ? appMessages.hidePanels : appMessages.showPanels);
});

const SIDE_PANELS = '.app-layout > .host-rail, .app-layout > .channel-sidebar';
const lastInput = useKeyboardFocus();

function keyboardInPanels(): boolean {
	return document.activeElement?.closest(SIDE_PANELS) != null;
}

function panelsButton(): HTMLElement | null {
	return document.querySelector<HTMLElement>('.panels-button button');
}

/** What had the keyboard when the panels opened over a compact window. */
let beforePanels: HTMLElement | null = null;
/** What had it when the palette opened, which is gone once its row has run. */
let beforePalette: Element | null = null;
watch(
	commandPalette.isOpen,
	(open) => {
		if (open) beforePalette = document.activeElement;
	},
	{ flush: 'sync' },
);

/** The button, its chord and the palette's row. */
function togglePanels(): void {
	if (compactPanelsOpen.value) {
		closePanelsFloat('back');
		return;
	}
	const had = keyboardInPanels();
	const active = document.activeElement;
	sidePanels.toggle();
	if (compactPanelsOpen.value) {
		const before = active?.closest('[aria-modal="true"]') ? beforePalette : active;
		beforePanels = before instanceof HTMLElement && before !== document.body ? before : null;
		void nextTick(() => {
			if (topModalDialog() === null)
				(zoneItem('sidebar') ?? zoneItem('rail') ?? zoneEntry('sidebar') ?? zoneEntry('rail'))?.focus();
		});
	} else if (had) void nextTick(() => giveLostKeyboardBack(null));
}

/** The list's own button: the arrow folds it, the pin docks it again. Its edge, dragged shut, folds it too. */
function onFoldList(folded: boolean, keyboardTo: HTMLElement | null = zoneEntry('rail')): void {
	const had = keyboardInPanels();
	sidePanels.setListFolded(folded);
	if (had && folded) void nextTick(() => giveLostKeyboardBack(keyboardTo));
}

/**
 * Close what floats, if anything does. The keyboard, when it was in there, goes `back` to what it
 * came from, or is left to the caller, which has a place for it.
 */
function closePanelsFloat(keyboard: 'back' | 'leave'): void {
	if (panelsFloat.value === 'none') return;
	const before = compactWindow.value ? (beforePanels ?? panelsButton()) : zoneEntry('rail');
	const active = document.activeElement;
	// In the palette too: it closes with its row, and gives the keyboard back to what opened it.
	const had = keyboardInPanels() || active === document.body ||
		active?.closest('[aria-modal="true"]') != null;
	beforePanels = null;
	sidePanels.closeFloating();
	if (keyboard === 'back' && had)
		void nextTick(() => giveLostKeyboardBack(before, panelsButton));
}

// The window changed form, and what floated has closed.
watch(
	compactWindow,
	() => {
		beforePanels = null;
		if (keyboardInPanels()) void nextTick(() => giveLostKeyboardBack(null));
	},
	{ flush: 'sync' },
);

// The files panel opened, by a drag or by the writer's: it is not to open behind the veil.
watch(filesPanelShown, (shown) => {
	if (shown && compactPanelsOpen.value) closePanelsFloat('back');
});

/** A press beside a floating list closes it, and does what it does as well. */
function onMainPressed(): void {
	if (panelsFloat.value !== 'list') return;
	const had = keyboardInPanels();
	closePanelsFloat('leave');
	// Nothing takes the keyboard on a press that lands on no control.
	if (had) window.addEventListener('pointerup', () => giveLostKeyboardBack(null), { once: true });
}

/** So does the keyboard, taken there. */
function onMainFocused(): void {
	if (panelsFloat.value === 'list') closePanelsFloat('leave');
}

/** In a compact window, Tab goes round the open panels and the button that closes them. */
function trapTabInPanels(event: KeyboardEvent): boolean {
	if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return false;
	const stops = [
		...[...document.querySelectorAll(SIDE_PANELS)].flatMap((panel) => tabbables(panel)),
		panelsButton(),
	].filter((el) => el !== null);
	const at = stops.findIndex((el) => el === document.activeElement);
	const edge = event.shiftKey ? 0 : stops.length - 1;
	if (at === -1 ? keyboardInPanels() : at !== edge) return false;
	event.preventDefault();
	stops.at(event.shiftKey ? -1 : 0)?.focus();
	return true;
}

/** A terminal was asked for by a finger: the keyboard waits on the button, or a phone's comes up. */
function keepKeyboardOnButton(): void {
	panelsButtonKeepsKeyboard.value = true;
	panelsButton()?.focus();
}
const panelsButtonKeepsKeyboard = ref(false);

function onListRowPressed(channelId: string): void {
	if (panelsFloat.value === 'none') {
		onSelectChannel(channelId);
		return;
	}
	closePanelsFloat('leave');
	if (compactWindow.value) {
		keepKeyboardOnButton();
		onSelectChannel(channelId);
	} else onOpenChannelFromList(channelId);
}

function onListRowEntered(channelId: string): void {
	closePanelsFloat('leave');
	onOpenChannelFromList(channelId);
}

/** Another command of the list that shows a terminal: what floats closes as it starts. */
function showTerminalFromPanels(show: () => void): void {
	const floated = panelsFloat.value !== 'none';
	const byKeyboard = lastInput.value !== null;
	closePanelsFloat('leave');
	if (floated && compactWindow.value && !byKeyboard) keepKeyboardOnButton();
	show();
	// Its pane takes the keyboard by itself once its terminal is there; until then, the window's place.
	if (floated && (!compactWindow.value || byKeyboard))
		void nextTick(() => {
			if (!filesCoverPanes.value) focusActivePane();
			giveLostKeyboardBack(null);
		});
}

/**
 * Handle host modal save — refresh the host list and close the modal.
 */
function onHostSaved(_host: Host): void {
	showHostModal.value = false;
	editingHost.value = null;
	void hostsStore.fetchHosts();
}

/**
 * Handle right-click on a host badge in the rail.
 * Stores position + hostId for the context menu component.
 */
function onHostContextMenu(payload: { hostId: string; event: MouseEvent }): void {
	hostContextMenu.value = {
		hostId: payload.hostId,
		x: payload.event.clientX,
		y: payload.event.clientY,
	};
}

function closeSshPorts(): void {
	const id = sshPortsHostId.value;
	sshPortsHostId.value = null;
	void nextTick(() => {
		const badge = [...document.querySelectorAll<HTMLElement>('.badge-wrapper[data-host-id]')]
			.find((element) => element.dataset.hostId === id);
		giveLostKeyboardBack(badge ?? null);
	});
}

/**
 * Handle right-click on a group header in the rail.
 */
function onGroupContextMenu(payload: { groupId: string; groupName: string; event: MouseEvent }): void {
	groupContextMenu.value = {
		groupId: payload.groupId,
		groupName: payload.groupName,
		x: payload.event.clientX,
		y: payload.event.clientY,
	};
}

function onRailContextMenu(payload: { x: number; y: number }): void {
	railContextMenu.value = { x: payload.x, y: payload.y };
}

function onAddGroupFromRail(): void {
	railContextMenu.value = null;
	hostGroupDialogError.value = null;
	createGroupDialogVisible.value = true;
}

async function onCreateGroupConfirmed(name?: string): Promise<void> {
	if (!name?.trim()) return;
	hostGroupDialogError.value = null;
	hostGroupDialogError.value = await whyRefused(hostsStore.createHostGroup(name.trim()), language.locale);
	if (hostGroupDialogError.value !== null) return;
	createGroupDialogVisible.value = false;
	await hostsStore.fetchHosts();
}

// ─── Context menu action handlers ─────────────────────────────────────────

function onEditHost(hostId: string): void {
	const host = hostsStore.hosts.find((h) => h.id === hostId) ?? null;
	editingHost.value = host;
	showHostModal.value = true;
}

function onDeleteHost(hostId: string): void {
	deleteHostId.value = hostId;
}

/**
 * Connect the host, without opening a terminal (#648). The hub answers at
 * once: its questions come to this window, and the rail shows the rest.
 */
async function onConnectHost(hostId: string): Promise<void> {
	try {
		const answer = await hostsStore.connectHost(hostId);
		if (!answer.ok) toastStore.show('error', hostConnectionFailure(answer, language.locale));
	} catch (err) {
		toastStore.show('error', hubUnreachable(err, language.locale));
	}
}

/**
 * "Keep the agent left here and connect" (#701): what comes of it arrives as
 * any Connect's does, a failure as an ERROR toast.
 */
async function onKeepAgent(hostId: string): Promise<void> {
	try {
		const answer = await hostsStore.connectHost(hostId, { daemonOnly: true });
		if (!answer.ok) toastStore.show('error', hostConnectionFailure(answer, language.locale));
	} catch (err) {
		toastStore.show('error', hubUnreachable(err, language.locale));
	}
}

function onReconnectHost(hostId: string): Promise<void> {
	return closeHostConnection(hostId, 'reconnect');
}

async function onStopAgent(hostId: string): Promise<void> {
	const label = hostsStore.hosts.find((h) => h.id === hostId)?.label ?? copy(terminalMessages.thisHost);
	try {
		const result = await stopAgentWithConsent(label, {
			post: (body) => hostsStore.stopKeepingAgent(hostId, body),
			confirm: askToConfirm,
		}, language);
		if (result.kind === 'failed') toastStore.show('error', result.message);
		if (result.kind === 'done') {
			hostsStore.replaceCachedHost(result.outcome.host);
			if (result.outcome.outcome === 'disabled_not_stopped' && result.outcome.message) {
				toastStore.show('error', runtimeErrorText(language.locale, { detail: result.outcome.message }, runtimeErrorMessages.agentStillRunning));
			}
		}
	} catch (err) {
		toastStore.show('error', hubUnreachable(err, language.locale));
	}
}

/**
 * Update the agent serving a host (#1185): asked first, since the agent's
 * terminals end with it; the hub's own wider questions follow its answer.
 */
async function onReplaceAgent(hostId: string): Promise<void> {
	const host = hostsStore.hosts.find((h) => h.id === hostId);
	const outdated = hostsStore.getOutdatedAgent(hostId);
	if (!host || outdated === null) return;
	try {
		if (!(await askToConfirm(replaceAgentQuestion(host.label, outdated, language.locale)))) return;
		let refused = false;
		let declined = false;
		const message = await replaceAgentWithConsent({
			post: async (consent) => {
				const response = await hubFetch(`${hubBaseUrl()}/api/hosts/${hostId}/agent/replace`, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${authStore.token ?? ''}`,
					},
					body: JSON.stringify(consent),
				});
				refused = !response.ok;
				return {
					ok: response.ok,
					status: response.status,
					body: (await response.json()) as ReplaceAgentResponse['body'],
				};
			},
			confirm: async (question) => {
				const yes = await askToConfirm({
					title: copy(appMessages.replaceAgent, { host: host.label }),
					message: question,
					confirmLabel: copy(appMessages.replace),
				});
				declined = !yes;
				return yes;
			},
		}, language.locale, language.formatLocale);
		// A refusal of the hub is an error; a no to its question is only said.
		toastStore.show(refused && !declined ? 'error' : 'info', message);
	} catch (err) {
		toastStore.show('error', hubUnreachable(err, language.locale));
	}
}

function onDisconnectHost(hostId: string): Promise<void> {
	return closeHostConnection(hostId, 'disconnect');
}

/**
 * Reconnect or Disconnect a host (#648): asked first when terminals would
 * end (only a host with no daemon to keep them says so) or when uploads to the
 * host or downloads from it would stop (#833, #840).
 */
async function closeHostConnection(hostId: string, action: HostConnectionAction): Promise<void> {
	const label = hostsStore.hosts.find((h) => h.id === hostId)?.label ?? copy(terminalMessages.thisHost);
	try {
		const result = await closeConnectionWithConsent(action, label, {
			post: (force) =>
				action === 'reconnect'
					? hostsStore.reconnectHost(hostId, force)
					: hostsStore.disconnectHost(hostId, force),
			confirm: askToConfirm,
		}, language);
		if (result.kind === 'failed') toastStore.show('error', result.message);
	} catch (err) {
		toastStore.show('error', hubUnreachable(err, language.locale));
	}
}

function onNewGroupForHost(hostId: string): void {
	// Open the host modal in edit mode so the user can set a new group
	onEditHost(hostId);
}

function onRenameGroup(groupId: string): void {
	const group = hostsStore.hostGroups.find((g) => g.id === groupId) ?? null;
	if (!group) return;
	hostGroupDialogError.value = null;
	renameGroupId.value = groupId;
	renameGroupCurrentName.value = group.name;
}

async function onRenameGroupConfirmed(newName?: string): Promise<void> {
	const id = renameGroupId.value;
	if (!id || !newName?.trim()) return;
	hostGroupDialogError.value = null;
	hostGroupDialogError.value = await whyRefused(hostsStore.renameHostGroup(id, newName.trim()), language.locale);
	if (hostGroupDialogError.value !== null) return;
	renameGroupId.value = null;
}

function onDeleteGroup(groupId: string): void {
	const group = hostsStore.hostGroups.find((g) => g.id === groupId) ?? null;
	if (!group) return;
	hostGroupDialogError.value = null;
	deleteGroupId.value = groupId;
	deleteGroupCurrentName.value = group.name;
}

async function onDeleteGroupConfirmed(): Promise<void> {
	const id = deleteGroupId.value;
	if (!id) return;
	hostGroupDialogError.value = null;
	hostGroupDialogError.value = await whyRefused(hostsStore.deleteHostGroup(id), language.locale);
	if (hostGroupDialogError.value !== null) return;
	deleteGroupId.value = null;
	await hostsStore.fetchHosts();
}

// ─── Channel-group handlers ─────────────────────────────────────

function onSidebarContextMenu(event: MouseEvent): void {
	sidebarContextMenu.value = { x: event.clientX, y: event.clientY };
}

function onAddChannelGroupFromSidebar(): void {
	sidebarContextMenu.value = null;
	createChannelGroupDialogVisible.value = true;
}

/**
 * Delete these ended terminals and their history, once asked (#1479): those the question counts,
 * less any this window heard run again while it was open, even one that has ended since. The hub
 * checks the end this window knows. For a terminal listed ended when the window opened, it knows
 * none, and only its connection tells of a new run: cut meanwhile, that terminal stays.
 */
async function onPurgeDead(channelIds: string[]): Promise<void> {
	const ends = new Map(channelIds.map((id) => [id, channelsStore.recordedEndId(id)]));
	let cut = !sessionStore.connected;
	const stopWatching = watch(
		() => sessionStore.connected,
		(connected) => {
			if (!connected) cut = true;
		},
		{ flush: 'sync' },
	);
	const one = isSingular(language.locale, ends.size);
	const confirmed = await askToConfirm({
		title: copy(one ? confirmationMessages.clearOne : confirmationMessages.clearMany, {
			count: formatCount(language.formatLocale, ends.size),
		}),
		message: copy(one ? confirmationMessages.clearOneLoss : confirmationMessages.clearManyLoss),
		confirmLabel: copy(confirmationMessages.delete),
	});
	stopWatching();
	if (!confirmed) return;
	const same = channelIds.filter((id) => {
		const end = ends.get(id);
		if (end === undefined && cut) return false;
		return channelsStore.statusOf(id) === 'dead' && channelsStore.recordedEndId(id) === end;
	});
	if (same.length === 0) return;
	// A tab closes once the hub has deleted every terminal it shows: a purge it
	// refused, or a terminal brought back meanwhile, leaves its tab (#1117).
	const purged = new Set(await channelsStore.purgeDeadChannels(same));
	if (purged.size === 0) return;
	// Iterate tabs in reverse so indices stay stable as we close
	for (let i = layout.tabs.value.length - 1; i >= 0; i--) {
		const tab = layout.tabs.value[i];
		if (!tab) continue;
		const root = layout.layouts.value[tab.id];
		if (root !== null && root !== undefined) {
			const termIds = collectTerminalChannelIds(root);
			if (termIds.length > 0 && termIds.every((id) => purged.has(id))) {
				layout.closeTab(i);
			}
		}
	}
}

/**
 * Close a tab, and with it the dead terminals it was showing.
 *
 * A live terminal keeps running when its tab goes: that is the promise of the
 * thing, and the tab can be opened again from the sidebar. A dead one has
 * nothing left to come back to, and leaving it listed is how a sidebar fills
 * with terminals nobody will ever look at again — so closing its tab deletes
 * it, and its scrollback goes too, unless Settings › Terminal says to keep
 * ended terminals in the sidebar. That setting is the answer; nothing is asked
 * here any more (#574).
 */
function onCloseTab(index: number): void {
	const tab = layout.tabs.value[index];
	const root = tab ? layout.layouts.value[tab.id] : undefined;
	const deadIds =
		root === null || root === undefined
			? []
			: collectTerminalChannelIds(root).filter((id) => channelsStore.statusOf(id) === 'dead');

	layout.closeTab(index);
	const keep = endedPrefs(configStore.uiConfig.panes).keepEnded;
	for (const id of endedToDelete(deadIds, keep)) void channelsStore.deleteChannel(id);
}

/**
 * "Kill Terminal": ends the shell and everything started in it, which nothing
 * brings back, so the window asks first unless told not to again. The terminal
 * then stays listed as dead, with "Delete" to purge it.
 */
function onKillChannel(channelId: string): void {
	const channel = channelsStore.channels.find((c) => c.id === channelId);
	if (!channel || channel.status === 'dead') return;
	const kill = () => void channelsStore.killChannel(channelId);
	if (shouldSkipConfirm('ConfirmKill')) {
		kill();
		return;
	}
	confirmDialog.value = {
		visible: true,
		title: copy(appMessages.killTerminal, { name: channel.displayTitle ?? DEFAULT_CHANNEL_NAME }),
		message: copy(appMessages.killTerminalPrompt),
		confirmLabel: copy(appMessages.kill),
		action: kill,
		actionKey: 'ConfirmKill',
		showRemember: true,
	};
}

async function onDeleteChannel(channelId: string): Promise<void> {
	// Its tab goes once the hub deleted it: one it refused, being started
	// again meanwhile, keeps its tab (#1117, #1118).
	if (!(await channelsStore.deleteChannel(channelId))) return;
	// Close the tab if this channel is its only terminal pane
	const tabId = layout.findTabForChannel(channelId);
	if (tabId !== null) {
		const root = layout.layouts.value[tabId];
		if (root !== null && root !== undefined) {
			const termIds = collectTerminalChannelIds(root);
			if (termIds.length === 1 && termIds[0] === channelId) {
				const idx = layout.tabs.value.findIndex((t) => t.id === tabId);
				if (idx !== -1) layout.closeTab(idx);
			}
		}
	}
}

async function onCreateChannelGroupConfirmed(name?: string): Promise<void> {
	createChannelGroupDialogVisible.value = false;
	if (!name?.trim()) return;
	await channelsStore.addGroup(name.trim());
}

/**
 * Called by PairingScreen when it has obtained a new token and
 * successfully completed WS AUTH. We just clear authFailed —
 * the session store will already be authenticated.
 */
async function onAuthenticated(): Promise<void> {
	postAuthLoading.value = true;
	try {
		await initAssetAccess(authStore.token);
		await configStore.loadFonts();
		await configStore.loadProfile();
		await configStore.loadUiConfig();
		// Auto-switch watcher fires here — if enabled, OS preference wins.
		await themeStore.reloadAppearance();
		await hostsStore.fetchHosts();
		// The own theme of the terminal in front, or of its host, which the terminals' index tells.
		// Learning the host makes it be asked for too, unawaited, and the latest asked counts.
		await channelsStore.fetchChannelIndex();
		await nextTick();
		if (terminalInFront.value !== null) await applyCascadeTheme(terminalInFront.value);
	} catch (err) {
		console.error('[App] post-pairing init failed:', err);
	} finally {
		postAuthLoading.value = false;
		appReady.value = true;
	}
}

/**
 * "+" button in the tab bar: open a pending tab whose TerminalPane
 * will handle the actual SPAWN with correct terminal dimensions.
 */
/** The selected host's name, for the empty pane's "Open a terminal" button. */
const activeHostLabel = computed(() => {
	const hostId = channelsStore.activeHostId;
	if (hostId === null) return null;
	return hostsStore.hosts.find((host) => host.id === hostId)?.label ?? null;
});

function onAddTab(): void {
	const hostId = channelsStore.activeHostId;
	if (hostId === null) return;
	openPendingTab(hostId);
}

/**
 * The tab bar's "+" (#625). With the bar showing one host's tabs, a new tab is
 * a terminal on that host; with every host's tabs on it, a new tab asks which
 * host, in its one pane.
 */
function onNewTab(): void {
	if (newTabOpens(configStore.uiConfig.tabs) === 'picker') {
		layout.openVacantTab();
		return;
	}
	onAddTab();
}

/**
 * Rename a tab (and its channel) via inline edit in the tab bar.
 */
function onRenameTab(channelId: string, title: string): void {
	channelsStore.renameChannel(channelId, title);
}

/**
 * Close all tabs the bar shows, but protect each host's welcome tab (if any).
 * Shows confirmation dialog if configured (default: true).
 */
function onCloseAll(): void {
	const closingCount = layout.allToClose(channelsStore.isWelcome).length;

	if (
		closingCount > 0 &&
		configStore.uiConfig.tabs?.confirmCloseAll !== false &&
		!shouldSkipConfirm('ConfirmCloseAll')
	) {
		confirmDialog.value = {
			visible: true,
			title: copy(closingCount === 1 ? appMessages.closeOneTab : appMessages.closeTabs, { count: closingCount }),
			message: copy(appMessages.runningTerminalsContinue),
			confirmLabel: copy(appMessages.close),
			action: () => layout.closeAll(channelsStore.isWelcome),
			actionKey: 'ConfirmCloseAll',
			showRemember: true,
		};
	} else {
		layout.closeAll(channelsStore.isWelcome);
	}
}

/**
 * Close all tabs except the one at the given index.
 * Shows confirmation dialog if configured (default: true).
 */
function onCloseOthers(keepIndex: number): void {
	const closingCount = layout.othersToClose(keepIndex).length;
	// By id: a tab before it can close while the question is asked.
	const keptId = layout.tabs.value[keepIndex]?.id;

	if (
		closingCount > 0 &&
		configStore.uiConfig.tabs?.confirmCloseOthers !== false &&
		!shouldSkipConfirm('ConfirmCloseOthers')
	) {
		confirmDialog.value = {
			visible: true,
			title: copy(closingCount === 1 ? appMessages.closeOneOtherTab : appMessages.closeOtherTabs, { count: closingCount }),
			message: copy(appMessages.runningTerminalsContinue),
			confirmLabel: copy(appMessages.close),
			action: () => layout.closeOthers(layout.tabs.value.findIndex((tab) => tab.id === keptId)),
			actionKey: 'ConfirmCloseOthers',
			showRemember: true,
		};
	} else {
		layout.closeOthers(keepIndex);
	}
}

/**
 * Toggle a channel as the welcome tab for its host.
 * If the channel is already the welcome tab, unset it; otherwise set it.
 */
async function onSetWelcome(channelId: string): Promise<void> {
	const hostId = channelsStore.channelHostMap.get(channelId) ?? channelsStore.activeHostId;
	if (hostId === null) return;

	if (channelsStore.isWelcome(channelId)) {
		await channelsStore.clearWelcomeChannel(hostId);
	} else {
		await channelsStore.setWelcomeChannel(hostId, channelId);
	}
}

/** Split the pane the keyboard is in, which may not be the active one: Tab goes from one to another. */
function splitFocused(
	pane: { tabId: string; leaf: PaneLeaf },
	channelId: string,
	direction: 'horizontal' | 'vertical',
): void {
	layout.setActivePaneId(pane.tabId, pane.leaf.id);
	onSplit(channelId, direction, pane.tabId);
}

/**
 * Split a pane. The second pane opens as a vacant slot — the user picks
 * or spawns a channel via the VacantPane picker. The tab split comes to the front, with the
 * keyboard in its terminal: a tab's menu can split one that was behind.
 */
function onSplit(
	existingChannelId: string,
	direction: 'horizontal' | 'vertical',
	tabId = layout.activeTab.value?.id,
): void {
	const limit = configStore.uiConfig.panes?.maxPanes ?? MAX_PANE_COUNT;
	// Refused in silence, a split at the limit looked like a menu item that did
	// nothing; and the limit it met was a constant, whatever Settings said.
	const outcome = layout.splitPane(existingChannelId, direction, limit, tabId);
	if (outcome === 'split') {
		layout.setActiveTab(layout.tabs.value.findIndex((tab) => tab.id === tabId));
	}
	if (outcome === 'at-limit') {
		toastStore.show(
			'info',
			copy(limit === 1 ? appMessages.paneLimitOne : appMessages.paneLimit, { count: limit }),
		);
	}
}

/**
 * Called by PaneLayout when a TerminalPane completes a deferred spawn.
 * Patches the layout tree to replace the temp ID with the real channel ID. In the
 * active pane, the new channel is then the selected one, as any terminal there is:
 * one started in another tab or pane takes neither the front (#1238) nor the pane
 * in use.
 */
function onChannelSpawned(tempId: string, realId: string): void {
	layout.replaceChannelId(tempId, realId);
	// Refresh channel list so the new channel (after respawn) appears in the sidebar.
	if (channelsStore.activeHostId) {
		void channelsStore.fetchChannels(channelsStore.activeHostId);
	}
}

/**
 * Close a single pane: collapse the split and give space to the sibling.
 * If the pane is the root (no split parent), it becomes a vacant slot (INV-04).
 * INV-03: closing never kills the terminal — channel keeps running.
 *
 * `ended` comes from a pane that knows its terminal has ended — its overlay,
 * or the setting acting for it — and says whether to keep it listed.
 */
function onClosePane(channelId: string, ended?: { keep: boolean }): void {
	// A live terminal keeps running when its pane goes — it can be put back in
	// one from the sidebar. A dead one has nothing to come back to, and closing
	// it while leaving it listed is what made "Close" feel like it did nothing:
	// it is deleted, unless "Keep ended terminals in the sidebar" says to keep
	// it. Nothing is asked (#574).
	const hasEnded = ended !== undefined || channelsStore.statusOf(channelId) === 'dead';
	layout.closePane(channelId);
	if (!hasEnded) return;
	const keep = ended?.keep ?? endedPrefs(configStore.uiConfig.panes).keepEnded;
	for (const id of endedToDelete([channelId], keep)) void channelsStore.deleteChannel(id);
}

/**
 * Detach a pane: replace it with a vacant slot without collapsing the split.
 * The channel/PTY keeps running. INV-03: detach never kills the terminal.
 */
function onDetachPane(channelId: string): void {
	layout.detachPane(channelId);
}

/**
 * Fill a vacant slot with an existing channel.
 */
function onFillVacant(vacantId: string, channelId: string): void {
	const tabId = fillEmptyPane(vacantId, channelId);
	followFilledPane(tabId, channelId, channelsStore.channelHostMap.get(channelId));
}

/**
 * Spawn a new terminal in a vacant slot, on the host its picker chose (#625).
 */
function onNewTerminalVacant(vacantId: string, hostId: string): void {
	const tempId = generateId();
	channelsStore.registerPendingSpawn(tempId, hostId);
	followFilledPane(fillEmptyPane(vacantId, tempId), tempId, hostId);
}

/**
 * Fill an empty pane, which becomes the active one — unless the keyboard is in
 * the active pane, elsewhere: a host that took time to connect fills the pane
 * it was chosen in without taking the one in use (#1379).
 */
function fillEmptyPane(vacantId: string, channelId: string): string | null {
	const inFront = layout.activeTab.value?.id;
	const holder = document.activeElement?.closest('[data-pane-id]')?.getAttribute('data-pane-id');
	const inUse =
		inFront !== undefined && holder !== vacantId && holder === layout.activePaneIds.value[inFront]
			? holder
			: null;
	const tabId = layout.fillVacant(vacantId, channelId);
	if (inUse && tabId !== null && tabId === inFront) layout.setActivePaneId(tabId, inUse);
	return tabId;
}

/**
 * With the bar showing one host's tabs, the tab in front taking a terminal on
 * another host, and none left on the host in view, would leave the bar under
 * the user's eyes: that host comes into view with it, as from the palette (#625).
 */
function followFilledPane(tabId: string | null, channelId: string, hostId: string | undefined): void {
	if (tabId === null) return;
	const root = layout.layouts.value[tabId];
	const others = root ? collectTerminalChannelIds(root).filter((id) => id !== channelId) : [];
	const host = hostToBringIntoView({
		tabs: configStore.uiConfig.tabs,
		inFront: tabId === layout.activeTab.value?.id,
		hostId,
		hostInView: channelsStore.activeHostId,
		otherTerminalHosts: others.map((id) => channelsStore.channelHostMap.get(id)),
		otherTerminalStartingHere: others.some((id) => channelsStore.pendingHostOf(id) === channelsStore.activeHostId),
	});
	if (host !== null) bringIntoViewWithTab(host, tabId);
}

/** "Add a host" in an empty pane's picker. */
function onAddHostFromPane(): void {
	editingHost.value = null;
	showHostModal.value = true;
}

/**
 * Remove a vacant pane slot and give its space to the sibling.
 */
function onRearrangeVacant(vacantId: string): void {
	layout.rearrangeVacant(vacantId);
}

/**
 * Handle cross-tab pane DnD: move sourceChannelId into the target tab.
 * Validates max-4-panes (for non-center drops) before delegating to layout.
 */
function onDropPane(sourceChannelId: string, targetPaneId: string, targetTabId: string, zone: DropZone): void {
	// For non-center zone, check max panes in target tab
	if (zone !== 'center') {
		const targetRoot = layout.layouts.value[targetTabId];
		if (targetRoot && countPanes(targetRoot) >= 4) return;
	}
	layout.movePaneTo(sourceChannelId, targetPaneId, targetTabId, zone);
}

/**
 * Open the Configure Command dialog for a channel.
 */
function onConfigureCommand(channelId: string): void {
	configureChannelId.value = channelId;
	showConfigureDialog.value = true;
}

/**
 * Handle tab-bar drop: move a pane out to its own new tab.
 */
function onMoveToNewTab(sourceChannelId: string, insertAtIndex: number): void {
	layout.moveToNewTab(sourceChannelId, insertAtIndex);
}

/**
 * Sidebar context menu: open a channel in a new tab.
 */
function onSidebarOpenNewTab(channelId: string): void {
	layout.openTab(channelId);
	channelsStore.selectChannel(channelId);
}

/**
 * Sidebar context menu: open a channel in the current (active) tab,
 * replacing whatever is there.
 */
function onSidebarOpenCurrentTab(channelId: string): void {
	const activeTab = layout.activeTab.value;
	if (activeTab === null) {
		// No active tab — just open a new one
		layout.openTab(channelId);
		channelsStore.selectChannel(channelId);
		return;
	}
	// Replace the active pane's channel in the active tab
	const activeChId = layout.getActiveChannelId(activeTab.id);
	if (activeChId !== null) {
		layout.replaceChannelId(activeChId, channelId);
		channelsStore.selectChannel(channelId);
	} else {
		layout.openTab(channelId);
		channelsStore.selectChannel(channelId);
	}
}

// ---------------------------------------------------------------------------
// Multi-pane search (SC-11, SC-12)
// ---------------------------------------------------------------------------

/** The pane of a tab the keyboard goes to: the one used last, else its first. */
function activePaneOf(tabId: string): string | null {
	const root = layout.layouts.value[tabId];
	if (root === null || root === undefined) return null;
	return layout.activePaneIds.value[tabId] ?? findFirstLeafPaneId(root);
}

/**
 * Whether the active pane needs telling from others: a tab showing two terminals or more, one
 * whose shell has yet to start not being one.
 */
function tabHasSeveralTerminals(tabId: string): boolean {
	const root = layout.layouts.value[tabId];
	if (root === null || root === undefined) return false;
	const started = (id: string) => channelsStore.pendingHostOf(id) === undefined;
	return collectTerminalChannelIds(root).filter(started).length > 1;
}

/**
 * Check if a tab has multiple panes (SC-12: scope toggle visibility).
 */
function tabHasMultiplePanes(tabId: string): boolean {
	const root = layout.layouts.value[tabId];
	if (root === null || root === undefined) return false;
	return countPanes(root) > 1;
}

/**
 * Broadcast search query to all panes in the active tab.
 */
function onSearchAllPanes(query: string): void {
	multiPaneSearch.searchAll(query, layout.layout.value);
}

/**
 * Navigate to next match across all panes (SC-11).
 */
function onFindNextAll(currentChannelId: string): void {
	multiPaneSearch.findNextAll(currentChannelId, layout.layout.value);
}

/**
 * Navigate to previous match across all panes.
 */
function onFindPreviousAll(currentChannelId: string): void {
	multiPaneSearch.findPreviousAll(currentChannelId, layout.layout.value);
}

/**
 * Handle focus-pane events from PaneLayout (bubbled up from TerminalPane).
 * Updates the activePaneId for the tab so getActiveChannelId() works correctly.
 */
function onFocusPane(tabId: string, paneId: string): void {
	layout.setActivePaneId(tabId, paneId);
}

// Set up the focus-pane callback for cross-pane search navigation (SC-11).
// When multi-pane search needs to focus a different pane, we could implement
// pane focusing here. For MVP, the match indicator shows which pane has the
// match — actual terminal focus would require a ref registry.
// TODO: Implement pane focus for SC-11 (requires TerminalPane ref registry)
</script>

<style>
/* Global reset — applied to document root */
*,
*::before,
*::after {
	box-sizing: border-box;
}

html,
body,
#app {
	margin: 0;
	padding: 0;
	height: 100%;
	overflow: hidden;
	font-family: system-ui, -apple-system, sans-serif;
	font-size: 13px;
	background: transparent;
}

.app-root {
	height: 100%;
	display: flex;
	flex-direction: column;
	position: relative;
	overflow: hidden;
	background: var(--nt-ground);
	isolation: isolate;
}

.app-root--transparent {
	background: transparent;
}

.window-wallpaper {
	position: absolute;
	inset: 0;
	z-index: 0;
	overflow: hidden;
	pointer-events: none;
}

.window-wallpaper__bg,
.window-wallpaper__dim {
	position: absolute;
	inset: 0;
	pointer-events: none;
}

.window-wallpaper__bg {
	z-index: 0;
}

.window-wallpaper__dim {
	z-index: 1;
}

.window-wallpaper-fade-enter-from,
.window-wallpaper-fade-leave-to {
	opacity: 0;
}

.app-layout {
	/* Set from script on this element (layoutStyle), unset until then, which
	   the columns answer with their defaults. Declared for the linter (#936). */
	--rail-w: initial;
	--sidebar-w: initial;
	--float-rail-w: initial;
	--float-list-w: initial;
	--top-bar-h: 32px;
	display: grid;
	grid-template-columns: var(--rail-w, 48px) var(--sidebar-w, 200px) 1fr;
	/* The second row is the key hints' (#639), under the rail and the list only: the terminals
	   take both rows, so the strip coming and going never resizes one. */
	grid-template-rows: minmax(0, 1fr) auto;
	flex: 1;
	min-height: 0;
	background: transparent;
	color: var(--nt-fg);
	position: relative;
	z-index: 1;
}

.app-layout > .host-rail {
	grid-column: 1;
	grid-row: 1;
}

.app-layout > .channel-sidebar {
	grid-column: 2;
	grid-row: 1;
}

.app-layout > .terminal-main {
	grid-column: 3;
	grid-row: 1 / span 2;
}

.app-layout > .zone-key-hints {
	grid-column: 1 / span 2;
	grid-row: 2;
	min-width: 0;
	background: rgba(var(--nt-ground-rgb), var(--nt-sidebar-alpha));
}

/* The button that hides the side panels, and the tabs beside it (#1560). What floats starts under
   this row, so that the button stays in sight. */
.top-bar {
	flex: none;
	display: flex;
	height: var(--top-bar-h);
	background: rgba(var(--nt-ground-rgb), var(--nt-tab-bar-alpha));
}

.top-bar > .tab-bar {
	flex: 1;
	min-width: 0;
	background: transparent;
}

.panels-button {
	flex: none;
	display: flex;
	align-items: center;
	padding: 0 4px;
}

.panels-button .panels-button__control {
	position: relative;
}

.panels-button__dot {
	position: absolute;
	top: 1px;
	right: 1px;
	width: 8px;
	height: 8px;
	border-radius: 50%;
	background: var(--nt-blue);
	box-shadow: 0 0 0 2px var(--nt-ground);
}

@media (forced-colors: active) {
	.panels-button__dot {
		background: Highlight;
	}
}

/* Out of the columns: it covers what is beside it and resizes nothing. Over every layer of the
   panes and of the files panel. */
.app-layout > .floating-panel {
	position: absolute;
	grid-area: auto;
	z-index: 110;
	top: var(--top-bar-h);
	bottom: 0;
	left: 0;
	width: var(--float-rail-w);
	height: auto;
	background: var(--nt-ground);
	animation: floating-panels-in 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.app-layout > .channel-sidebar.floating-panel {
	left: var(--float-rail-w);
	width: var(--float-list-w);
	border-right: 1px solid var(--nt-border);
	box-shadow: var(--nt-shadow);
}

/* Both slide in from the window's edge; the list alone, from the rail's, without crossing it. */
.app-layout:not(.app-layout--compact) > .channel-sidebar.floating-panel {
	animation-name: floating-list-in;
}

@keyframes floating-panels-in {
	from {
		transform: translateX(calc(-1 * (var(--float-rail-w) + var(--float-list-w))));
	}
}

@keyframes floating-list-in {
	from {
		transform: translateX(-100%);
		clip-path: inset(0 -40px 0 100%);
	}
	to {
		transform: none;
		clip-path: inset(0 -40px 0 0);
	}
}

@media (prefers-reduced-motion: reduce) {
	.app-layout > .floating-panel,
	.app-layout:not(.app-layout--compact) > .channel-sidebar.floating-panel {
		animation: none;
	}
}

.panels-veil {
	position: absolute;
	inset: 0;
	z-index: 105;
	padding: 0;
	border: 0;
	background: var(--nt-overlay);
}

/* A compact window: everything of the panels, and the button, is large enough for a finger. */
.app-layout.app-layout--compact {
	--top-bar-h: 44px;
}

.app-layout--compact .panels-button {
	position: relative;
	z-index: 106;
	padding: 0;
	background: var(--nt-ground);
}

.app-layout.app-layout--compact .panels-button .panels-button__control,
.app-layout.app-layout--compact .sidebar-header .app-button,
.app-layout.app-layout--compact .tab-bar__add-group .app-button,
.app-layout.app-layout--compact .sidebar-list .app-button--icon,
.app-layout.app-layout--compact .sidebar-footer .app-button--icon {
	width: 44px;
	height: 44px;
}

.app-layout.app-layout--compact .panels-button__dot {
	top: 9px;
	right: 9px;
}

.app-layout.app-layout--compact .channel-sidebar .channel-item,
.app-layout.app-layout--compact .channel-sidebar .group-header,
.app-layout.app-layout--compact .host-rail .group-header,
.app-layout.app-layout--compact .sidebar-list .app-button,
.app-layout.app-layout--compact .sidebar-footer .app-button,
.app-layout.app-layout--compact .host-rail .rail-load-error-retry {
	min-width: 44px;
	min-height: 44px;
}

.resize-handle {
	position: absolute;
	top: 0;
	bottom: 0;
	width: 6px;
	margin-left: -3px;
	cursor: col-resize;
	z-index: 20;
	transition: background 0.15s;
}

.resize-handle:hover,
.resize-handle:active {
	background: rgba(var(--nt-accent-rgb), 0.3);
}

/* One ground under everything that is not a card (#1378), each area at its own opacity: no line
   separates them. */
.host-rail {
	background: rgba(var(--nt-ground-rgb), var(--nt-host-rail-alpha));
}

.channel-sidebar {
	background: rgba(var(--nt-ground-rgb), var(--nt-sidebar-alpha));
}

.terminal-main {
	overflow: hidden;
	display: flex;
	flex-direction: column;
}

/* Below the tab bar: the panes, and the files panel beside them (#836). A floating panel or a
   sheet is placed over this box, so it covers the panes without taking their room. Its right and
   bottom edges are the ground, which the cards keep off the window's. */
.terminal-body {
	flex: 1;
	min-height: 0;
	display: flex;
	position: relative;
	overflow: hidden;
	border: 0 solid rgba(var(--nt-ground-rgb), var(--nt-tab-bar-alpha));
	border-width: 0 4px 4px 0;
}

/* Forced colours give every border the text's colour; this one is ground. */
@media (forced-colors: active) {
	.terminal-body {
		border-color: Canvas;
	}
}

.terminal-body--files-left {
	flex-direction: row-reverse;
}

.pane-area {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	display: flex;
	flex-direction: column;
	position: relative;
}

/* The gap between the panes and the docked panel, as wide as the one between two panes: dragged,
   or moved with the arrows when focused. The mouse finds it a little past its edges. */
.files-resize-handle {
	flex-shrink: 0;
	width: 4px;
	position: relative;
	z-index: 6;
	cursor: col-resize;
	background: rgba(var(--nt-ground-rgb), var(--nt-tab-bar-alpha));
	transition: background 0.15s;
}

.files-resize-handle::before {
	content: "";
	position: absolute;
	inset: 0 -3px;
}

.files-dock-spacer {
	flex-shrink: 0;
}

.files-resize-handle:hover,
.files-resize-handle:active,
.files-resize-handle:focus-visible {
	background: var(--nt-ground-mark);
	outline: none;
}

.pane-tab-container {
	display: flex;
	flex-direction: column;
	width: 100%;
	height: 100%;
	position: absolute;
	inset: 0;
}

.pane-empty {
	flex: 1;
	display: flex;
	flex-direction: column;
	gap: 8px;
	align-items: center;
	justify-content: center;
	background: rgba(var(--nt-card-rgb), var(--nt-terminal-alpha));
	color: var(--s-soft);
	font-size: 13px;
}

/* A host's name can be long: the button wraps it, inside the card. */
.pane-empty .pane-empty-action {
	height: auto;
	min-height: 36px;
	max-width: calc(100% - 32px);
	padding: 6px 16px;
	line-height: 1.4;
	white-space: normal;
	overflow-wrap: anywhere;
}

.pane-empty-hint {
	font-size: 12px;
}

body.lasterm-dragging * {
	cursor: grabbing !important;
}

/* Pairing code generator dialog */
.pairing-gen-desc {
	margin: 0 0 16px;
	color: var(--s-soft);
}

.app-loading {
	position: fixed;
	inset: 0;
	background: var(--nt-bg);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 999;
	flex: 1;
}

.app-loading-spinner {
	width: 28px;
	height: 28px;
	border: 3px solid var(--nt-border);
	border-top-color: var(--nt-accent);
	border-radius: 50%;
	animation: app-spin 0.7s linear infinite;
}

@keyframes app-spin {
	to {
		transform: rotate(360deg);
	}
}
</style>
