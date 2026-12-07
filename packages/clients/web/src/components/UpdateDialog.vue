<template>
	<Teleport to="body">
		<div v-if="visible" v-show="confirmation === null" class="update-overlay">
			<div
				ref="dialogEl"
				class="update-dialog"
				role="dialog"
				aria-modal="true"
				aria-labelledby="update-dialog-title"
				aria-describedby="update-dialog-body"
				data-update-dialog
				@keydown="onKeydown"
			>
				<h3 id="update-dialog-title" class="update-title">A newer version of Lasterm is available</h3>
				<div id="update-dialog-body" class="update-body">
					<p>You are running {{ runningVersion }}.</p>
					<p v-if="latestVersion">Latest stable release on GitHub: {{ latestVersion }}.</p>
					<p v-if="fallbackLine" class="update-fallback">{{ fallbackLine }}</p>
					<p>Update now asks before opening the Microsoft Store and quitting Lasterm.</p>
					<p class="update-sessions">{{ SESSIONS_TEXT }}</p>
					<p v-if="offer?.mandatory" class="update-mandatory">
						This update is marked as required. It may fix a security problem.
					</p>
				</div>
				<p v-if="errorText" class="update-error" role="alert">{{ errorText }}</p>
				<div class="update-actions">
					<button ref="updateNowEl" class="btn btn-primary" type="button" :disabled="busy" @click="onUpdateNow">
						Update now
					</button>
					<button class="btn btn-secondary" type="button" :disabled="busy" @click="onWhatsNew">
						See what's new
					</button>
					<button
						v-if="state?.mode !== 'auto'"
						class="btn btn-secondary"
						type="button"
						:disabled="busy"
						@click="onAlwaysUpdate"
					>
						Always update
					</button>
					<button ref="laterEl" class="btn btn-secondary update-later" type="button" @click="onLater">
						Later
					</button>
				</div>
			</div>
		</div>
	</Teleport>
	<CloseModal
		:visible="visible && confirmation !== null"
		:busy="busy"
		store-update
		@select="onConfirmUpdate"
		@cancel="returnToOffer"
	/>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { useAuthStore } from "../stores/auth.js";
import { useDesktopUpdatesStore } from "../stores/desktopUpdates.js";
import { useToastStore } from "../stores/toast.js";
import { commandError, type UpdateNotice, updateCommands } from "../utils/desktop-updates.js";
import { firstTabbable } from "../utils/focusable.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { isTauriRuntime } from "../utils/tauri-runtime.js";
import CloseModal from "./CloseModal.vue";

/**
 * The desktop's update dialog and its notices (STORE-UPDATE-NOTICE, #1214).
 *
 * It shows when the desktop wants it, or when Settings' Update now… opened it, and only while
 * no other modal dialog is there (Settings excepted when it opened it) and the window is shown:
 * a dialog that comes later, an SSH prompt or the close question, hides it until it has gone.
 */

const SESSIONS_TEXT =
	"Installing the update may close Lasterm, or the Microsoft Store may ask you to close it. " +
	"Save your work first: terminals on this computer can end, whoever is viewing them, and file " +
	"transfers in progress stop. Terminals kept by a Lasterm agent on another host usually keep " +
	"running (a host that ends a user's processes at logout may end them): select the host after " +
	"the update to reattach them. Other SSH terminals end.";

const updates = useDesktopUpdatesStore();
const auth = useAuthStore();
const toasts = useToastStore();

const state = computed(() => updates.state);
const offer = computed(() => (state.value?.eligible ? state.value.offer : undefined));

const runningVersion = computed(() => {
	const parts = (state.value?.runningVersion ?? "").split(".");
	return parts.slice(0, 3).join(".");
});

const fallbackLine = computed(() => {
	if (state.value?.mode !== "auto" || !offer.value) return null;
	if (offer.value.signal === "false") {
		return "The Microsoft Store may not install this update by itself: its automatic app updates are off, or the network is metered.";
	}
	if (offer.value.signal === "error") {
		return "Lasterm could not tell whether the Microsoft Store will install this update by itself.";
	}
	return null;
});

// ── When it shows ──

const pageShown = ref(typeof document === "undefined" || document.visibilityState === "visible");
/**
 * The desktop window is visible and not minimized, which the page's visibility does not always
 * say. In the desktop app it counts as not shown until the window has been read.
 */
const windowShown = ref(!isTauriRuntime());
const shown = computed(() => pageShown.value && windowShown.value);
const otherDialog = ref(false);
const dialogEl = ref<HTMLElement | null>(null);
const laterEl = ref<HTMLElement | null>(null);
const updateNowEl = ref<HTMLButtonElement | null>(null);

