import {
	DEFAULT_CHANNEL_NAME,
	DEFAULT_NOTIFICATION_CONFIG,
	ErrorCode,
	generateId,
	type UiAttachOkMessage,
} from "@lasterm/shared";
import { defineStore } from "pinia";
import { markRaw, ref, watch } from "vue";
import { showSimpleNotification } from "../composables/useDesktopNotifications.js";
import { message } from "../i18n/messages.js";
import { runtimeErrorMessages } from "../i18n/runtime-error-messages.js";
import {
	terminalNoticeMessages,
	terminalNotificationMessages,
} from "../i18n/terminal-notice-messages.js";
import { createWsClient } from "../services/ws-client.js";
import { hubWsUrl, initAssetAccess } from "../utils/hub-url.js";
import { isRuntimeCode, runtimeErrorText, runtimeException } from "../utils/runtime-error.js";
import { markWindowDisconnected, windowDisconnected } from "../utils/window-disconnected.js";
import { windowId } from "../utils/window-id.js";
import { useAgentManagerStore } from "./agent-manager.js";
import { useAgentVerifyStore } from "./agent-verify.js";
import { useAuthStore } from "./auth.js";
import { useAuthPromptStore } from "./auth-prompt.js";
import { useChannelsStore } from "./channels.js";
import { useConfigStore } from "./config.js";
import { useDisplayLanguageStore } from "./display-language.js";
import { useFilesPanelStore } from "./files-panel.js";
import { useHostVerifyStore } from "./host-verify.js";
import { useHostsStore } from "./hosts.js";
import { useKeybindingsStore } from "./keybindings.js";
import { useLoggingStore } from "./logging.js";
import { useNotificationStore } from "./notifications.js";
import { useRecordingsStore } from "./recordings.js";
import { useThemeStore } from "./theme.js";
import { useToastStore } from "./toast.js";
import { useTransfersStore } from "./transfers.js";
import { useWriteLockStore } from "./writelock.js";

/** How long after a failure the key of the hub's files, or its fonts, are asked for again. */
const ASSET_RETRY_MS = 5_000;

