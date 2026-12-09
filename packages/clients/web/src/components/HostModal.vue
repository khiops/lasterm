<template>
	<Teleport to="body">
		<div v-if="visible" class="dialog-overlay" @click.self="$emit('close')">
			<div
				ref="dialogEl"
				class="dialog-content host-modal"
				role="dialog"
				aria-modal="true"
				:aria-label="t(editHost ? 'edit' : 'add')"
				@keydown="onKeydown"
			>
				<div class="dialog-header">
					<h3 class="dialog-title">
						{{ t(editHost ? 'edit' : 'add') }}
					</h3>
					<button class="dialog-close" :aria-label="t('close')" @click="$emit('close')">
						&times;
					</button>
				</div>

				<!-- Host Preview (A4) -->
				<div v-if="form.label.trim()" class="host-preview">
					<div
						class="preview-badge"
						:style="{ background: hostColor, color: readableForeground(hostColor) }"
					>
						<img
							v-if="form.iconType === 'image' && form.iconValue"
							:src="form.iconValue"
							class="preview-icon-img"
						/>
						<template v-else-if="form.iconType === 'emoji' && form.iconValue">
							{{ form.iconValue }}
						</template>
						<template v-else>
							{{ previewInitials }}
						</template>
					</div>
					<span class="preview-label">{{ form.label }}</span>
				</div>

				<div class="dialog-body">
					<!-- Source selector (only for add) -->
					<div v-if="!editHost" class="field">
						<label class="field-label">{{ t('source') }}</label>
						<div class="source-tabs">
							<button
								:class="['source-tab', { active: source === 'manual' }]"
								@click="source = 'manual'"
							>
								{{ t('manual') }}
							</button>
							<button
								:class="[
									'source-tab',
									{ active: source === 'ssh-config' },
								]"
								@click="onSelectSshConfig"
							>
								{{ t('fromSsh') }}
							</button>
						</div>
					</div>

					<!-- SSH config dropdown (when source = ssh-config) -->
					<div v-if="source === 'ssh-config'" class="field">
						<label class="field-label">{{ t('sshHost') }}</label>
						<div v-if="sshConfigHasInclude" class="warning-banner">
							{{ t('sshInclude') }}
						</div>
						<select
							v-if="!loadingSshConfig"
							v-model="selectedSshConfigHost"
							class="field-select"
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
						<span v-else class="field-hint">
							{{ t('loadingSsh') }}
						</span>
						<!-- Why the hub could not read it (#734); choosing this source again retries. -->
						<span v-if="sshConfigError" class="field-error ssh-config-error" role="alert">
							{{ errorText(sshConfigError) }}
						</span>
						<button
							v-if="!loadingSshConfig"
							class="btn-link batch-import-link"
							@click="$emit('batch-import')"
						>
							{{ t('batchImport') }}
						</button>
					</div>

					<!-- Name -->
					<div class="field">
						<label class="field-label">{{ t('name') }}</label>
						<input
							v-model="form.label"
							type="text"
							class="field-input"
							placeholder="prod-server"
							maxlength="64"
						/>
						<span v-if="labelError" class="field-error">
							{{ errorText(labelError) }}
						</span>
					</div>

					<!-- Group selector -->
					<div class="field">
						<label class="field-label">{{ t('group') }}</label>
						<div class="group-selector">
							<select
								v-if="!showNewGroup"
								v-model="form.hostGroup"
								class="field-select"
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
							<button
								v-if="!showNewGroup"
								class="btn-link"
								@click="showNewGroup = true"
							>
								{{ t('newGroup') }}
							</button>
							<input
								v-if="showNewGroup"
								v-model="newGroupName"
								type="text"
								class="field-input"
								:placeholder="t('groupName')"
								maxlength="32"
							/>
							<button
								v-if="showNewGroup"
								class="btn-link"
								@click="showNewGroup = false"
							>
								{{ message(language.locale, dialogActions.cancel) }}
							</button>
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
								:class="['tab-header', { active: activeTab === 'connection' }]"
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
								:class="['tab-header', { active: activeTab === 'terminal' }]"
								@click="activeTab = 'terminal'"
							>
								{{ t('terminal') }}
							</button>
							<button
								id="tab-appearance"
								role="tab"
								:aria-selected="activeTab === 'appearance'"
								:aria-controls="'panel-appearance'"
								:class="['tab-header', { active: activeTab === 'appearance' }]"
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
								<label class="field-label">{{ t('quickConnect') }}</label>
								<input
									v-model="quickConnect"
									type="text"
									class="field-input"
									placeholder="user@hostname:port"
								/>
								<span class="field-hint">{{ t('quickConnectHint') }}</span>
							</div>

							<div class="form-row">
								<div class="field flex-2">
									<label class="field-label">{{ t('hostname') }}</label>
									<input
										v-model="form.sshHost"
										type="text"
										class="field-input"
										placeholder="192.168.1.100"
									/>
									<span v-if="!form.sshHost && connectionTabHasError" class="field-error">{{ t('hostnameRequired') }}</span>
								</div>
								<div class="field flex-1">
									<label class="field-label">{{ t('port') }}</label>
									<!-- Text, not a number field: its value is what was typed, where
									     a number field gives "" for both empty and "1e" (#901). -->
									<input
										:value="portText"
										type="text"
										inputmode="numeric"
										class="field-input"
										placeholder="22"
										:aria-invalid="portError !== null"
										@input="onPortInput($event)"
									/>
									<span v-if="portError" class="field-error">{{ t('portInvalid') }}</span>
								</div>
							</div>

							<div class="field">
								<label class="field-label">{{ t('username') }}</label>
								<input
									v-model="form.sshUser"
									type="text"
									class="field-input"
									placeholder="deploy"
								/>
							</div>

							<div class="field">
								<label class="field-label">{{ t('proxy') }}</label>
								<input
									v-model="form.sshProxy"
									list="host-proxy-options"
									class="field-input"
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
								<p class="field-hint auth-note">
									{{ proxyHint }}
								</p>
							</div>

							<div class="field">
								<label class="field-label" for="host-connect-timeout">{{ t('timeout') }}</label>
								<!-- Text, as the port: digits only, 20 to 120 (#1034). -->
								<input
									id="host-connect-timeout"
									v-model="form.connectTimeout"
									type="text"
									inputmode="numeric"
									class="field-input"
									:placeholder="t('default')"
									:aria-invalid="connectTimeoutError !== null"
								/>
								<span v-if="connectTimeoutError" class="field-error">{{ t('timeoutInvalid') }}</span>
								<p class="field-hint auth-note">
									{{ t('timeoutHint') }}
								</p>
							</div>

							<div class="field">
								<label class="field-label">{{ t('keepAgent') }}</label>
								<select v-model="form.sshRemoteDaemon" class="field-select" :disabled="connectedThroughRemoteDaemon">
									<option value="">{{ t('global') }}</option>
									<option value="yes">{{ t('keepYes') }}</option>
									<option value="no">{{ t('keepNo') }}</option>
								</select>
								<p class="field-hint auth-note">
									{{ keepAgentHint }}
								</p>
								<p v-if="form.os !== 'windows'" class="field-hint auth-note">
									<InlineMessage :value="hostModalMessages.enableLinger">
										<template #command><code>loginctl enable-linger</code></template>
									</InlineMessage>
								</p>
								<p v-if="connectedThroughRemoteDaemon" class="field-hint auth-note">
									{{ t('stopAgent', { action: message(language.locale, hostContextMessages.stopDaemon) }) }}
								</p>
								<p v-if="otherOwnerChannels" class="field-hint auth-note">
									{{ t(isSingular(language.locale, otherOwnerChannels) ? 'otherOwnersOne' : 'otherOwnersOther',
										{ count: formatCount(language.formatLocale, otherOwnerChannels) }) }}
								</p>
								<p v-if="sftpUnavailable" class="field-hint auth-note">
									{{ t('noSftp') }}
								</p>
								<p v-if="socketForwardingRefused" class="field-hint auth-note">
									<InlineMessage :value="hostModalMessages.noForward">
										<template #allow><code>AllowStreamLocalForwarding</code></template>
										<template #disable><code>DisableForwarding</code></template>
										<template #config><code>sshd_config</code></template>
										<template #guide>
											<a :href="EXTERNAL_LINKS.keepingTheAgentRunning" target="_blank" rel="noopener noreferrer">{{ t('sshGuide') }}</a>
										</template>
									</InlineMessage>
								</p>
								<p v-if="remoteDaemonUnavailable" class="field-hint auth-note">
									{{ message(language.locale, hostRailMessages.daemonUnavailable, { reason: remoteDaemonUnavailable }) }}
								</p>
							</div>

							<div class="field">
								<label class="field-label">{{ t('auth') }}</label>
								<select v-model="form.sshAuth" class="field-select">
									<option value="key">{{ t('key') }}</option>
									<option value="agent">{{ t('agent') }}</option>
									<option value="password">
										{{ t('password') }}
									</option>
								</select>
								<p v-if="form.sshAuth === 'agent'" class="field-hint auth-note">{{ t('agentHint') }}</p>
								<p v-if="form.sshAuth === 'password'" class="field-hint auth-note">{{ t('passwordHint') }}</p>
							</div>

							<div v-if="form.sshAuth === 'key'" class="field">
								<label class="field-label">{{ t('keyPath') }}</label>
								<div style="display: flex; gap: 6px;">
									<input
										v-model="form.sshKeyPath"
										type="text"
										class="field-input"
										placeholder="~/.ssh/id_ed25519"
										style="flex: 1;"
									/>
									<button class="browse-btn" type="button" @click="showKeyPicker = true">
										{{ t('browse') }}
									</button>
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
									<label class="field-label">{{ t('os') }}</label>
									<select v-model="form.os" class="field-select">
										<option :value="null">{{ t('autoDetect') }}</option>
										<option value="linux">Linux</option>
										<option value="darwin">macOS</option>
										<option value="windows">Windows</option>
									</select>
								</div>
								<div class="field flex-1">
									<label class="field-label">{{ t('architecture') }}</label>
									<select v-model="form.arch" class="field-select">
										<option :value="null">{{ t('autoDetect') }}</option>
										<option value="x64">x64 (AMD64)</option>
										<option value="arm64">ARM64</option>
									</select>
								</div>
							</div>

						<!-- Test Connection -->
							<div class="field field-test">
								<button
									class="btn btn-test"
									:disabled="!form.sshHost || testing || portError !== null || connectTimeoutError !== null"
									@click="testConnectionInline"
								>
									{{ t(testing ? 'testing' : 'test') }}
								</button>
								<span
									v-if="testResult"
									:class="
										testResult.ok ? 'test-ok' : 'test-fail'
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
									:class="{ 'test-platform-warning': testPlatform.warning }"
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
								<label class="field-label" for="host-default-shell">{{ t('defaultShell') }}</label>
								<select
									id="host-default-shell"
									v-model="defaultProfileId"
									class="field-select"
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
								<span v-if="hostProfilesError" class="field-error">{{ errorText(hostProfilesError) }}</span>
								<p v-else class="field-hint auth-note">{{ defaultShellHint }}</p>
							</div>
							<div class="field">
								<label class="field-label">{{ t('elevation') }}</label>
								<select v-model="form.elevationMethod" class="field-select">
									<option value="">{{ t('globalDefault') }}</option>
									<option value="sudo">sudo</option>
									<option value="doas">doas</option>
									<option value="pkexec">pkexec</option>
									<option value="gsudo">gsudo</option>
									<option value="custom">{{ t('custom') }}</option>
								</select>
							</div>
							<div v-if="form.elevationMethod === 'custom'" class="field">
								<label class="field-label">{{ t('elevationCommand') }}</label>
								<input
									v-model="form.customCommand"
									type="text"
									class="field-input"
									:placeholder="t('commandExample')"
								/>
							</div>
							<!-- Whether to trust what a remote machine's agent imposes: the
							     local host is not one. -->
							<div v-if="form.type === 'ssh'" class="field">
								<label class="field-label">{{ t('remoteHints') }}</label>
								<select
									v-model="form.trustRemoteHints"
									class="field-select"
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
								<div class="field-group-label">{{ t('identity') }}</div>
								<div v-if="form.iconType !== 'image'" class="field">
									<label class="field-label">{{ t('color') }}</label>
									<div class="identity-color-row">
										<input
											type="color"
											class="identity-color-input"
											:value="hostColor"
											@input="form.color = ($event.target as HTMLInputElement).value"
										/>
										<button
											v-if="form.color"
											type="button"
											class="btn btn-secondary btn-sm"
											@click="form.color = ''"
										>{{ t('reset') }}</button>
									</div>
								</div>
								<div class="field">
									<label class="field-label">{{ t('iconType') }}</label>
									<div class="identity-icon-type-row">
										<label class="radio-label">
											<input type="radio" v-model="form.iconType" value="auto" />
											{{ t('initials') }}
										</label>
										<label class="radio-label">
											<input type="radio" v-model="form.iconType" value="emoji" />
											{{ t('emoji') }}
										</label>
										<label class="radio-label">
											<input type="radio" v-model="form.iconType" value="image" />
											{{ t('image') }}
										</label>
									</div>
								</div>
								<div v-if="form.iconType !== 'auto'" class="field">
								<label class="field-label" for="icon-value">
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
										class="field-input"
										:placeholder="t('emojiExample')"
										@blur="onEmojiBlur()"
										@focus="showEmojiPicker = true"
									/>
									<button
										type="button"
										class="emoji-toggle"
										:aria-expanded="showEmojiPicker"
										:aria-label="t('emojiPicker')"
										@click="showEmojiPicker = !showEmojiPicker"
									>
										&#x1F600;
									</button>
									<EmojiPicker
										v-if="showEmojiPicker"
										ref="emojiPickerRef"
										:model-value="form.iconValue"
										@update:model-value="form.iconValue = $event"
										@close="showEmojiPicker = false"
									/>
								</div>
								<div v-else class="identity-color-row">
									<input
										id="icon-value"
										ref="iconFileInput"
										type="file"
										accept="image/png,image/jpeg,image/gif,image/webp"
										class="icon-file-input"
										@change="onIconFilePicked"
									/>
									<button type="button" class="btn btn-secondary btn-sm" @click="iconFileInput?.click()">
										{{ t('chooseImage') }}
									</button>
									<button
										v-if="form.iconValue"
										type="button"
										class="btn btn-secondary btn-sm"
										@click="form.iconValue = ''"
									>{{ t('remove') }}</button>
								</div>
								<span v-if="form.iconType === 'emoji'" class="field-hint">{{ t('emojiHint') }}</span>
								<span
									v-if="form.iconType === 'image' && form.iconValue && !isDisplayableIconImage(form.iconValue)"
									class="field-error"
								>{{ t('iconWebAddress') }}</span>
								<span v-if="form.iconType === 'image' && iconError !== null" class="field-error">{{ t('imageFailed', { detail: iconError }) }}</span>
							</div>
							</div>
							<VisualProfileSettings v-model="visualProfile" :host-color="hostColor" />
						</div>
					</div>
				</div>

				<div class="dialog-actions">
					<span v-if="saveError" class="save-error" role="alert">{{ errorText(saveError) }}</span>
					<button class="btn btn-secondary" @click="$emit('close')">
						{{ message(language.locale, dialogActions.cancel) }}
					</button>
					<button
						class="btn btn-primary"
						:disabled="!canSave || saving"
						@click="onSave"
					>
						{{ t(saving ? 'saving' : editHost ? 'save' : 'add') }}
					</button>
				</div>
			</div>
		</div>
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

const dialogEl = ref<HTMLElement | null>(null);
const { onKeydown } = useModalFocus({
	raiseOnOpen: true,
	open: () => props.visible,
	root: dialogEl,
	close: () => emit("close"),
});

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
	for (const key of ["labelRequired", "labelLength", "fieldEmptied", "connectionTestFailed"] as const) {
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
	getHostColor({ color: form.value.color, label: form.value.label }),
);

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
.dialog-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay-heavy);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 10000;
}

.dialog-content.host-modal {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	padding: 0;
	min-width: 420px;
	max-width: 520px;
	width: 100%;
	box-shadow: var(--nt-shadow);
	max-height: 85vh;
	display: flex;
	flex-direction: column;
}

.dialog-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 16px 20px 0;
}