let refreshWindow: () => Promise<void> = async () => {};
let stopWindow: (() => void) | null = null;
let unmounted = false;

/** Follows the native window: shown, hidden to the tray, minimized, restored (D4). */
async function followWindow(): Promise<void> {
	if (!isTauriRuntime()) return;
	try {
		const { getCurrentWindow } = await import("@tauri-apps/api/window");
		const win = getCurrentWindow();
		refreshWindow = async () => {
			try {
				windowShown.value = (await win.isVisible()) && !(await win.isMinimized());
			} catch {
				windowShown.value = true;
			}
		};
		const stops = await Promise.all([
			win.onResized(() => void refreshWindow()),
			win.onFocusChanged(() => void refreshWindow()),
		]);
		stopWindow = () => {
			for (const stop of stops) stop();
		};
		if (unmounted) stopWindow();
		await refreshWindow();
	} catch {
		// No window to follow: the page's own visibility decides.
		windowShown.value = true;
	}
}

function otherDialogPresent(): boolean {
	for (const element of document.querySelectorAll<HTMLElement>('[aria-modal="true"]')) {
		if (element.closest("[data-update-dialog], [data-store-update-confirmation]")) continue;
		if (updates.openedFromSettings && element.classList.contains("settings-panel")) continue;
		return true;
	}
	return false;
}

let observer: MutationObserver | null = null;
const onVisibility = () => {
	pageShown.value = document.visibilityState === "visible";
	void refreshWindow();
};

onMounted(() => {
	document.addEventListener("visibilitychange", onVisibility);
	void followWindow();
});

onUnmounted(() => {
	unmounted = true;
	observer?.disconnect();
	observer = null;
	stopWindow?.();
	document.removeEventListener("visibilitychange", onVisibility);
});

const confirmation = ref<number | null>(null);
const busy = ref(false);
const acceptedOccurrence = ref<number | null>(null);
const wanted = computed(
	() =>
		offer.value !== undefined &&
		(updates.openedFromSettings ||
			(state.value?.wantsDialog === true && acceptedOccurrence.value !== offer.value.occurrence)),
);
const visible = computed(() => wanted.value && shown.value && !otherDialog.value);
const publishedVersion = ref<string | null>(null);
const latestVersion = computed(() => {
	const published = publishedVersion.value;
	if (!published || !runningVersion.value) return null;
	const version = published.split(".").map(Number);
	const installed = runningVersion.value.split(".").map(Number);
	const difference = version.findIndex((part, index) => part !== installed[index]);
	return difference >= 0 && version[difference]! > installed[difference]! ? published : null;
});

let publicationLookup: Promise<void> | null = null;
let lastPublicationLookup = 0;

async function loadPublication(): Promise<void> {
	try {
		const response = await hubFetch(`${hubBaseUrl()}/api/release/latest`, {
			headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
		});
		const release = response.ok ? ((await response.json()) as { version?: unknown }) : null;
		const version = release?.version;
		publishedVersion.value =
			typeof version === "string" && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(version)
				? version
				: null;
	} catch {
		publishedVersion.value = null;
	}
}

watch(
	visible,
	(shown) => {
		if (!shown) {
			if (!busy.value) confirmation.value = null;
			return;
		}
		if (otherDialogPresent()) return;
		if (publicationLookup || Date.now() - lastPublicationLookup < 60_000) return;
		lastPublicationLookup = Date.now();
		publishedVersion.value = null;
		publicationLookup = loadPublication().finally(() => {
			publicationLookup = null;
		});
	},
	{ immediate: true },
);

watch(
	() => updates.openedFromSettings,
	(now, before) => {
		if (before && !now && !busy.value) confirmation.value = null;
	},
);

// The page's other dialogs are watched only while this one is wanted: the terminal's output
// changes the page all the time, and nothing needs to look at it otherwise.
watch(
	wanted,
	(isWanted) => {
		if (isWanted && !observer && typeof MutationObserver !== "undefined") {
			otherDialog.value = otherDialogPresent();
			observer = new MutationObserver(() => {
				otherDialog.value = otherDialogPresent();
				// Opened from Settings, it goes when Settings and its Update now… have gone.
				if (updates.openedFromSettings && !document.querySelector("[data-update-opener]")) {
					updates.closeDialog();
				}
			});
			observer.observe(document.body, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ["aria-modal", "class"],
			});
		} else if (!isWanted && observer) {
			observer.disconnect();
			observer = null;
			otherDialog.value = false;
		}
	},
	{ immediate: true },
);