export const useSessionStore = defineStore("session", () => {
	// markRaw: prevent Pinia/Vue from making the client reactive,
	// which would strip private class members and break the class methods.
	const wsClient = markRaw(createWsClient());
	const connected = ref(false);
	const currentChannelId = ref<string | null>(null);
	/** Set to true after AUTH_OK is received (not just WS open). */
	const authenticated = ref(false);
	/** Set to true when AUTH_FAIL is received — triggers pairing screen. */
	const authFailed = ref(false);
	/**
	 * Whether the hub this socket authenticated with echoes a SPAWN's request
	 * id in every answer to it, as its AUTH_OK says (#777). A SPAWN then takes
	 * an ERROR without its id as about something else; from an older hub, whose
	 * answers name none, it matches them as before.
	 */
	const hubEchoesSpawnRequestId = ref(false);
	/** Incremented each time the WS reconnects and re-authenticates successfully. */
	const reconnectCount = ref(0);
	const explorerProfilesRevision = ref(0);
	const refreshingHostsAfterReconnect = ref(false);
	let newestHostRefresh = 0;
	/** The hub gave another key, under which the fonts are not declared yet. */
	let fontsKeepFormerKey = false;
	/** Lifecycle unsubscribers — called in disconnect() to clean up. */
	const _unsubs: { disconnect: (() => void) | null; reconnect: (() => void) | null } = {
		disconnect: null,
		reconnect: null,
	};
	/** The client keeps its message handlers across drops and disconnect(): installed once. */
	let _handlersRegistered = false;
	/** Guard against multiple concurrent connect() calls from parallel pane mounts. */
	let _connectPromise: Promise<void> | null = null;
	/** The handshake in flight on the socket now open, joined rather than redone. */
	let _authPromise: Promise<void> | null = null;
	/** The latest handshake: the only one that acts on the hub's answer. */
	let _latestHandshake = 0;
	let _inputInDoubtToast: number | null = null;

	/**
	 * Connect to hub WebSocket, send AUTH, then wait for AUTH_OK or AUTH_FAIL.
	 * On AUTH_OK: stores clientId and resolves.
	 * On AUTH_FAIL: sets authFailed flag and rejects.
	 */
	async function connect(): Promise<void> {
		// Someone disconnected this device (#96): it connects again when the person here says so,
		// which loads the page anew, not for a terminal that opens.
		if (windowDisconnected.value) throw new Error("This device was disconnected");
		// A caller arriving while the handshake is in flight waits for it. The hub
		// closes any connection whose first message is not AUTH, so a pane that
		// sent its ATTACH in between lost the connection and its own work with it:
		// it then waited out its timeout on a socket that had already gone.
		if (_connectPromise) return _connectPromise;
		// Never dial over a live socket. Closing it under everyone is what the
		// drop-and-reconnect loop was made of: the transport can be back before
		// the store has re-authenticated, and a caller landing in that window
		// used to open a second connection. Wait for the handshake instead.
		if (wsClient.isConnected) return _whenAuthenticated();
		_connectPromise = _doConnect();
		try {
			await _connectPromise;
		} finally {
			_connectPromise = null;
		}
	}

	/**
	 * Resolve once the open socket is authenticated: the handshake in flight, or
	 * the one the reconnect handler is about to run.
	 */
	function _whenAuthenticated(): Promise<void> {
		if (authenticated.value) return Promise.resolve();
		if (_authPromise) return _authPromise;
		return new Promise<void>((resolve, reject) => {
			const stop = watch(authenticated, (ok) => {
				if (!ok) return;
				stop();
				clearTimeout(timer);
				resolve();
			});
			const timer = setTimeout(() => {
				stop();
				reject(new Error("AUTH timeout — the connection did not authenticate"));
			}, 10_000);
		});
	}

	async function _doConnect(): Promise<void> {
		const wsUrl = `${hubWsUrl()}/ws`;
		await wsClient.connect(wsUrl);
		// The connection this window had is back, on a caller's request rather than
		// the client's retry: every pane needs what a reconnection does (#1466).
		if (_unsubs.reconnect !== null) return _reconnected();
		connected.value = true;

		// Install lifecycle truth before any authentication or setup can fail.
		// Desktop transport errors and clean closes both mean no live session.
		_unsubs.disconnect = wsClient.onDisconnect((inputInDoubt) => {
			connected.value = false;
			if (inputInDoubt) _sayInputInDoubt();
			authenticated.value = false;
			_abandonRefresh();
			useKeybindingsStore().disconnected();
			// Binary decisions belong to the socket that received them.
			useAgentVerifyStore().clearPrompts();
			// The next AUTH_OK reads the recordings again (#80).
			useRecordingsStore().stopRetrying();
		});

		// Re-authenticate and refresh state after each WS auto-reconnect.
		_unsubs.reconnect = wsClient.onReconnect(() => {
			// A failure is logged where the refresh waits for the handshake.
			_reconnected().catch(() => undefined);
		});

		if (!_handlersRegistered) {
			_handlersRegistered = true;
			_registerHandlers();
		}

		// Authenticate immediately after connecting
		await _authenticate();
	}

	/**
	 * Something typed just before the connection was lost may not have arrived, and nothing sends
	 * it again: said until the person closes it, once whatever the number of losses (#1562).
	 */
	function _sayInputInDoubt(): void {
		const toasts = useToastStore();
		const language = useDisplayLanguageStore();
		if (_inputInDoubtToast !== null) toasts.dismiss(_inputInDoubtToast);
		_inputInDoubtToast = toasts.show(
			"warning",
			() => message(language.locale, terminalNoticeMessages.inputInDoubt),
			null,
		);
	}

	/**
	 * A connection made after a drop, by the client's retry or by a caller: authenticate it, then
	 * read again what was missed. Settles with the handshake, which is all a caller waits for.
	 */
	function _reconnected(): Promise<void> {
		connected.value = true;
		authenticated.value = false;
		useKeybindingsStore().disconnected();
		const answered = _sendAuth();
		// An answer later than a caller waits still signs this window in, and every pane needs
		// what follows it: no other connection would come to bring it (#1562).
		void _refreshAfterReconnect(answered);
		return _authenticate(answered);
	}

	/**
	 * The refresh under way takes no further step and announces no reconnection: its socket is
	 * gone. A read it already asked a store for still ends there.
	 */
	function _abandonRefresh(): void {
		newestHostRefresh++;
		refreshingHostsAfterReconnect.value = false;
	}

	async function _refreshAfterReconnect(handshake: Promise<void>): Promise<void> {
		const revision = ++newestHostRefresh;
		refreshingHostsAfterReconnect.value = true;
		// Dropped since: the connection that follows does this work, all of it.
		const overtaken = () => revision !== newestHostRefresh;
		const finishHostRefresh = () => {
			if (!overtaken()) refreshingHostsAfterReconnect.value = false;
		};
		try {
			await handshake;
			if (overtaken()) return;
			// Before the reads below: after a network change, one can wait for minutes on a
			// connection of the browser's that is gone, and every pane is covered until then (#1562).
			reconnectCount.value++;
			void useConfigStore().loadUiConfig();
			void _refreshAssetAccess(revision);
			// What this window was sending, the hub interrupted when the socket went: the same
			// trees again join those uploads (#837).
			useTransfersStore().rejoin();
			// Re-fetch state after reconnect
			const hostsStore = useHostsStore();
			await hostsStore.fetchHosts();
			if (overtaken()) return;
			finishHostRefresh();
			// A HOSTS_CHANGED sent while the socket was down reached nobody
			// here: the groups are read again too, renamed or deleted meanwhile.
			hostsStore.hubChanged("groups");
			const channelsStore = useChannelsStore();
			if (channelsStore.activeHostId) {
				await channelsStore.fetchChannels(channelsStore.activeHostId);
				if (overtaken()) return;
			}
			await useConfigStore().loadProfile();
			if (overtaken()) return;
			const notifStore = useNotificationStore();
			for (const ch of channelsStore.channels) {
				if (ch.id !== channelsStore.selectedChannelId) notifStore.setActivity(ch.id);
			}
		} catch (err) {
			console.error("[session] Reconnect auth failed:", err);
		} finally {
			finishHostRefresh();
		}
	}

	/**
	 * A hub that started again gives its files another key: ask for it, and declare the fonts under
	 * it. The wallpaper follows the key by itself. What fails is tried again while this connection
	 * lasts, then by the one that follows (#96).
	 */
	async function _refreshAssetAccess(revision: number): Promise<void> {
		const overtaken = () => revision !== newestHostRefresh;
		if (overtaken()) return;
		try {
			if (await initAssetAccess(useAuthStore().token)) fontsKeepFormerKey = true;
			if (!fontsKeepFormerKey) return;
			await useConfigStore().refreshFonts();
			if (!overtaken()) fontsKeepFormerKey = false;
		} catch (err) {
			console.warn("[session] failed to renew the access to the hub's files:", err);
			if (!overtaken()) setTimeout(() => void _refreshAssetAccess(revision), ASSET_RETRY_MS);
		}
	}

	/** Route the hub's messages to the stores. */
	function _registerHandlers(): void {
		// Marked first: what learns of the lost connection must not ask for another. Closed here
		// too, before the hub does, so that the client does not dial again (#96).
		wsClient.on("DISCONNECTED", () => {
			markWindowDisconnected();
			wsClient.close();
		});

		const writeLockStore = useWriteLockStore();
		writeLockStore.setWsClient(wsClient);
		_registerWriteLockHandlers(writeLockStore);

		// Register per-domain message routing
		const authPromptStore = useAuthPromptStore();
		authPromptStore.setWsClient(wsClient);
		_registerAuthPromptHandlers(authPromptStore);

		const hostVerifyStore = useHostVerifyStore();
		hostVerifyStore.setWsClient(wsClient);
		_registerHostVerifyHandlers(hostVerifyStore);

		const agentVerifyStore = useAgentVerifyStore();
		agentVerifyStore.setWsClient(wsClient);
		_registerAgentVerifyHandlers(agentVerifyStore);

		const agentManagerStore = useAgentManagerStore();
		_registerAgentFetchHandlers(agentManagerStore);

		_registerPromptCancelHandlers(authPromptStore, hostVerifyStore, agentVerifyStore);

		const hostsStore = useHostsStore();
		_registerSessionHandlers(hostsStore);
		_registerHostsChangedHandler(hostsStore);

		const channelsStore = useChannelsStore();
		_registerChannelHandlers(channelsStore);

		const notificationStore = useNotificationStore();
		const configStore = useConfigStore();
		_registerNotificationHandlers(notificationStore, configStore, channelsStore);
		_registerConfigHandlers(configStore);

		_registerStateSyncHandler(hostsStore, channelsStore);
		_registerCwdHandlers(useFilesPanelStore());
		_registerFilesPanelHandlers(useFilesPanelStore());
		// Uploads (#837): their answers, progress, conflicts and ends.
		useTransfersStore().registerHandlers(wsClient);
		// Recordings (#80): which terminals record, for their REC mark.
		useRecordingsStore().registerHandlers(wsClient);
	}

	/**
	 * Authenticate the socket now open, and publish the attempt so a caller
	 * arriving mid-handshake joins it instead of dialing a second socket.
	 * Callers wait 10 s at most.
	 */
	function _authenticate(answered = _sendAuth()): Promise<void> {
		const attempt = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("AUTH timeout — no response after 10s")),
				10_000,
			);
			answered.finally(() => clearTimeout(timer)).then(resolve, reject);
		});
		_authPromise = attempt;
		const forget = () => {
			if (_authPromise === attempt) _authPromise = null;
		};
		attempt.then(forget, forget);
		return attempt;
	}

	/** Send AUTH and wait, with no limit, for AUTH_OK (resolves) or AUTH_FAIL (rejects). */
	function _sendAuth(): Promise<void> {
		const authStore = useAuthStore();

		return new Promise<void>((resolve, reject) => {
			// A socket dropped before its answer leaves its caller waiting: the next
			// one's answer, which its own handshake acts on, settles that caller too.
			const handshake = ++_latestHandshake;
			const settled = () => {
				unsubOk();
				unsubFail();
				return handshake === _latestHandshake;
			};
			const unsubOk = wsClient.on("AUTH_OK", (msg) => {
				if (msg.type === "AUTH_OK") {
					if (settled()) {
						authStore.setClientId(msg.clientId);
						hubEchoesSpawnRequestId.value = msg.echoesSpawnRequestId === true;
						authenticated.value = true;
						authFailed.value = false;
						useKeybindingsStore().connected();
						// A start or end missed while the socket was down, on any host (#80).
						void useRecordingsStore().refresh();
						useLoggingStore().changed();
					}
					resolve();
				}
			});

			const unsubFail = wsClient.on("AUTH_FAIL", (msg) => {
				if (msg.type === "AUTH_FAIL") {
					if (settled()) {
						authenticated.value = false;
						authFailed.value = true;
						useKeybindingsStore().disconnected();
					}
					reject(new Error(`AUTH_FAIL: ${msg.message}`));
				}
			});

			wsClient.send({
				type: "AUTH",
				token: authStore.token ?? "",
				// The same after a reload or a reconnect: a write lock this window
				// held comes back to it within the hub's grace (#846).
				windowId: windowId(),
			});
		});
	}

	/**
	 * Wire up write-lock protocol message handlers to the write-lock store.
	 */
	function _registerWriteLockHandlers(writeLockStore: ReturnType<typeof useWriteLockStore>): void {
		wsClient.on("WRITE_LOCK", (msg) => {
			if (msg.type === "WRITE_LOCK") {
				writeLockStore.handleWriteLock(msg.channelId, msg.holder, msg.reserved === true);
			}
		});
		wsClient.on("WRITE_REQUEST", (msg) => {
			if (msg.type === "WRITE_REQUEST") {
				writeLockStore.handleWriteRequest(msg.channelId, msg.fromClientId);
			}
		});
		wsClient.on("WRITE_REVOKED", (msg) => {
			if (msg.type === "WRITE_REVOKED") {
				writeLockStore.handleWriteRevoked(msg.channelId);
			}
		});
		wsClient.on("WRITE_DENY", (msg) => {
			if (msg.type === "WRITE_DENY") {
				writeLockStore.handleWriteDeny(msg.channelId);
			}
		});
	}

	/**
	 * Wire up AUTH_PROMPT message handler to the auth-prompt store.
	 */
	function _registerAuthPromptHandlers(
		authPromptStore: ReturnType<typeof useAuthPromptStore>,
	): void {
		wsClient.on("AUTH_PROMPT", (msg) => {
			if (msg.type === "AUTH_PROMPT") {
				authPromptStore.handleAuthPrompt(
					msg.hostId,
					msg.promptType,
					msg.message,
					msg.promptId,
					msg.deliveryEpoch,
				);
			}
		});
	}

	/**
	 * Wire up HOST_VERIFY message handler for SSH key-mismatch prompts.
	 */
	function _registerHostVerifyHandlers(
		hostVerifyStore: ReturnType<typeof useHostVerifyStore>,
	): void {
		wsClient.on("HOST_VERIFY", (msg) => {
			if (msg.type === "HOST_VERIFY" && msg.promptId) {
				// Surface dialog for both TOFU (firstConnect) and mismatch (oldFingerprint) prompts
				// A saved host is named by its label; one being tested is not saved yet,
				// and its address is all there is to name it by.
				const label = useHostsStore().hosts.find((host) => host.id === msg.hostId)?.label;
				const address = msg.hostname ?? msg.hostId;
				const hostname = label ? `${label} (${address})` : address;
				hostVerifyStore.handleHostVerify(
					msg.hostId,
					hostname,
					msg.fingerprint,
					msg.algorithm,
					msg.oldFingerprint ?? "",
					msg.promptId,
					msg.firstConnect ?? false,
					msg.knownHosts,
				);
			}
		});
	}

	/**
	 * Wire up agent verification, sync, and deploy error handlers.
	 */
	/**
	 * Configuration written elsewhere — another window, another device, the API.
	 * Each scope is re-read the way it is read at startup; the profile scopes
	 * also reach every pane resolving its profile, through the same event the
	 * settings panel raises for a change made here.
	 */
	function _registerConfigHandlers(configStore: ReturnType<typeof useConfigStore>): void {
		wsClient.on("CONFIG_CHANGED", (msg) => {
			if (msg.type !== "CONFIG_CHANGED") return;
			if (msg.scope === "ui") {
				if (msg.uiSection === "keybindings") void useKeybindingsStore().refresh();
				else void configStore.loadUiConfig();
				return;
			}
			if (msg.scope === "appearance") {
				void useThemeStore().reloadAppearance();
				return;
			}
			if (msg.scope === "logging") {
				useLoggingStore().changed();
				return;
			}
			if (msg.scope === "global") void configStore.loadProfile();
			configStore.emitProfileChange({
				scope: msg.scope,
				...(msg.hostId !== undefined ? { hostId: msg.hostId } : {}),
				...(msg.channelId !== undefined ? { channelId: msg.channelId } : {}),
			});
		});
	}

	function _registerAgentVerifyHandlers(
		agentVerifyStore: ReturnType<typeof useAgentVerifyStore>,
	): void {
		wsClient.on("AGENT_BINARY_VERIFY", (msg) => {
			if (msg.type === "AGENT_BINARY_VERIFY") {
				agentVerifyStore.handleAgentVerify(msg);
			}
		});
		wsClient.on("SSH_DAEMON_MIGRATION_CONFIRM", (msg) => {
			if (msg.type === "SSH_DAEMON_MIGRATION_CONFIRM") agentVerifyStore.queueMigration(msg);
		});

		wsClient.on("AGENT_SYNCED", (msg) => {
			if (msg.type === "AGENT_SYNCED") {
				const toastStore = useToastStore();
				toastStore.show(
					"info",
					runtimeErrorText(
						useDisplayLanguageStore().locale,
						{ detail: msg.message },
						runtimeErrorMessages.agentSynced,
					),
				);
			}
		});

		wsClient.on("ERROR", (msg) => {
			if (msg.type === "ERROR") {
				if (msg.code === ErrorCode.SSH_PORTS_ROUTE_CHANGED) {
					useToastStore().show(
						"warning",
						runtimeErrorText(useDisplayLanguageStore().locale, {
							code: msg.code,
							detail: msg.message,
						}),
					);
					return;
				}
				if (msg.code === "AGENT_NOT_AVAILABLE") {
					agentVerifyStore.handleDeployError(msg.message, msg.hostId);
					return;
				}
				if (msg.code === "AGENT_BINARY_REJECTED") {
					// User chose to reject the binary — no toast needed.
					return;
				}
				// Nor when they cancelled the password or passphrase asked for:
				// nothing failed (#812).
				if (msg.code === ErrorCode.AUTH_CANCELLED) {
					return;
				}
				// News about one terminal belongs in that terminal's pane, which
				// shows it as a state rather than a red banner that outlives the
				// glance it was worth.
				if (msg.code === "CHANNEL_NOT_FOUND" || msg.code === "CHANNEL_DEAD") {
					return;
				}
				// A terminal brought back whose host is away: its pane says it waits
				// for that host (#605).
				if (msg.code === ErrorCode.HOST_UNREACHABLE && msg.channelId !== undefined) {
					return;
				}
				// All other error codes (SSH_CONNECT_FAILED, SPAWN_FAILED,
				// SSH_HOST_KEY_REJECTED, etc.) are surfaced as error toasts.
				const toastStore = useToastStore();
				const message = isRuntimeCode(msg.code)
					? runtimeErrorText(useDisplayLanguageStore().locale, {
							code: msg.code,
							detail: msg.message,
						})
					: msg.message;
				toastStore.show("error", message, 10_000);
			}
		});
	}

	/**
	 * Wire up agent fetch progress messages to the agent manager cache panel.
	 */
	function _registerAgentFetchHandlers(
		agentManagerStore: ReturnType<typeof useAgentManagerStore>,
	): void {
		wsClient.on("AGENT_FETCH_PROGRESS", (msg) => {
			if (msg.type === "AGENT_FETCH_PROGRESS") {
				agentManagerStore.handleAgentFetchProgress(msg);
			}
		});

		wsClient.on("AGENT_FETCH_DONE", (msg) => {
			if (msg.type === "AGENT_FETCH_DONE") {
				agentManagerStore.handleAgentFetchDone(msg);
			}
		});

		wsClient.on("AGENT_FETCH_ERROR", (msg) => {
			if (msg.type === "AGENT_FETCH_ERROR") {
				agentManagerStore.handleAgentFetchError(msg);
			}
		});
	}

	/**
	 * Wire up PROMPT_CANCEL messages — dispatches the cancelled promptId to all
	 * three prompt stores so whichever holds it dismisses that dialog.
	 */
	function _registerPromptCancelHandlers(
		authPromptStore: ReturnType<typeof useAuthPromptStore>,
		hostVerifyStore: ReturnType<typeof useHostVerifyStore>,
		agentVerifyStore: ReturnType<typeof useAgentVerifyStore>,
	): void {
		wsClient.on("PROMPT_CANCEL", (msg) => {
			if (msg.type === "PROMPT_CANCEL") {
				authPromptStore.handlePromptCancel(msg.promptId);
				hostVerifyStore.handlePromptCancel(msg.promptId);
				agentVerifyStore.handlePromptCancel(msg.promptId);
			}
		});
	}

	/**
	 * Wire up SESSION_STATE messages to the hosts store for rail status dots.
	 */
	function _registerSessionHandlers(hostsStore: ReturnType<typeof useHostsStore>): void {
		wsClient.on("SESSION_STATE", (msg) => {
			if (msg.type === "SESSION_STATE") {
				hostsStore.updateSessionStatus(msg.hostId, msg.status);
				hostsStore.rememberOutdatedAgent(msg.hostId, msg.outdatedAgent);
				hostsStore.rememberOtherOwnerChannels(msg.hostId, msg.otherOwnerChannels);
				hostsStore.rememberConnectedThroughRemoteDaemon(
					msg.hostId,
					msg.connectedThroughRemoteDaemon,
				);
				hostsStore.rememberSftpUnavailable(msg.hostId, msg.sftpUnavailable);
				hostsStore.rememberSocketForwardingRefused(msg.hostId, msg.socketForwardingRefused);
				hostsStore.rememberRemoteDaemonUnavailable(msg.hostId, msg.remoteDaemonUnavailable);
				hostsStore.rememberDisconnectedByUser(msg.hostId, msg.disconnectedByUser === true);
			}
		});
	}

	/**
	 * Hosts or host groups written elsewhere — another window, another device,
	 * the API — or by this window (#783). The hosts store reads them again, once
	 * for a burst. A hub older than this message never sends it.
	 */
	function _registerHostsChangedHandler(hostsStore: ReturnType<typeof useHostsStore>): void {
		wsClient.on("HOSTS_CHANGED", (msg) => {
			if (msg.type !== "HOSTS_CHANGED") return;
			if (msg.scope !== "groups") explorerProfilesRevision.value++;
			hostsStore.hubChanged(msg.scope);
		});
		wsClient.on("LAUNCH_PROFILES_CHANGED", () => explorerProfilesRevision.value++);
	}

	/**
	 * Wire up CHANNEL_STATE, CHANNEL_CREATED, TITLE_CHANGE, and PROCESS_TITLE
	 * messages to the channels store.
	 */
	function _registerChannelHandlers(channelsStore: ReturnType<typeof useChannelsStore>): void {
		wsClient.on("CHANNEL_STATE", (msg) => {
			if (msg.type === "CHANNEL_STATE") {
				channelsStore.updateChannelStatus(
					msg.channelId,
					msg.status,
					msg.exitCode,
					msg.endReason,
					msg.endId,
				);
			}
		});

		wsClient.on("CHANNEL_CREATED", (msg) => {
			if (msg.type === "CHANNEL_CREATED") {
				channelsStore.handleChannelCreated(msg);
			}
		});

		wsClient.on("TITLE_CHANGE", (msg) => {
			if (msg.type === "TITLE_CHANGE") {
				channelsStore.setDynamicTitle(msg.channelId, msg.title);
				if (msg.displayTitle) {
					channelsStore.setDisplayTitle(msg.channelId, msg.displayTitle);
				}
			}
		});

		wsClient.on("PROCESS_TITLE", (msg) => {
			if (msg.type === "PROCESS_TITLE") {
				channelsStore.updateProcessTitle(msg.channelId, msg.title);
				if (msg.displayTitle) {
					channelsStore.setDisplayTitle(msg.channelId, msg.displayTitle);
				}
			}
		});
	}

	/**
	 * A terminal's live working directory (#834, PROTOCOL.md § 3.20), which the files panel
	 * follows (#836): each CWD_CHANGE, and the last one in ATTACH_OK and in each STATE_SYNC
	 * entry, read only when present: absent until the agent has said it, and from an agent or a
	 * hub older than #834. A terminal that ends has none any more.
	 */
	function _registerCwdHandlers(filesPanel: ReturnType<typeof useFilesPanelStore>): void {
		const fields = (msg: unknown) => msg as Readonly<Record<string, unknown>>;
		wsClient.on("CWD_CHANGE", (msg) => {
			if (msg.type === "CWD_CHANGE") filesPanel.takeCwd(fields(msg));
		});
		// A reload or attach is no move: Follow stays as it was chosen.
		wsClient.on("ATTACH_OK", (msg) => filesPanel.takeCwd(fields(msg), false));
		wsClient.on("STATE_SYNC", (msg) => {
			if (msg.type !== "STATE_SYNC") return;
			for (const channel of msg.channels) filesPanel.takeCwd(fields(channel), false);
		});
		wsClient.on("CHANNEL_STATE", (msg) => {
			if (msg.type === "CHANNEL_STATE" && msg.status === "dead")
				filesPanel.forgetCwd(msg.channelId);
		});
	}

	/**
	 * The writer's files panel, as the hub keeps it per terminal (#838, PROTOCOL.md § 4.20): each
	 * FILES_PANEL, and `filesPanel` in ATTACH_OK and each STATE_SYNC entry. A hub older than it
	 * sends none, and every terminal's writer panel reads as closed. The store says this window's
	 * own panel back over the same socket while it holds a terminal's lock.
	 */
	function _registerFilesPanelHandlers(filesPanel: ReturnType<typeof useFilesPanelStore>): void {
		filesPanel.setWsClient(wsClient);
		wsClient.on("FILES_PANEL", (msg) => {
			if (msg.type === "FILES_PANEL" && typeof msg.open === "boolean") {
				filesPanel.takeWriterPanel(msg.channelId, msg.open);
			}
		});
		wsClient.on("ATTACH_OK", (msg) => {
			const state = (msg as Partial<UiAttachOkMessage>).filesPanel;
			if (msg.type === "ATTACH_OK" && typeof state?.open === "boolean") {
				filesPanel.takeWriterPanel(msg.channelId, state.open);
			}
		});
		wsClient.on("STATE_SYNC", (msg) => {
			if (msg.type !== "STATE_SYNC") return;
			for (const channel of msg.channels) {
				if (typeof channel.filesPanel?.open === "boolean") {
					filesPanel.takeWriterPanel(channel.channelId, channel.filesPanel.open);
				}
			}
		});
	}

	/**
	 * Wire up BELL and NOTIFICATION messages:
	 * badge counters, bell sound playback, and desktop notifications.
	 */
	function _registerNotificationHandlers(
		notificationStore: ReturnType<typeof useNotificationStore>,
		configStore: ReturnType<typeof useConfigStore>,
		channelsStore: ReturnType<typeof useChannelsStore>,
	): void {
		wsClient.on("BELL", (msg) => {
			if (msg.type === "BELL") {
				const bellCfg =
					configStore.uiConfig.notifications?.bell ?? DEFAULT_NOTIFICATION_CONFIG.bell;
				// Note: bell badge + sound are BOTH handled by TerminalPane's xterm.js
				// onBell handler (per-channel profile). The WS BELL message is kept
				// only for desktop notifications (below) — do NOT increment the badge
				// here to avoid double-counting with onBell.
				// Desktop notification when document is hidden
				if (bellCfg.desktopNotification !== false && document.hidden) {
					const ch = channelsStore.channels.find((c) => c.id === msg.channelId);
					const name = ch?.displayTitle ?? DEFAULT_CHANNEL_NAME;
					showSimpleNotification(
						message(useDisplayLanguageStore().locale, terminalNotificationMessages.bell, {
							terminal: name,
						}),
						"",
						msg.channelId,
					);
				}
			}
		});

		wsClient.on("NOTIFICATION", (msg) => {
			if (msg.type === "NOTIFICATION") {
				const osc9Cfg =
					configStore.uiConfig.notifications?.osc9 ?? DEFAULT_NOTIFICATION_CONFIG.osc9;
				// Always show badge (brief flash on active tab, persistent on background)
				notificationStore.incrementBellCount(msg.channelId);
				if (msg.channelId === channelsStore.selectedChannelId) {
					setTimeout(() => {
						if (msg.channelId === channelsStore.selectedChannelId) {
							notificationStore.clearBellAndActivity(msg.channelId);
						}
					}, 1000);
				}
				// Desktop notification when document is hidden
				if (osc9Cfg.desktopNotification !== false && document.hidden) {
					showSimpleNotification(
						message(useDisplayLanguageStore().locale, terminalNotificationMessages.notification),
						msg.message,
						msg.channelId,
					);
				}
			}
		});
	}

	/**
	 * Wire up STATE_SYNC — full state snapshot sent after AUTH_OK.
	 * Populates session status, channel-host mappings, and display titles.
	 */
	function _registerStateSyncHandler(
		hostsStore: ReturnType<typeof useHostsStore>,
		channelsStore: ReturnType<typeof useChannelsStore>,
	): void {
		wsClient.on("STATE_SYNC", (msg) => {
			if (msg.type === "STATE_SYNC") {
				hostsStore.setDisconnectedByUser(msg.userDisconnectedHosts ?? []);
				hostsStore.setConnectedThroughRemoteDaemon(
					msg.sessions.filter((s) => s.connectedThroughRemoteDaemon === true).map((s) => s.hostId),
				);
				hostsStore.setSftpUnavailable(
					msg.sessions.filter((s) => s.sftpUnavailable === true).map((s) => s.hostId),
				);
				hostsStore.setSocketForwardingRefused(
					msg.sessions.filter((s) => s.socketForwardingRefused === true).map((s) => s.hostId),
				);
				hostsStore.setRemoteDaemonUnavailable(
					msg.sessions.flatMap((s) =>
						s.remoteDaemonUnavailable === undefined
							? []
							: [[s.hostId, s.remoteDaemonUnavailable] as const],
					),
				);
				// Build sessionId → hostId lookup for channel-host mapping
				const sessionHostMap = new Map<string, string>();
				for (const s of msg.sessions) {
					hostsStore.updateSessionStatus(s.hostId, s.status);
					hostsStore.rememberOutdatedAgent(s.hostId, s.outdatedAgent);
					hostsStore.rememberOtherOwnerChannels(s.hostId, s.otherOwnerChannels);
					sessionHostMap.set(s.sessionId, s.hostId);
				}
				// Populate channelId → hostId map from STATE_SYNC data
				for (const ch of msg.channels) {
					const hostId = sessionHostMap.get(ch.sessionId);
					if (hostId) {
						channelsStore.registerChannelHost(ch.channelId, hostId);
					}
					if (ch.displayTitle) {
						channelsStore.setDisplayTitle(ch.channelId, ch.displayTitle);
					}
				}
				channelsStore.applyStateSync(msg.channels);
			}
		});
	}

	/**
	 * Send SPAWN for the built-in local host.
	 * Returns the channelId once SPAWN_OK is received.
	 */
	function spawnTerminal(): Promise<string> {
		// generateId is used for the request correlation — not strictly required
		// by the hub protocol but useful for future multi-spawn tracking.
		const _requestId = generateId();

		return new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => {
				unsub();
				reject(runtimeException("SPAWN_TIMEOUT", "SPAWN timeout — no SPAWN_OK after 10s"));
			}, 10_000);

			const unsub = wsClient.on("SPAWN_OK", (msg) => {
				if (msg.type === "SPAWN_OK") {
					clearTimeout(timer);
					unsub();
					currentChannelId.value = msg.channelId;
					resolve(msg.channelId);
				}
			});

			wsClient.send({
				type: "SPAWN",
				hostId: "local",
			});
		});
	}

	function disconnect(): void {
		useRecordingsStore().stopRetrying();
		useKeybindingsStore().disconnected();
		_unsubs.disconnect?.();
		_unsubs.disconnect = null;
		_unsubs.reconnect?.();
		_unsubs.reconnect = null;
		wsClient.close();
		connected.value = false;
		authenticated.value = false;
		_abandonRefresh();
		currentChannelId.value = null;
	}

	return {
		wsClient,
		connected,
		authenticated,
		authFailed,
		hubEchoesSpawnRequestId,
		currentChannelId,
		reconnectCount,
		explorerProfilesRevision,
		refreshingHostsAfterReconnect,
		connect,
		spawnTerminal,
		disconnect,
	};
});
