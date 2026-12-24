<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="host-modal"
			role="dialog"
			aria-modal="true"
			:title="t(editHost ? 'edit' : 'add')"
			:close-label="t('close')"
			:layer="10000"
			:width="520"
			@close="$emit('close')"
			@backdrop="$emit('close')"
			@keydown="onKeydown"
		>
			<!-- Host Preview (A4) -->
			<template v-if="form.label.trim()" #icon>
				<div
					class="preview-badge"
					:style="{ background: hostColor, color: readableForeground(hostColor) }"
				>
					<img
						v-if="form.iconType === 'image' && form.iconValue"
						:src="form.iconValue"
						alt=""
						class="preview-icon-img"
					/>
					<template v-else-if="form.iconType === 'emoji' && form.iconValue">
						{{ form.iconValue }}
					</template>
					<template v-else>
						{{ previewInitials }}
					</template>
				</div>
			</template>

			<div class="host-form">
				<!-- Source selector (only for add) -->
				<div v-if="!editHost" class="field">
					<div id="host-source-label">{{ t('source') }}</div>
					<div class="source-tabs" role="group" aria-labelledby="host-source-label">
						<AppButton
							kind="quiet"
							:class="['source-tab', { active: source === 'manual' }]"
							:aria-pressed="source === 'manual'"
							@click="source = 'manual'"
						>
							{{ t('manual') }}
						</AppButton>
						<AppButton
							kind="quiet"
							:class="['source-tab', { active: source === 'ssh-config' }]"
							:aria-pressed="source === 'ssh-config'"
							@click="onSelectSshConfig"
						>
							{{ t('fromSsh') }}
						</AppButton>
					</div>
				</div>

				<!-- SSH config dropdown (when source = ssh-config) -->
				<div v-if="source === 'ssh-config'" class="field">
					<label for="host-ssh-config">{{ t('sshHost') }}</label>
					<div v-if="sshConfigHasInclude" class="warning-banner text-warning">
						{{ t('sshInclude') }}
					</div>
					<select
						id="host-ssh-config"
						v-if="!loadingSshConfig"
						v-model="selectedSshConfigHost"
						class="field-select app-field"
						@change="applySshConfigEntry(selectedSshConfigHost)"
					>
						<option value="">{{ t('selectHost') }}</option>
						<option
							v-for="entry in serverHosts"
							:key="entry.name"
							:value="entry.name"
						>
							{{ entry.name }} ({{
								entry.hostname ?? t('noHostname')
							}})
						</option>
					</select>
					<span v-else class="field-hint text-soft">
						{{ t('loadingSsh') }}
					</span>
					<!-- Why the hub could not read it (#734); choosing this source again retries. -->
					<span v-if="sshConfigError" class="field-error ssh-config-error text-error" role="alert">
						{{ errorText(sshConfigError) }}
					</span>
					<AppButton
						v-if="!loadingSshConfig"
						class="batch-import-link"
						@click="$emit('batch-import')"
					>
						{{ t('batchImport') }}
					</AppButton>
				</div>

				<!-- Name -->
				<div class="field">
					<label for="host-name">{{ t('name') }}</label>
					<input
						id="host-name"
						v-model="form.label"
						type="text"
						class="field-input app-field"
						placeholder="prod-server"
						:aria-invalid="labelError !== null"
						maxlength="64"
					/>
					<span v-if="labelError" class="field-error text-error">
						{{ errorText(labelError) }}
					</span>
				</div>

				<!-- Group selector -->
				<div class="field">
					<label for="host-group">{{ t('group') }}</label>
					<div class="field-row">
						<select
							id="host-group"
							v-if="!showNewGroup"
							v-model="form.hostGroup"
							class="field-select app-field"
						>
							<option value="">{{ t('ungrouped') }}</option>
							<option
								v-for="g in groups"
								:key="g.id"
								:value="g.id"
							>
								{{ g.name }}
							</option>
						</select>
						<AppButton v-if="!showNewGroup" class="new-group" @click="showNewGroup = true">
							{{ t('newGroup') }}
						</AppButton>
						<input
							v-if="showNewGroup"
							id="host-group"
							v-model="newGroupName"
							type="text"
							class="field-input app-field"
							:placeholder="t('groupName')"
							maxlength="32"
						/>
						<AppButton v-if="showNewGroup" class="new-group-cancel" @click="showNewGroup = false">
							{{ message(language.locale, dialogActions.cancel) }}
						</AppButton>
					</div>
				</div>

				<!-- Modal Tabs (B3). The local host has no connection to set up:
				     it keeps its terminal settings and its identity (#656). -->
				<div class="modal-tabs">
					<div class="tab-headers" role="tablist">
						<button
							v-if="form.type === 'ssh'"
							id="tab-connection"
							role="tab"
							:aria-selected="activeTab === 'connection'"
							:aria-controls="'panel-connection'"
							:class="['tab-header', 'surface-row', { 'surface-row--selected': activeTab === 'connection' }]"
							@click="activeTab = 'connection'"
						>
							{{ t('connection') }}
							<span v-if="connectionTabHasError" class="tab-error-dot" />
						</button>
						<button
							id="tab-terminal"
							role="tab"
							:aria-selected="activeTab === 'terminal'"
							:aria-controls="'panel-terminal'"
							:class="['tab-header', 'surface-row', { 'surface-row--selected': activeTab === 'terminal' }]"
							@click="activeTab = 'terminal'"
						>
							{{ t('terminal') }}
						</button>
						<button
							id="tab-appearance"
							role="tab"
							:aria-selected="activeTab === 'appearance'"
							:aria-controls="'panel-appearance'"
							:class="['tab-header', 'surface-row', { 'surface-row--selected': activeTab === 'appearance' }]"
							@click="activeTab = 'appearance'"
						>
							{{ t('appearance') }}
						</button>
					</div>

					<!-- Connection tab panel -->
					<div
						v-if="form.type === 'ssh'"
						id="panel-connection"
						v-show="activeTab === 'connection'"
						role="tabpanel"
						aria-labelledby="tab-connection"
						:aria-hidden="activeTab !== 'connection'"
						class="tab-panel"
					>
						<!-- Quick connect (A1) — only in manual mode -->
						<div v-if="source === 'manual'" class="field">
							<label for="host-quick-connect">{{ t('quickConnect') }}</label>
							<input
								id="host-quick-connect"
								v-model="quickConnect"
								type="text"
								class="field-input app-field"
								placeholder="user@hostname:port"
							/>
							<span class="field-hint text-soft">{{ t('quickConnectHint') }}</span>
						</div>

						<div class="form-row">
							<div class="field flex-2">
								<label for="host-address">{{ t('hostname') }}</label>
								<input
									id="host-address"
									v-model="form.sshHost"
									type="text"
									class="field-input app-field"
									placeholder="192.168.1.100"
									:aria-invalid="!form.sshHost"
								/>
								<span v-if="!form.sshHost && connectionTabHasError" class="field-error text-error">{{ t('hostnameRequired') }}</span>
							</div>
							<div class="field flex-1">
								<label for="host-port">{{ t('port') }}</label>
								<!-- Text, not a number field: its value is what was typed, where
								     a number field gives "" for both empty and "1e" (#901). -->
								<input
									id="host-port"
									:value="portText"
									type="text"
									inputmode="numeric"
									class="field-input app-field"
									placeholder="22"
									:aria-invalid="portError !== null"
									@input="onPortInput($event)"
								/>
								<span v-if="portError" class="field-error text-error">{{ t('portInvalid') }}</span>
							</div>
						</div>

						<div class="field">
							<label for="host-user">{{ t('username') }}</label>
							<input
								id="host-user"
								v-model="form.sshUser"
								type="text"
								class="field-input app-field"
								placeholder="deploy"
							/>
						</div>

						<div class="field">
							<label for="host-proxy">{{ t('proxy') }}</label>
							<input
								id="host-proxy"
								v-model="form.sshProxy"
								list="host-proxy-options"
								class="field-input app-field"
								type="text"
								:placeholder="t('proxyPlaceholder')"
								spellcheck="false"
								autocapitalize="off"
							/>
							<datalist id="host-proxy-options">
								<option
									v-for="candidate in proxyCandidates"
									:key="candidate.id"
									:value="candidate.id"
								>{{ candidate.label }}</option>
							</datalist>
							<p class="field-hint auth-note text-soft">
								{{ proxyHint }}
							</p>
						</div>

						<div class="field">
							<label for="host-connect-timeout">{{ t('timeout') }}</label>
							<!-- Text, as the port: digits only, 20 to 120 (#1034). -->
							<input
								id="host-connect-timeout"
								v-model="form.connectTimeout"
								type="text"
								inputmode="numeric"
								class="field-input app-field"
								:placeholder="t('default')"
								:aria-invalid="connectTimeoutError !== null"
							/>
							<span v-if="connectTimeoutError" class="field-error text-error">{{ t('timeoutInvalid') }}</span>
							<p class="field-hint auth-note text-soft">
								{{ t('timeoutHint') }}
							</p>
						</div>

						<div class="field">
							<label for="host-keep-agent">{{ t('keepAgent') }}</label>
							<select id="host-keep-agent" v-model="form.sshRemoteDaemon" class="field-select app-field" :disabled="connectedThroughRemoteDaemon">
								<option value="">{{ t('global') }}</option>
								<option value="yes">{{ t('keepYes') }}</option>
								<option value="no">{{ t('keepNo') }}</option>
							</select>
							<p class="field-hint auth-note text-soft">
								{{ keepAgentHint }}
							</p>
							<p v-if="form.os !== 'windows'" class="field-hint auth-note text-soft">
								<InlineMessage :value="hostModalMessages.enableLinger">
									<template #command><code>loginctl enable-linger</code></template>
								</InlineMessage>
							</p>
							<p v-if="connectedThroughRemoteDaemon" class="field-hint auth-note text-soft">
								{{ t('stopAgent', { action: message(language.locale, hostContextMessages.stopDaemon) }) }}
							</p>
							<p v-if="otherOwnerChannels" class="field-hint auth-note text-soft">
								{{ t(isSingular(language.locale, otherOwnerChannels) ? 'otherOwnersOne' : 'otherOwnersOther',
									{ count: formatCount(language.formatLocale, otherOwnerChannels) }) }}
							</p>
							<p v-if="sftpUnavailable" class="field-hint auth-note text-soft">
								{{ t('noSftp') }}
							</p>
							<p v-if="socketForwardingRefused" class="field-hint auth-note text-soft">
								<InlineMessage :value="hostModalMessages.noForward">
									<template #allow><code>AllowStreamLocalForwarding</code></template>
									<template #disable><code>DisableForwarding</code></template>
									<template #config><code>sshd_config</code></template>
									<template #guide>
										<a :href="EXTERNAL_LINKS.keepingTheAgentRunning" target="_blank" rel="noopener noreferrer">{{ t('sshGuide') }}</a>
									</template>
								</InlineMessage>
							</p>
							<p v-if="remoteDaemonUnavailable" class="field-hint auth-note text-soft">
								{{ message(language.locale, hostRailMessages.daemonUnavailable, { reason: remoteDaemonUnavailable }) }}
							</p>
						</div>

						<div class="field">
							<label for="host-auth">{{ t('auth') }}</label>
							<select id="host-auth" v-model="form.sshAuth" class="field-select app-field">
								<option value="key">{{ t('key') }}</option>
								<option value="agent">{{ t('agent') }}</option>
								<option value="password">
									{{ t('password') }}
								</option>
							</select>
							<p v-if="form.sshAuth === 'agent'" class="field-hint auth-note text-soft">{{ t('agentHint') }}</p>
							<p v-if="form.sshAuth === 'password'" class="field-hint auth-note text-soft">{{ t('passwordHint') }}</p>
						</div>

						<div v-if="form.sshAuth === 'key'" class="field">
							<label for="host-key-path">{{ t('keyPath') }}</label>
							<div class="field-row">
								<input
									id="host-key-path"
									v-model="form.sshKeyPath"
									type="text"
									class="field-input app-field"
									placeholder="~/.ssh/id_ed25519"
								/>
								<AppButton class="browse-btn" @click="showKeyPicker = true">
									{{ t('browse') }}
								</AppButton>
							</div>
							<SshKeyPicker
								:show="showKeyPicker"
								:model-value="form.sshKeyPath"
								@update:model-value="form.sshKeyPath = $event"
								@close="showKeyPicker = false"
							/>
						</div>

						<!-- System (OS + Architecture) -->
						<div class="form-row">
							<div class="field flex-1">
								<label for="host-os">{{ t('os') }}</label>
								<select id="host-os" v-model="form.os" class="field-select app-field">
									<option :value="null">{{ t('autoDetect') }}</option>
									<option value="linux">Linux</option>
									<option value="darwin">macOS</option>
									<option value="windows">Windows</option>
								</select>
							</div>
							<div class="field flex-1">
								<label for="host-arch">{{ t('architecture') }}</label>
								<select id="host-arch" v-model="form.arch" class="field-select app-field">
									<option :value="null">{{ t('autoDetect') }}</option>
									<option value="x64">x64 (AMD64)</option>
									<option value="arm64">ARM64</option>
								</select>
							</div>
						</div>

					<!-- Test Connection -->
						<div class="field field-test">
							<AppButton
								class="btn-test"
								:disabled="!form.sshHost || testing || portError !== null || connectTimeoutError !== null"
								@click="testConnectionInline"
							>
								{{ t(testing ? 'testing' : 'test') }}
							</AppButton>
							<span
								v-if="testResult"
								:class="
									testResult.ok ? 'test-ok text-success' : 'test-fail text-error'
								"
							>
								{{
									testResult.ok
										? t('connected')
										: errorText(testResult.message, testResult.code)
								}}
							</span>
							<span
								v-if="testResult?.ok && testPlatform"
								class="test-platform"
								:class="testPlatform.warning ? 'text-warning' : 'text-soft'"
							>
								{{ testPlatform.text }}
							</span>
						</div>
					</div>

					<!-- Terminal tab panel -->
					<div
						id="panel-terminal"
						v-show="activeTab === 'terminal'"
						role="tabpanel"
						aria-labelledby="tab-terminal"
						:aria-hidden="activeTab !== 'terminal'"
						class="tab-panel"
					>
						<div class="field">
							<label for="host-default-shell">{{ t('defaultShell') }}</label>
							<select
								id="host-default-shell"
								v-model="defaultProfileId"
								class="field-select app-field"
								:disabled="defaultShellChoices.length === 0"
							>
								<option value="">{{ automaticLabel }}</option>
								<option
									v-for="profile in defaultShellChoices"
									:key="profile.id"
									:value="profile.id"
								>
									{{ profile.name }}
								</option>
							</select>
							<span v-if="hostProfilesError" class="field-error text-error">{{ errorText(hostProfilesError) }}</span>
							<p v-else class="field-hint auth-note text-soft">{{ defaultShellHint }}</p>
						</div>
						<div class="field">
							<label for="host-elevation">{{ t('elevation') }}</label>
							<select id="host-elevation" v-model="form.elevationMethod" class="field-select app-field">
								<option value="">{{ t('globalDefault') }}</option>
								<option value="sudo">sudo</option>
								<option value="doas">doas</option>
								<option value="pkexec">pkexec</option>
								<option value="gsudo">gsudo</option>
								<option value="custom">{{ t('custom') }}</option>
							</select>
						</div>
						<div v-if="form.elevationMethod === 'custom'" class="field">
							<label for="host-elevation-command">{{ t('elevationCommand') }}</label>
							<input
								id="host-elevation-command"
								v-model="form.customCommand"
								type="text"
								class="field-input app-field"
								:placeholder="t('commandExample')"
							/>
						</div>
						<!-- Whether to trust what a remote machine's agent imposes: the
						     local host is not one. -->
						<div v-if="form.type === 'ssh'" class="field">
							<label for="host-remote-hints">{{ t('remoteHints') }}</label>
							<select
								id="host-remote-hints"
								v-model="form.trustRemoteHints"
								class="field-select app-field"
							>
								<option value="apply">{{ t('apply') }}</option>
								<option value="ask">{{ t('ask') }}</option>
								<option value="ignore">{{ t('ignore') }}</option>
							</select>
						</div>
					</div>

					<!-- Appearance tab panel -->
					<div
						id="panel-appearance"
						v-show="activeTab === 'appearance'"
						role="tabpanel"
						aria-labelledby="tab-appearance"
						:aria-hidden="activeTab !== 'appearance'"
						class="tab-panel"
					>
						<!-- Host Identity -->
						<div class="field-group">
							<h3>{{ t('identity') }}</h3>
							<div v-if="form.iconType !== 'image'" class="field">
								<label for="host-color">{{ t('color') }}</label>
								<div class="field-row">
									<input
										id="host-color"
										type="color"
										class="app-field"
										:value="hostColor"
										@input="form.color = ($event.target as HTMLInputElement).value"
									/>
									<AppButton
										v-if="form.color"
										@click="form.color = ''"
									>{{ t('reset') }}</AppButton>
								</div>
							</div>
							<div class="field">
								<div id="host-icon-type">{{ t('iconType') }}</div>
								<div class="app-segments" role="radiogroup" aria-labelledby="host-icon-type">
									<label>
										<input type="radio" v-model="form.iconType" value="auto" />
										{{ t('initials') }}
									</label>
									<label>
										<input type="radio" v-model="form.iconType" value="emoji" />
										{{ t('emoji') }}
									</label>
									<label>
										<input type="radio" v-model="form.iconType" value="image" />
										{{ t('image') }}
									</label>
								</div>
							</div>
							<div v-if="form.iconType !== 'auto'" class="field">
							<label for="icon-value">
								{{ t(form.iconType === 'emoji' ? 'emoji' : 'image') }}
							</label>
							<div
								v-if="form.iconType === 'emoji'"
								class="emoji-input-wrap"
								@focusout="onEmojiWrapFocusOut"
							>
								<input
									id="icon-value"
									v-model="form.iconValue"
									type="text"
									class="field-input app-field"
									:placeholder="t('emojiExample')"
									@blur="onEmojiBlur()"
									@focus="showEmojiPicker = true"
								/>
								<AppButton
									icon
									class="emoji-toggle"
									:aria-expanded="showEmojiPicker"
									:label="t('emojiPicker')"
									@click="showEmojiPicker = !showEmojiPicker"
								>
									&#x1F600;
								</AppButton>
								<EmojiPicker
									v-if="showEmojiPicker"
									ref="emojiPickerRef"
									:model-value="form.iconValue"
									@update:model-value="form.iconValue = $event"
									@close="showEmojiPicker = false"
								/>
							</div>
							<div v-else class="field-row">
								<input
									id="icon-value"
									ref="iconFileInput"
									type="file"
									accept="image/png,image/jpeg,image/gif,image/webp"
									class="icon-file-input"
									@change="onIconFilePicked"
								/>
								<AppButton @click="iconFileInput?.click()">
									{{ t('chooseImage') }}
								</AppButton>
								<AppButton
									v-if="form.iconValue"
									@click="form.iconValue = ''"
								>{{ t('remove') }}</AppButton>
							</div>
							<span v-if="form.iconType === 'emoji'" class="field-hint text-soft">{{ t('emojiHint') }}</span>
							<span
								v-if="form.iconType === 'image' && form.iconValue && !isDisplayableIconImage(form.iconValue)"
								class="field-error text-error"
							>{{ t('iconWebAddress') }}</span>
							<span v-if="form.iconType === 'image' && iconError !== null" class="field-error text-error">{{ t('imageFailed', { detail: iconError }) }}</span>
						</div>
						</div>
						<VisualProfileSettings
							v-model="visualProfile"
							:host-color="hostColor"
							:host="hostToSave"
							:group-name="groupToSave"
						/>
					</div>
				</div>
			</div>

			<template #buttons>
				<span v-if="saveError" class="save-error text-error" role="alert">{{ errorText(saveError) }}</span>
				<AppButton size="large" class="btn-cancel" @click="$emit('close')">
					{{ message(language.locale, dialogActions.cancel) }}
				</AppButton>
				<AppButton
					size="large"
					kind="main"
					class="btn-primary"
					:disabled="!canSave || saving"
					@click="onSave"
				>
					{{ t(saving ? 'saving' : editHost ? 'save' : 'add') }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch, type PropType } from "vue";
import { type Host, isPlainObject, parseJumpSpec, type TestConnectPlatform, type VisualProfile } from "@lasterm/shared";
import { CONNECT_TIMEOUT_ERROR, PORT_ERROR, useHostForm } from "../composables/useHostForm.js";
import { useModalFocus } from "../composables/useModalFocus.js";
import { getHostColor } from "../composables/useHostIcon.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { hostContextMessages } from "../i18n/host-context-messages.js";
import { hostModalMessages } from "../i18n/host-modal-messages.js";
import { hostRailMessages } from "../i18n/host-rail-messages.js";
import { formatCount, isSingular, message } from "../i18n/messages.js";
import { runtimeErrorMessages } from "../i18n/runtime-error-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostsStore } from "../stores/hosts.js";
import { readableForeground } from "../stores/theme.js";
import { DEFAULT_VISUAL_PROFILE } from "../utils/visual-presets.js";
import { EXTERNAL_LINKS } from "../utils/external-links.js";
import { resolveEmojiShortcode } from "../utils/emoji-shortcodes.js";
import { iconImageFromFile, isDisplayableIconImage } from "../utils/host-icon.js";
import { runtimeErrorText } from "../utils/runtime-error.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";
import VisualProfileSettings from "./VisualProfileSettings.vue";
import EmojiPicker from "./EmojiPicker.vue";
import InlineMessage from "./InlineMessage.vue";
import SshKeyPicker from "./SshKeyPicker.vue";

const props = defineProps({
	visible: { type: Boolean, required: true },
	editHost: { type: Object as PropType<Host | null>, default: null },
});

const emit = defineEmits<{
	close: [];
	saved: [host: Host];
	"batch-import": [];
}>();

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => props.visible,
	root: computed(() => frame.value?.card ?? null),
	close: () => emit("close"),
});

/** What a host has before it is added. */
const NEW_HOST: Host = {
	id: "",
	type: "ssh",
	label: "",
	iconType: "auto",
	trustRemoteHints: "apply",
	sortOrder: 0,
	os: null,
	arch: null,
	createdAt: "",
	updatedAt: "",
};

const hostsStore = useHostsStore();
const language = useDisplayLanguageStore();

function t(key: keyof typeof hostModalMessages, parameters?: Readonly<Record<string, string | number>>): string {
	return message(language.locale, hostModalMessages[key], parameters);
}

function errorText(error?: string, code?: string): string {
	if (code) return runtimeErrorText(language.locale, { code, detail: error }, runtimeErrorMessages.sshFailed);
	if (!error) return "";
	if (error === PORT_ERROR) return t("portInvalid");
	if (error === CONNECT_TIMEOUT_ERROR) return t("timeoutInvalid");
	for (const key of ["labelRequired", "labelLength", "labelCharacters", "labelTaken", "fieldEmptied", "connectionTestFailed"] as const) {
		if (error === hostModalMessages[key][0]) return t(key);
	}
	for (const key of ["profilesFailed", "hubUnreachable"] as const) {
		const prefix = hostModalMessages[key][0].replace("{detail}", "");
		if (error.startsWith(prefix)) return t(key, { detail: error.slice(prefix.length) });
	}
	const status = /^The hub answered (\d{3})\.$/.exec(error)?.[1];
	return status ? t("hubStatus", { status }) : error;
}

/**
 * How many terminals other Lasterm hubs hold on the agent serving this host,
 * when there are any (#127). They are not this hub's, and replacing the agent
 * would end them too.
 */
const otherOwnerChannels = computed(() =>
	props.editHost === null ? null : hostsStore.getOtherOwnerChannels(props.editHost.id),
);

/** Whether this host's SSH server refused SFTP (#722): a note, not an error. */
const sftpUnavailable = computed(
	() => props.editHost !== null && hostsStore.isSftpUnavailable(props.editHost.id),
);

/**
 * Whether this host's SSH server refused the socket forwarding its agent
 * would be reached through (#765): the hub reaches it through a relay
 * instead, and its terminals still outlive the connection (#755).
 */
const socketForwardingRefused = computed(
	() => props.editHost !== null && hostsStore.isSocketForwardingRefused(props.editHost.id),
);

/**
 * Why this Windows host keeps no daemon although it is meant to, while the
 * connection that found it lasts (#755): its SSH session's job forbids it.
 */
const remoteDaemonUnavailable = computed(() =>
	props.editHost === null ? null : hostsStore.remoteDaemonUnavailable(props.editHost.id),
);

/** The hosts this one could be reached through: any SSH host but itself. */
const proxyCandidates = computed(() =>
	hostsStore.hosts.filter((candidate) => candidate.type === 'ssh' && candidate.id !== props.editHost?.id),
);

/**
 * What the field is understood to mean, said back in the person's words: as
 * Test Connection and Add Host send it, a host's id or a spec (#1042).
 */
const proxyHint = computed(() => {
	const value = form.value.sshProxy.trim();
	if (value === '') return t("direct");
	if (proxyIsHostId.value) {
		const known = hostsStore.hosts.find((candidate) => candidate.id === value);
		if (known) {
			// The user and port the jump's own ProxyJump wrote, over the host's (#1047).
			const { sshProxyUser: user, sshProxyPort: port } = form.value;
			const host = known.label;
			if (user && port !== null) return t("jumpHostUserPort", { host, user, port });
			if (user) return t("jumpHostUser", { host, user });
			if (port !== null) return t("jumpHostPort", { host, port });
			return t("jumpHost", { host });
		}
		return t("jumpHostMissing");
	}
	// A spec naming a saved host's alias was kept as written (#1040): the agent
	// signs in, not that host.
	const parsed = parseJumpSpec(value);
	if (
		parsed.kind === 'spec' &&
		hostsStore.hosts.some(
			(candidate) => candidate.type === 'ssh' && candidate.sshConfigHost === parsed.spec.host,
		)
	) {
		return t("jumpSpecSavedAlias", { target: value });
	}
	return t("jumpSpec", { target: value });
});
const {
	form,
	storedHost,
	source,
	sshConfigEntries,
	sshConfigHasInclude,
	selectedSshConfigHost,
	proxyIsHostId,
	loadingSshConfig,
	sshConfigError,
	testResult,
	testing,
	saving,
	saveError,
	connectedThroughRemoteDaemon,
	labelError,
	portText,
	portError,
	setPortText,
	connectTimeoutError,
	canSave,
	previewInitials,
	newGroupName,
	showNewGroup,
	loadSshConfig,
	applySshConfigEntry,
	testConnectionInline,
	save,
	quickConnect,
	hostProfiles,
	hostProfilesError,
	defaultProfileId,
	loadHostProfiles,
} = useHostForm(props.editHost ?? undefined);

const keepAgentHint = computed(() => [
	t("keepHint"),
	...(form.value.os === "windows" ? [] : [t("lingerWarning")]),
	t("endShells"),
].join(" "));

// What the first session on this host will need, from the connection test.
const platformMessages = {
	ready: "agentReady",
	download: "agentDownload",
	unsupported: "agentUnsupported",
	unknown: "agentUnknown",
} as const satisfies Record<TestConnectPlatform["agent"], keyof typeof hostModalMessages>;
const testPlatform = computed(() => {
	const platform = testResult.value?.platform;
	if (!platform) return null;
	return {
		text: t(platformMessages[platform.agent] ?? "agentUnknown", {
			system: platform.system,
			version: platform.agentVersion,
		}),
		warning: platform.agent === "unsupported",
	};
});

/**
 * The Default Shell is the host's default launch profile (#802): one of its
 * profiles, which the user chooses, or Automatic, the profile of the default
 * shell its agent reports. They are read once the Terminal tab is shown.
 */
const defaultShellChoices = computed(() => hostProfiles.value ?? []);
/** Automatic, with the shell the host's agent reported, as the hub last said it. */
const automaticLabel = computed(() => {
	const detected = storedHost.value?.discoveredDefaultShell;
	return detected ? t("automaticDetected", { shell: detected }) : t("automatic");
});
/** What the choice does, or why there is none to make. */
const defaultShellHint = computed(() => {
	if (!storedHost.value?.discoveredShells?.length && defaultShellChoices.value.length === 0) {
		return t("shellAfterConnect");
	}
	if (defaultShellChoices.value.length === 0 && hostProfiles.value !== null) {
		return t("noShell");
	}
	return t("shellHint");
});

/**
 * The colour this host will show once saved, as its badge draws it: the one being
 * picked, else its label's. A visual profile border with no colour of its own
 * uses it too (#663).
 */
const hostColor = computed(() =>
	getHostColor({ color: form.value.color, label: form.value.label.trim() }),
);

/**
 * The host as a save of the form now would leave it, for the preview of its banner: an empty
 * address is none, which the banner says as "localhost".
 */
const hostToSave = computed<Host>(() => {
	const { sshHost, ...stored } = props.editHost ?? NEW_HOST;
	return {
		...stored,
		label: form.value.label.trim(),
		color: hostColor.value,
		sshUser: form.value.sshUser,
		...(form.value.sshHost !== "" && { sshHost: form.value.sshHost }),
	};
});

/** The name of the group that save would put it in: the one being typed, else the one chosen. */
const groupToSave = computed(() => {
	const typed = showNewGroup.value ? newGroupName.value.trim() : "";
	if (typed !== "") return typed;
	return groups.value.find((group) => group.id === form.value.hostGroup)?.name ?? null;
});

// Visual profile state — initialized from editHost.profileJson
const visualProfile = ref<VisualProfile>((() => {
	if (props.editHost?.profileJson) {
		try {
			const parsed = JSON.parse(props.editHost.profileJson);
			if (parsed?.visualProfile) {
				return { ...DEFAULT_VISUAL_PROFILE, ...parsed.visualProfile };
			}
		} catch {
			// Invalid JSON — use defaults
		}
	}
	return { ...DEFAULT_VISUAL_PROFILE };
})());

/** The visual profile the dialog opened on: an edit that leaves it so sends no profile (#789). */
const visualProfileOpened = JSON.stringify(visualProfile.value);

// INV-05: reset to connection tab when opening for a new host, persist for edits.
// The local host has no Connection tab: it opens on its identity, which is what
// its "Edit Name / Icon" is for (#656).
const activeTab = ref<"connection" | "terminal" | "appearance">(
	form.value.type === "ssh" ? "connection" : "appearance",
);

// The host's launch profiles, for its Default Shell, once its tab is shown (#802).
watch(
	activeTab,
	(tab) => {
		if (tab === "terminal") void loadHostProfiles();
	},
	{ immediate: true },
);

const showEmojiPicker = ref(false);
const iconFileInput = ref<HTMLInputElement | null>(null);
const iconError = ref<string | null>(null);

/** An image icon is stored as a small data URI: a page cannot load a web address (#208). */
async function onIconFilePicked(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	input.value = "";
	if (!file) return;
	iconError.value = null;
	try {
		form.value.iconValue = await iconImageFromFile(file);
	} catch (error) {
		iconError.value = error instanceof Error ? error.message : String(error);
	}
}
const showKeyPicker = ref(false);
const emojiPickerRef = ref<InstanceType<typeof EmojiPicker> | null>(null);

// INV-16: real-time validation error indicator for Connection tab
const connectionTabHasError = computed(() => {
	if (form.value.type === "ssh") {
		if (!form.value.sshHost) return true;
		if (form.value.sshAuth === "key" && !form.value.sshKeyPath) return true;
		if (portError.value) return true;
		if (connectTimeoutError.value) return true;
	}
	return false;
});

const groups = computed(() => hostsStore.getHostGroups());
const serverHosts = computed(() =>
	sshConfigEntries.value.filter((e) => !e.isGitHost),
);

function onEmojiBlur(): void {
	form.value.iconValue = resolveEmojiShortcode(form.value.iconValue);
}

function onEmojiWrapFocusOut(e: FocusEvent): void {
	const wrap = (e.currentTarget as HTMLElement);
	const related = e.relatedTarget as Node | null;
	if (!related || !wrap.contains(related)) {
		showEmojiPicker.value = false;
	}
}

function onSelectSshConfig(): void {
	source.value = "ssh-config";
	if (sshConfigEntries.value.length === 0) void loadSshConfig();
}

function onPortInput(e: Event): void {
	setPortText((e.target as HTMLInputElement).value);
}

async function onSave(): Promise<void> {
	// EFF-08/SC-10b: auto-switch to first tab containing a validation error
	if (connectionTabHasError.value) {
		activeTab.value = "connection";
		return;
	}

	const host = await save(profileChange());
	if (host) {
		emit("saved", host);
		emit("close");
	}
}

/**
 * The profile to send: none for an edit that left its visual part alone, so a
 * setting saved meanwhile elsewhere stays (#789). Otherwise the visual profile
 * merged into the profile the hub last said the host has.
 */
function profileChange(): { profile_json?: string } {
	if (props.editHost && JSON.stringify(visualProfile.value) === visualProfileOpened) return {};
	let existingProfile: Record<string, unknown> = {};
	if (storedHost.value?.profileJson) {
		try {
			// Anything else than an object would spread into "0", "1"… keys,
			// which the hub refuses (#848).
			const parsed: unknown = JSON.parse(storedHost.value.profileJson);
			if (isPlainObject(parsed)) existingProfile = parsed;
		} catch {
			// Invalid JSON — start fresh
		}
	}
	return {
		profile_json: JSON.stringify({
			...existingProfile,
			visualProfile: visualProfile.value,
		}),
	};
}
</script>

<style scoped>
.host-form {
	display: grid;
	gap: 14px;
}

.tab-panel,
.field-group {
	display: grid;
	gap: 14px;
}

.field {
	display: grid;
	align-content: start;
	justify-items: start;
	gap: 5px;
	min-width: 0;
	font-size: 12px;
}

.field > :is(input:not([type="color"]), select) {
	width: 100%;
}

.auth-note {
	margin: 0;
}

/* Why the hub refused the save (#703), above the buttons that retry it. */
.save-error {
	flex: 1 0 100%;
	max-height: 9em;
	overflow: auto;
	font-size: 12px;
	overflow-wrap: anywhere;
}

.form-row,
.field-row {
	display: flex;
	flex-wrap: wrap;
	gap: 14px 12px;
	width: 100%;
}

.field-row {
	gap: 8px;
}

.flex-1 {
	flex: 1 1 7em;
}

.flex-2 {
	flex: 2 1 14em;
}

.field-row > :is(input:not([type="color"]), select) {
	flex: 1 1 10em;
}

.source-tabs {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
}

/* A label longer than its place goes to a second line. */
.field .batch-import-link {
	height: auto;
	min-height: 30px;
	max-width: 100%;
	padding-block: 5px;
	line-height: 1.3;
	white-space: normal;
}

.icon-file-input {
	display: none;
}

.field-test {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px 10px;
}

.test-platform {
	flex-basis: 100%;
}

.tab-headers {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
	margin-bottom: 14px;
	padding-bottom: 8px;
	border-bottom: 1px solid var(--s-line);
}

.tab-header {
	height: 30px;
	padding: 0 12px;
	border: none;
	border-radius: 8px;
	font: inherit;
	font-size: 12px;
	font-weight: 500;
	cursor: pointer;
}

.tab-header.surface-row--selected {
	box-shadow: inset 0 -2px 0 0 var(--s-mark);
}

.tab-error-dot {
	display: inline-block;
	width: 6px;
	height: 6px;
	margin-left: 4px;
	border-radius: 50%;
	background: var(--s-danger);
	vertical-align: middle;
}

.field-group {
	margin-bottom: 14px;
}

.field-group h3 {
	margin: 0;
	font-size: 13px;
	font-weight: 600;
}

.preview-badge {
	width: 32px;
	height: 32px;
	margin-top: -4px;
	flex-shrink: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	border-radius: 9px;
	font-size: 12px;
	font-weight: 600;
}

.preview-icon-img {
	width: 100%;
	height: 100%;
	border-radius: 9px;
	object-fit: cover;
}

.emoji-input-wrap {
	position: relative;
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
}

.emoji-input-wrap .field-input {
	flex: 1;
}

.emoji-toggle {
	font-size: 1rem;
}
</style>