// The opened-from-Settings flag changes what counts as "another dialog".
watch(
	() => updates.openedFromSettings,
	() => {
		if (observer) otherDialog.value = otherDialogPresent();
	},
);

// Stepping aside with the keyboard: useModalFocus sees no close, so unless the dialog that came
// took the keyboard, it goes to the Update now… that opened this one, else into that dialog (D4).
watch(visible, (now, was) => {
	if (now || !was || !(wanted.value && shown.value)) return;
	if (dialogEl.value?.contains(document.activeElement) !== true) return;
	setTimeout(() => {
		const active = document.activeElement;
		if (active instanceof HTMLElement && active !== document.body && active.isConnected) return;
		const others = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(
			(element) => !element.closest("[data-update-dialog]"),
		);
		const target =
			document.querySelector<HTMLElement>("[data-update-opener]") ?? firstTabbable(others.at(-1) ?? null);
		target?.focus();
	}, 0);
});

// Back from behind another dialog: it takes the keyboard again (D4). Stepping aside left that
// dialog the keyboard, since the dialog stays open meanwhile for useModalFocus.
watch(otherDialog, (present) => {
	if (!present && visible.value) void nextTick(() => laterEl.value?.focus());
});

// ── Its buttons ──

type CheckRequired = { checkRequiredAtSeq: number };
const error = ref<string | CheckRequired | null>(null);

function updateErrorText(refusal: string | CheckRequired): string | null {
	if (typeof refusal === "string") return refusal;
	const snapshot = state.value;
	return snapshot && snapshot.seq > refusal.checkRequiredAtSeq && !snapshot.checkError
		? null
		: "Check for updates again before opening the Store.";
}

const errorText = computed(() => (error.value === null ? null : updateErrorText(error.value)));
watch(state, () => {
	if (errorText.value === null) error.value = null;
});

// A refusal stays with the offer it was for, through any stepping aside.
watch(
	() => offer.value?.occurrence,
	() => {
		confirmation.value = null;
		acceptedOccurrence.value = null;
		error.value = null;
	},
);
watch(
	() => state.value?.wantsDialog,
	(wantsDialog) => {
		if (!wantsDialog) acceptedOccurrence.value = null;
	},
);
/** A Store page asked for and not yet answered: one at a time. */
const opening = ref(false);

async function snoozeShown(key = offer.value?.key): Promise<void> {
	if (!key) return;
	try {
		const saved = await updateCommands.snooze(key);
		if (!saved) {
			toasts.show("warning", "Lasterm could not save this choice; it holds until Lasterm restarts.");
		}
	} catch {
		// A newer offer than the one shown: nothing to snooze (D5).
	}
}

function onUpdateNow(): void {
	if (busy.value || !offer.value || !visible.value) return;
	confirmation.value = offer.value.occurrence;
	error.value = null;
}

function returnToOffer(): void {
	confirmation.value = null;
	if (visible.value) void nextTick(() => updateNowEl.value?.focus());
}

async function onConfirmUpdate(): Promise<void> {
	const occurrence = confirmation.value;
	if (busy.value || occurrence === null || occurrence !== offer.value?.occurrence || !visible.value)
		return;
	busy.value = true;
	error.value = null;
	try {
		const saved = await updateCommands.confirmStoreUpdate(occurrence);
		if (offer.value?.occurrence === occurrence) {
			if (state.value?.wantsDialog) acceptedOccurrence.value = occurrence;
			if (saved === false) {
				toasts.show("warning", "Lasterm could not save this choice; it holds until Lasterm restarts.");
			}
			updates.closeDialog();
		}
	} catch (cause) {
		if (offer.value?.occurrence === occurrence) {
			const refusal =
				cause &&
				typeof cause === "object" &&
				"checkRequiredAtSeq" in cause &&
				typeof cause.checkRequiredAtSeq === "number"
					? { checkRequiredAtSeq: cause.checkRequiredAtSeq }
					: commandError(cause);
			const message = updateErrorText(refusal);
			if (message && wanted.value) error.value = refusal;
			else if (message) toasts.show("error", message);
		}
	} finally {
		busy.value = false;
		returnToOffer();
	}
}

async function onWhatsNew(): Promise<void> {
	if (opening.value) return;
	opening.value = true;
	error.value = null;
	try {
		await updateCommands.openStorePage();
	} catch (cause) {
		error.value = commandError(cause);
	} finally {
		opening.value = false;
	}
}