.dialog-title {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
	color: var(--nt-fg);
}

.dialog-close {
	background: none;
	border: none;
	color: var(--nt-text-secondary);
	font-size: 18px;
	cursor: pointer;
	padding: 0 4px;
	line-height: 1;
}

.dialog-close:hover {
	color: var(--nt-fg);
}

.dialog-body {
	padding: 16px 20px;
	overflow-y: auto;
	flex: 1;
}

.dialog-actions {
	display: flex;
	align-items: center;
	gap: 8px;
	justify-content: flex-end;
	padding: 12px 20px 16px;
	border-top: 1px solid var(--nt-border);
}

/* Why the hub refused the save (#703), beside the buttons that retry it. */
.save-error {
	flex: 1;
	min-width: 0;
	font-size: 12px;
	color: var(--nt-red, #e06c75);
	overflow-wrap: anywhere;
}

.field {
	margin-bottom: 12px;
}

.field-label {
	display: block;
	font-size: 11px;
	font-weight: 600;
	color: var(--nt-text-secondary);
	text-transform: uppercase;
	letter-spacing: 0.06em;
	margin-bottom: 4px;
}

.field-input,
.field-select {
	width: 100%;
	padding: 6px 8px;
	font-size: 12px;
	font-family: inherit;
	background: var(--nt-tab-bar);
	color: var(--nt-fg);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	outline: none;
	transition: border-color 0.15s;
}

.field-input:focus,
.field-select:focus {
	border-color: var(--nt-accent);
}

.field-error {
	display: block;
	font-size: 11px;
	color: var(--nt-red, #e06c75);
	margin-top: 3px;
}

.field-hint {
	font-size: 11px;
	color: var(--nt-text-secondary);
}

.icon-file-input {
	display: none;
}

.auth-note {
	margin-top: 4px;
	margin-bottom: 0;
	font-style: italic;
}

.field-test {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 4px 10px;
}

.test-platform {
	flex-basis: 100%;
	font-size: 12px;
	color: var(--nt-fg-muted);
}

.test-platform-warning {
	color: var(--nt-yellow, #e5c07b);
}

.form-row {
	display: flex;
	gap: 12px;
}

.flex-1 {
	flex: 1;
}

.flex-2 {
	flex: 2;
}

.source-tabs {
	display: flex;
	gap: 0;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	overflow: hidden;
}

.source-tab {
	flex: 1;
	padding: 5px 10px;
	font-size: 12px;
	font-family: inherit;
	background: var(--nt-tab-bar);
	color: var(--nt-text-secondary);
	border: none;
	cursor: pointer;
	transition:
		background 0.12s,
		color 0.12s;
}

.source-tab + .source-tab {
	border-left: 1px solid var(--nt-border);
}

.source-tab.active {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.group-selector {
	display: flex;
	gap: 8px;
	align-items: center;
}

.group-selector .field-select,
.group-selector .field-input {
	flex: 1;
}

.btn-link {
	background: none;
	border: none;
	color: var(--nt-accent);
	font-size: 12px;
	font-family: inherit;
	cursor: pointer;
	padding: 0;
	white-space: nowrap;
}

.btn-link:hover {
	text-decoration: underline;
}

.batch-import-link {
	display: block;
	margin-top: 6px;
	font-size: 11px;
}

.btn {
	padding: 6px 14px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	border: none;
	border-radius: 4px;
	cursor: pointer;
	transition: box-shadow 0.12s;
}

.btn:hover {
	box-shadow: inset 0 0 0 1px currentColor;
}

.btn:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}

.btn-secondary {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.btn-primary {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.btn-test {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}

.browse-btn {
	padding: 6px 10px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	background: var(--nt-tab-hover);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	color: var(--nt-fg);
	cursor: pointer;
	white-space: nowrap;
	flex-shrink: 0;
	transition: background 0.12s;
}

.browse-btn:hover {
	background: rgba(var(--nt-fg-rgb), 0.12);
}

.warning-banner {
	padding: 6px 10px;
	font-size: 11px;
	color: var(--nt-yellow, #e5c07b);
	background: rgba(229, 192, 123, 0.1);
	border: 1px solid var(--nt-yellow, #e5c07b);
	border-radius: 4px;
	margin-bottom: 8px;
}

.test-ok {
	font-size: 12px;
	color: var(--nt-green, #98c379);
}

.test-fail {
	font-size: 12px;
	color: var(--nt-red, #e06c75);
}

.modal-tabs {
	margin-top: 8px;
	border-top: 1px solid var(--nt-border);
	padding-top: 8px;
}

.tab-headers {
	display: flex;
	gap: 0;
	border-bottom: 1px solid var(--nt-border);
	margin-bottom: 12px;
}

.tab-header {
	position: relative;
	flex: 1;
	padding: 6px 12px;
	font-size: 12px;
	font-family: inherit;
	font-weight: 500;
	background: none;
	border: none;
	border-bottom: 2px solid transparent;
	color: var(--nt-text-secondary);
	cursor: pointer;
	transition: color 0.12s, border-color 0.12s;
}

.tab-header:hover {
	color: var(--nt-fg);
}

.tab-header.active {
	color: var(--nt-accent);
	border-bottom-color: var(--nt-accent);
}

.tab-error-dot {
	display: inline-block;
	width: 6px;
	height: 6px;
	background: var(--nt-red, #e06c75);
	border-radius: 50%;
	margin-left: 4px;
	vertical-align: middle;
}

.tab-panel {
	min-height: 120px;
}

.field-group {
	border: 1px solid var(--nt-border);
	border-radius: 6px;
	padding: 12px 14px;
	margin-bottom: 14px;
}

.field-group-label {
	font-size: 11px;
	font-weight: 600;
	text-transform: uppercase;
	letter-spacing: 0.05em;
	color: var(--nt-text-secondary);
	margin-bottom: 10px;
}

.identity-color-row {
	display: flex;
	align-items: center;
	gap: 10px;
}

.identity-color-input {
	width: 40px;
	height: 30px;
	padding: 2px;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	background: transparent;
	cursor: pointer;
}

.identity-icon-type-row {
	display: flex;
	gap: 16px;
	flex-wrap: wrap;
}

.radio-label {
	display: flex;
	align-items: center;
	gap: 6px;
	font-size: 13px;
	color: var(--nt-fg);
	cursor: pointer;
}

.btn-sm {
	padding: 3px 10px;
	font-size: 12px;
}

.host-preview {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 10px 20px;
	border-bottom: 1px solid var(--nt-border);
}

.preview-badge {
	width: 32px;
	height: 32px;
	border-radius: 6px;
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
	display: flex;
	align-items: center;
	justify-content: center;
	font-size: 12px;
	font-weight: 600;
	flex-shrink: 0;
}

.preview-icon-img {
	width: 100%;
	height: 100%;
	border-radius: 6px;
	object-fit: cover;
}

.preview-label {
	font-size: 13px;
	font-weight: 500;
	color: var(--nt-fg);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.emoji-input-wrap {
	position: relative;
	display: flex;
	align-items: center;
	gap: 6px;
}

.emoji-input-wrap .field-input {
	flex: 1;
}

.emoji-toggle {
	flex-shrink: 0;
	width: 32px;
	height: 32px;
	display: flex;
	align-items: center;
	justify-content: center;
	background: var(--nt-bg-raised, #2a2a2a);
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	cursor: pointer;
	font-size: 1rem;
	padding: 0;
	transition: background 0.1s;
}

.emoji-toggle:hover {
	background: var(--nt-hover, rgba(255, 255, 255, 0.1));
}
</style>