async function onAlwaysUpdate(): Promise<void> {
	const key = offer.value?.key;
	if (!key) return;
	busy.value = true;
	error.value = null;
	try {
		await updateCommands.chooseAlwaysUpdate(key);
	} catch (cause) {
		error.value = commandError(cause);
		busy.value = false;
		return;
	}
	busy.value = false;
	updates.closeDialog();
	toasts.show(
		"info",
		"Lasterm will no longer ask about ordinary updates. The Microsoft Store installs them while Lasterm is closed when its automatic updates are on. You can change this in Settings › Desktop.",
		10_000,
	);
}

async function onLater(): Promise<void> {
	// Update now or Always update is on its way: it decides.
	if (busy.value) return;
	if (updates.openedFromSettings) {
		updates.closeDialog();
		return;
	}
	await snoozeShown();
}

const { onKeydown } = useModalFocus({
	// Open while wanted and the window shown: stepping aside for another dialog is not a close,
	// so the keyboard is not taken back from that dialog (D4).
	open: () => wanted.value && shown.value,
	root: dialogEl,
	close: () => void onLater(),
	initial: () => laterEl.value,
	fallback: () => document.querySelector<HTMLElement>("[data-update-check]"),
});

// ── Notices ──

/** Each notice id shows once, as a toast that stays until the user closes it. */
const shownNotices = new Map<number, number>();
/** Acknowledged here and not yet gone from the state: never shown again meanwhile. */
const acknowledged = new Set<number>();

function noticeToast(notice: UpdateNotice): void {
	let toastId = -1;
	let pending = false;
	const acknowledge = () => {
		acknowledged.add(notice.id);
		const toastId = shownNotices.get(notice.id);
		shownNotices.delete(notice.id);
		if (toastId !== undefined) toasts.dismiss(toastId);
		void updateCommands.acknowledge(notice.id);
	};
	const action =
		notice.kind === "updated"
			? {
					label: "What's new",
					// The toast stays while the Store opens, and stays if it cannot (D9).
					keepOpen: true,
					run: () => {
						if (pending) return;
						pending = true;
						updateCommands.openStorePage().then(acknowledge, (cause) => {
							pending = false;
							// On this toast, which stays to be tried again (D9).
							toasts.update(toastId, `${notice.text} ${commandError(cause)}`);
						});
					},
				}
			: {
					label: "Open Settings",
					run: () => {
						acknowledge();
						updates.requestSettings();
					},
				};
	toastId = toasts.show("info", notice.text, null, action, acknowledge);
	shownNotices.set(notice.id, toastId);
}

function showNotices(): void {
	const notices = state.value?.eligible ? state.value.notices : [];
	const ids = new Set(notices.map((notice) => notice.id));
	// A notice that left the state takes its toast with it, unacknowledged.
	for (const [noticeId, toastId] of shownNotices) {
		if (!ids.has(noticeId)) {
			shownNotices.delete(noticeId);
			toasts.dismiss(toastId);
		}
	}
	for (const noticeId of acknowledged) {
		if (!ids.has(noticeId)) acknowledged.delete(noticeId);
	}
	if (!shown.value) return;
	for (const notice of notices) {
		if (!shownNotices.has(notice.id) && !acknowledged.has(notice.id)) noticeToast(notice);
	}
}

watch([() => state.value?.notices, shown], showNotices, { immediate: true });
</script>

<style scoped>
.update-overlay {
	position: fixed;
	inset: 0;
	background: var(--nt-overlay-heavy);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 10000;
}

.update-dialog {
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 8px;
	padding: 20px;
	min-width: 340px;
	max-width: 480px;
	box-shadow: var(--nt-shadow);
}

.update-title {
	margin: 0 0 8px;
	font-size: 14px;
	font-weight: 600;
	color: var(--nt-fg);
}

.update-body p {
	margin: 0 0 10px;
	font-size: 12px;
	color: var(--nt-text-secondary);
	line-height: 1.45;
}

.update-body .update-fallback,
.update-body .update-mandatory {
	color: var(--nt-fg);
}

.update-error {
	margin: 0 0 12px;
	font-size: 12px;
	color: var(--nt-danger);
}

.update-actions {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	justify-content: flex-end;
	margin-top: 6px;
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

.btn:focus-visible {
	outline: 2px solid var(--nt-accent);
	outline-offset: 2px;
}

.btn:disabled {
	cursor: default;
	opacity: 0.6;
}

.btn-primary {
	background: var(--nt-accent);
	color: var(--nt-accent-fg);
}

.btn-secondary {
	background: var(--nt-tab-hover);
	color: var(--nt-fg);
}
</style>
