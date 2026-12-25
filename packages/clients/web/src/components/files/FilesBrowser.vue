<template>
	<div
		class="files-browser"
		@keydown="onBrowserKeydown"
	>
		<!-- The path bar: Up, the folders down to this one (F2 or Ctrl+L edits it as text),
		     Refresh, and the Following toggle. -->
		<div class="files-pathbar">
			<AppButton
				kind="quiet"
				size="small"
				icon
				:disabled="parent === null"
				:label="t('up')"
				:title="t('upShortcut')"
				@click="goUp"
			>
				<FilesIcon name="up" />
			</AppButton>
			<input
				v-if="editingPath"
				ref="pathInput"
				v-model="pathText"
				class="files-path-input app-field"
				type="text"
				:aria-label="t('path')"
				spellcheck="false"
				autocomplete="off"
				@keydown.enter="answer($event, submitPath)"
				@keydown.esc="answer($event, stopEditing)"
				@blur="stopEditing"
			/>
			<nav v-else class="files-crumbs" :aria-label="t('path')" @dblclick="startEditing">
				<ol ref="crumbsList">
					<li v-if="folded > 0" class="files-crumbs__more">
						<AppButton
							ref="moreButton"
							kind="quiet"
							size="small"
							icon
							:label="t('foldersAbove')"
							aria-haspopup="menu"
							:aria-expanded="moreAt !== null"
							@click="toggleMore"
						>
							…
						</AppButton>
						<AppMenu
							:open="moreAt !== null"
							:x="moreAt?.x ?? 0"
							:y="moreAt?.y ?? 0"
							:label="t('foldersAbove')"
							:return-to="moreButtonEl"
							:opener="moreButtonEl"
							@close="moreAt = null"
						>
							<AppMenuItem
								v-for="crumb in crumbs.slice(0, folded)"
								:key="crumb.path"
								@choose="browseTo(crumb.path)"
							>
								{{ crumb.label }}
							</AppMenuItem>
						</AppMenu>
					</li>
					<li
						v-for="(crumb, i) in crumbs"
						:key="crumb.path"
						data-crumb
						:class="{ 'files-crumbs__folded': i < folded }"
					>
						<span v-if="i > 0" class="files-crumbs__sep" aria-hidden="true">›</span>
						<AppButton
							kind="quiet"
							size="small"
							class="files-crumb"
							:aria-current="i === crumbs.length - 1 ? 'location' : undefined"
							:title="i === crumbs.length - 1 ? crumb.label : undefined"
							@click="browseTo(crumb.path)"
						>
							{{ crumb.label }}
						</AppButton>
					</li>
				</ol>
			</nav>
			<AppButton kind="quiet" size="small" icon :label="t('refresh')" @click="reload">
				<FilesIcon name="refresh" />
			</AppButton>
			<AppButton
				kind="quiet"
				size="small"
				class="files-follow"
				:aria-pressed="followShown"
				:disabled="block !== null"
				:aria-describedby="block !== null ? followHintId : undefined"
				:title="followTitle"
				@click="toggleFollowing"
			>
				<FilesIcon name="follow" />
				<span>{{ t(followShown ? 'following' : 'follow') }}</span>
			</AppButton>
			<span v-if="block !== null" :id="followHintId" hidden>{{ followTitle }}</span>
		</div>

		<div v-if="lines.length > 0" class="files-status">
			<p
				v-for="line in lines"
				:key="line.id"
				class="files-status__line"
				:class="{ 'files-status__line--warn': line.tone === 'warn' }"
			>
				<span>{{ line.path === undefined ? line.text : `${line.text} ` }}</span>
				<code v-if="line.path !== undefined" class="files-status__path">{{ line.path }}</code>
				{{ line.goThere ? " " : "" }}
				<AppButton v-if="line.goThere" size="small" @click="goThere">{{ t('goThere') }}</AppButton>
			</p>
		</div>

		<!-- Files dropped here go to the folder shown, or to the folder row under them (#837). -->
		<div
			ref="listWrap"
			class="files-list-wrap"
			:class="{
				'files-list-wrap--drop': dropHere === 'list',
				'files-list-wrap--refused': dropHere === 'refused',
			}"
			@dragenter="onListDragEnter"
			@dragover="onListDragOver"
			@dragleave="listDrop.onDragLeave"
			@drop="onListDrop"
		>
			<div v-if="tint !== null" class="files-tint" :style="tint" aria-hidden="true" />
			<p v-if="dropText !== null" class="files-drop-note app-float surface-float" aria-hidden="true">{{ dropText }}</p>
			<p v-if="loading && listing === null" class="files-note">{{ t('loading') }}</p>
			<div v-else-if="failure !== null" class="files-failure" role="alert">
				<p class="files-failure__text">{{ failureText }}</p>
				<div class="files-failure__actions">
					<AppButton @click="reload">{{ t('retry') }}</AppButton>
					<AppButton v-if="failure.code === 'HOST_NOT_CONNECTED'" kind="main" @click="connect">
						{{ t('connect') }}
					</AppButton>
				</div>
			</div>
			<!-- With no row to hold the keyboard, the note does: Backspace goes up from it (#1488). -->
			<p
				v-else-if="listing !== null && listing.entries.length === 0"
				class="files-note files-note--empty"
				tabindex="0"
				data-zone-item
				@keydown="onListKeydown"
			>
				{{ t(showHidden ? 'empty' : 'emptyHidden') }}
			</p>
				<div
					v-else-if="listing !== null"
					class="files-grid"
					role="grid"
							aria-multiselectable="true"
					:aria-label="t('filesIn', { path: listing.path })"
					:aria-rowcount="sorted.length + 1"
					:style="gridStyle"
				>
					<!-- Column headers: a click sorts, an edge resizes, a right click chooses the columns (#1209). -->
					<div
						class="files-head"
						role="row"
						aria-rowindex="1"
						:title="t('chooseColumns')"
						:style="{ paddingRight: `${ROW_PADDING + scrollbarWidth}px` }"
						@contextmenu="openColumnsMenu"
					>
						<span aria-hidden="true" />
						<div
							v-for="column in HEADED"
							v-show="column === 'name' || isShown(column)"
							:key="column"
							class="files-colhead"
							:class="`files-colhead--${column}`"
							role="columnheader"
							:aria-sort="sortState(column)"
						>
							<span
								v-if="column !== 'name'"
								class="files-resize"
								:class="{ 'files-resize--active': resizing === column }"
								role="separator"
								aria-orientation="vertical"
								tabindex="0"
								:data-resize="column"
								:aria-label="message(language.locale, filesResizeMessages[column])"
								:aria-valuemin="FILES_COLUMN_WIDTH_MIN"
								:aria-valuemax="roomFor(column)"
								:aria-valuenow="widths[column]"
								@pointerdown="startResize(column, $event)"
								@keydown="onResizeKey(column, $event)"
								@dblclick="resetWidth(column)"
							/>
							<AppButton
								kind="quiet"
								size="small"
								class="files-sort"
								:data-sort="column"
								@click="sortBy(column)"
							>
								<span class="files-sort__label">{{ message(language.locale, filesColumnMessages[column]) }}</span>
								<FilesIcon
									v-if="sort.key === column"
									class="files-sort__arrow"
									:name="sort.descending ? 'down' : 'up'"
								/>
							</AppButton>
						</div>
					</div>
					<div
						ref="listEl"
						class="files-list"
						role="rowgroup"
						@scroll="onScroll"
						@keydown="onListKeydown"
					>
						<div class="files-list__space" :style="{ height: `${sorted.length * ROW_HEIGHT}px` }">
							<div
								v-for="row in visibleRows"
								:key="row.entry.name"
								class="files-row surface-row"
								:class="{
									'surface-row--selected files-row--selected': selection.selected.value.has(row.entry.name),
									'files-row--drop': dropHere === 'row' && dropFolder === row.entry.name,
								}"
								:data-drop-folder="isFolderEntry(row.entry) ? row.entry.name : undefined"
								role="row"
								:aria-selected="selection.selected.value.has(row.entry.name)"
								:aria-rowindex="row.index + 2"
								:aria-label="entryLabel(row.entry, now, language)"
								:title="rowTitle(row.entry)"
								:tabindex="row.index === current ? 0 : -1"
								:data-index="row.index"
								data-zone-item
								:style="{ height: `${ROW_HEIGHT}px`, transform: `translateY(${row.index * ROW_HEIGHT}px)` }"
								@click="onRowClick(row.index, $event)"
								@dblclick="onRowDoubleClick(row.index, $event)"
								@focus="current = row.index"
							>
								<FilesIcon
									:name="isFolderEntry(row.entry) ? 'folder' : row.entry.kind === 'symlink' ? 'link' : 'file'"
								/>
								<span class="files-row__name" role="gridcell">{{ row.entry.name }}</span>
								<span v-show="isShown('size')" class="files-row__size" role="gridcell">{{ isFolderEntry(row.entry) ? "" : formatSize(row.entry.size, language.formatLocale) }}</span>
								<span v-show="isShown('modified')" class="files-row__modified" role="gridcell">{{ formatModified(row.entry.mtime, now, language.formatLocale) }}</span>
								<span v-show="isShown('mode')" class="files-row__mode" role="gridcell">{{ formatPermissions(row.entry) || "—" }}</span>
								<span
									v-show="isShown('owner')"
									class="files-row__owner"
									role="gridcell"
									:title="row.entry.owner !== null ? t('owner', { value: row.entry.owner }) : undefined"
									>{{ row.entry.owner ?? "—" }}</span
								>
							</div>
						</div>
					</div>
				</div>
			<FilesColumnsMenu
				:at="columnsAt"
				:chosen="chosen"
				@toggle="toggleColumn"
				@reset="resetColumns"
				@close="closeColumnsMenu"
			/>
			<p v-if="listing !== null && listing.truncated > 0" class="files-note files-note--foot">
				{{ t(isSingular(language.locale, listing.truncated) ? 'truncatedOne' : 'truncatedMany', { count: numberFormat.format(listing.truncated) }) }}
			</p>
		</div>

		<!-- A drop or a pick here, before any byte moves (#837). -->
		<UploadConfirm place="panel" @done="onCardDone" />

		<!-- A download of several entries, in place of the actions, before anything is written (#840). -->
		<DownloadCard @done="onCardDone" />

		<!-- What writes on the host is the writer's: a reader sees why, in words. -->
		<div v-if="downloadCard.request === null" class="files-actions">
			<template v-if="naming">
				<input
					ref="nameInput"
					v-model="newName"
					class="files-path-input app-field"
					type="text"
					:aria-label="t('newFolderName')"
					:placeholder="t('folderName')"
					spellcheck="false"
					autocomplete="off"
					@keydown.enter="answer($event, createFolder)"
					@keydown.esc="answer($event, stopNaming)"
				/>
				<AppButton size="small" @click="stopNaming">{{ message(language.locale, dialogActions.cancel) }}</AppButton>
				<AppButton size="small" kind="main" :disabled="creating || !canWrite" @click="createFolder">
					{{ t('create') }}
				</AppButton>
			</template>
			<template v-else>
				<AppButton
					ref="uploadButton"
					kind="main"
					size="small"
					data-files-upload
					aria-haspopup="menu"
					:aria-expanded="uploadAt !== null"
					:disabled="!canWrite"
					:aria-describedby="writer ? undefined : readerNoteId"
					@click="toggleUploadMenu"
					@keydown.down.prevent="openUploadMenu"
				>
					<FilesIcon name="upload" />
					{{ t('upload') }}
					<FilesIcon name="chevron-down" />
				</AppButton>
				<AppMenu
					:open="uploadAt !== null"
					:x="uploadAt?.x ?? 0"
					:y="uploadAt?.y ?? 0"
					:label="t('upload')"
					:return-to="uploadButtonEl"
					:opener="uploadButtonEl"
					@close="uploadAt = null"
				>
					<AppMenuItem @choose="pick('files')">{{ t('pickFiles') }}</AppMenuItem>
					<AppMenuItem @choose="pick('folder')">{{ t('pickFolder') }}</AppMenuItem>
				</AppMenu>
				<!-- Reading is anyone's: a reader downloads too (#840). -->
				<AppButton
					size="small"
					data-files-download
					:disabled="downloadBlocked !== null || downloading"
					:title="downloadBlocked ?? undefined"
					:aria-describedby="downloadBlocked !== null ? downloadNoteId : undefined"
					@click="download"
				>
					<FilesIcon name="download" />
					{{ downloadLabel }}
				</AppButton>
				<span :id="downloadNoteId" hidden>{{ downloadBlocked }}</span>
				<AppButton
					ref="newFolderButton"
					kind="quiet"
					size="small"
					icon
					class="files-actions__new-folder"
					:label="t('newFolder')"
					:disabled="!canWrite"
					:aria-describedby="writer ? undefined : readerNoteId"
					@click="startNaming"
				>
					<FilesIcon name="folder-plus" />
				</AppButton>
			</template>
			<p v-if="selectionNote !== null" class="files-actions__note">
				{{ selectionNote }} ·
				<AppButton kind="quiet" size="small" @click="clearSelection">{{ c('clearSelection') }}</AppButton>
			</p>
			<p v-if="downloadBlocked !== null && selection.selected.value.size > 0" class="files-actions__note">
				{{ downloadBlocked }}
			</p>
			<p v-if="!writer" :id="readerNoteId" class="files-actions__note">
				{{ t('writerOnly') }}
				<AppButton size="small" @click="requestWrite">{{ t('requestWrite') }}</AppButton>
			</p>
			<p v-if="createFailure !== null" class="files-actions__note files-actions__note--warn" role="alert">
				{{ createFailure.message }}
			</p>
			<p v-if="downloadFailure !== null" class="files-actions__note files-actions__note--warn" role="alert">
				{{ downloadFailure.message }}
			</p>
		</div>
	</div>
</template>

<script setup lang="ts">
import {
	DEFAULT_FILES_COLUMN_WIDTHS,
	DEFAULT_FILES_COLUMNS,
	FILES_COLUMN_WIDTH_MAX,
	FILES_COLUMN_WIDTH_MIN,
	FILES_COLUMNS,
	type FilesColumn,
	type HostOs,
	isFilesColumnWidth,
	type LayoutConfig,
	parseFilesColumns,
} from "@lasterm/shared";
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from "vue";
import { dialogActions } from "../../i18n/dialog-messages.js";
import { filesBrowserMessages, filesColumnMessages, filesResizeMessages } from "../../i18n/files-browser-messages.js";
import { downloadCardMessages } from "../../i18n/download-card-messages.js";
import { isSingular, message } from "../../i18n/messages.js";
import { useAuthStore } from "../../stores/auth.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import {
	breadcrumbOf,
	entryLabel,
	type FileEntryView,
	formatAttributes,
	formatMode,
	formatModified,
	formatPermissions,
	formatSize,
	isFolderEntry,
	joinPath,
	columnRoom,
	ROW_PADDING,
	ROW_ICON,
	ROW_GAP,
	shownColumns,
	sortEntries,
	type SortKey,
	parentPath,
	pathStyleOf,
	followBlock,
	followBlockText,
	statusLines,
	typeAheadIndex,
} from "../../utils/files-panel.js";
import { listMove } from "../../utils/focus-zones.js";
import { useNameSelection } from "../../composables/useNameSelection.js";
import { useUploadDrop } from "../../composables/useUploadDrop.js";
import { useDownloadCardStore } from "../../stores/download-card.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { type DownloadStart, downloadHostFile } from "../../utils/host-download.js";
import { createHostFolder, type FileListingView, listHostFiles } from "../../utils/host-files.js";
import { hostConnectionFailure } from "../../utils/host-connection.js";
import { isTauriRuntime } from "../../utils/tauri-runtime.js";
import { placedIn } from "../../utils/transfers-view.js";
import { overlayText, refusalText } from "../../utils/upload-drop.js";
import AppButton from "../AppButton.vue";
import AppMenu from "../AppMenu.vue";
import AppMenuItem from "../AppMenuItem.vue";
import DownloadCard from "./DownloadCard.vue";
import FilesColumnsMenu from "./FilesColumnsMenu.vue";
import FilesIcon from "./FilesIcon.vue";
import UploadConfirm from "./UploadConfirm.vue";

/**
 * The Files part's browser (#836): the attached terminal's host folder, following the terminal's
 * directory or not, with its path bar, its status line, the list, and a new folder.
 */
const props = defineProps<{
	channelId: string;
	hostId: string | null;
	hostLabel: string;
	hostOs: HostOs | null;
	/** This window holds the terminal's write lock: it may write on the host. */
	writer: boolean;
	/** `transfer_follow_cwd`, for a terminal the panel has not shown yet. */
	followByDefault: boolean;
	/** `[transfer] show_hidden`. */
	showHidden: boolean;
	sftpUnavailable: boolean;
	/** The host's menu offers Update agent (an SSH host served by an older agent). */
	agentUpdatable: boolean;
	/** The terminal's shell or foreground program, for what the status line can say of it. */
	shell: string | undefined;
	/** The host's tint, over the list only. */
	tint: Record<string, string> | null;
}>();

const emit = defineEmits<{
	/** Something worth hearing once: following on or off. */
	(e: "announce", text: string): void;
}>();

const filesPanel = useFilesPanelStore();
const hostsStore = useHostsStore();
const writeLockStore = useWriteLockStore();
const configStore = useConfigStore();
const authStore = useAuthStore();
const language = useDisplayLanguageStore();
const numberFormat = computed(() => new Intl.NumberFormat(language.formatLocale));

function t(key: keyof typeof filesBrowserMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, filesBrowserMessages[key], parameters);
}

/** The height of a row, in pixels: the list draws only the rows in view, each in a box this high. */
const ROW_HEIGHT = 28;
/** Rows drawn above and below the view. */
const OVERSCAN = 8;
/** Rows assumed in view before the list has been measured. */
const UNMEASURED_ROWS = 40;

const files = computed(() => filesPanel.terminalFiles(props.channelId, props.followByDefault));
const live = computed(() => filesPanel.liveCwdFor(props.channelId));

/**
 * The folder the terminal reports into the list, below the hub's opening folder: the folder of
 * its own that a session on another host left, or a remembered folder the host no longer has.
 */
const aside = computed(() => filesPanel.terminalFiles(props.channelId, props.followByDefault).aside);

/**
 * The folder to list: the terminal's directory while following it and it is known; otherwise the
 * folder browsed, or else the folder given up for the terminal when it shows another host (#1196);
 * none for where the hub opens it, the host's fallback folder or the home.
 */
const wanted = computed<string | undefined>(() => {
	if (followShown.value) return live.value?.cwd ?? undefined;
	if (aside.value !== undefined) return aside.value ?? undefined;
	return files.value.path ?? undefined;
});

const listing = ref<FileListingView | null>(null);
const failure = ref<{ code: string; message: string } | null>(null);
const loading = ref(false);
/** The terminal the listing was asked for: another one may be shown while its own arrives. */
const listedFor = ref<string | null>(null);
const current = ref(0);
const sort = computed(() => filesPanel.filesSort);
/** The listing in the order shown: folders first, then by the column sorted on. */
const sorted = computed(() => sortEntries(listing.value?.entries ?? [], sort.value));
const names = computed(() => sorted.value.map((entry) => entry.name));
/** What "Download…" takes (#840); every other action is about the current row. */
const selection = useNameSelection(names);
const now = ref(new Date());
const transfers = useTransfersStore();
let sequence = 0;
/** An upload placed something in the folder shown since its listing was asked for (#1481). */
let outdated = false;
const listWrap = ref<HTMLElement | null>(null);
/** The keyboard was where the listing goes, or comes from the path typed, when it was asked for. */
let keyboardDue = false;
let listAgain: ReturnType<typeof setTimeout> | null = null;
/** The entry to put the keyboard on once its parent is listed: the folder left by Up, in the folder asked for, or one just made, in the path it was made in. */
let focusNext: { name: string; asked?: string | undefined; path?: string } | null = null;

const style = computed(() => pathStyleOf(props.hostOs, listing.value?.path ?? wanted.value ?? null));
const shownPath = computed(() => listing.value?.path ?? wanted.value ?? null);
const crumbs = computed(() =>
	shownPath.value === null ? [] : breadcrumbOf(shownPath.value, style.value, language.locale),
);
const parent = computed(() =>
	shownPath.value === null ? null : parentPath(shownPath.value, style.value),
);

/** Why Follow cannot work for this terminal for now: nothing it can report yet, or a session on another host (#1196). */
const block = computed(() =>
	followBlock({
		live: live.value,
		program: props.shell,
		hostOs: props.hostOs,
		agentUpdatable: props.agentUpdatable,
	}),
);
/** The toggle reads Following only while it can follow; the preference itself is kept. */
const followShown = computed(() => files.value.following && block.value === null);
const followHintId = `files-follow-hint-${props.channelId}`;
const followTitle = computed(() =>
	block.value === null
		? t("followTitle")
		: followBlockText(block.value, props.hostLabel, language.locale),
);

const lines = computed(() =>
	statusLines({
		following: files.value.following,
		live: live.value,
		shown: listing.value?.path ?? null,
		start: listing.value?.start,
		fallbackProblem: listing.value?.fallbackProblem,
		fallbackError: listing.value?.fallbackError,
		hostLabel: props.hostLabel,
		shell: props.shell,
		sftpUnavailable: props.sftpUnavailable,
		agentUpdatable: props.agentUpdatable,
	}, language.locale),
);

const failureText = computed(() => {
	const failed = failure.value;
	if (failed === null) return "";
	if (failed.code === "HOST_NOT_CONNECTED") return t("hostOffline", { host: props.hostLabel });
	if (failed.code === "NOT_FOUND" && files.value.following && live.value?.cwd != null) {
		return t("terminalFolderGone");
	}
	return failed.message;
});

/**
 * Lists the folder; `unasked`, nobody waits for it: an answer that is of no use changes nothing,
 * and a failure is asked again once.
 */
async function load(unasked = false, again = false): Promise<void> {
	const mine = ++sequence;
	outdated = false;
	if (listAgain !== null) clearTimeout(listAgain);
	listAgain = null;
	const channelId = props.channelId;
	const folder = wanted.value;
	const placedBefore = folder === undefined ? 0 : (arrivedIn(folder)?.placed ?? 0);
	keyboardDue ||= listWrap.value?.contains(document.activeElement) === true;
	loading.value = true;
	const answer = await listHostFiles(props.channelId, folder, props.showHidden);
	if (mine !== sequence) return;
	loading.value = false;
	if (unasked && !answer.ok && !again) {
		listAgain = setTimeout(() => void load(true, true), LIST_AGAIN_MS);
	}
	if (unasked && (!answer.ok || answer.value.path !== listing.value?.path)) return;
	now.value = new Date();
	const at = document.activeElement;
	const held =
		listWrap.value?.contains(at) === true || (keyboardDue && (at === null || at === document.body));
	keyboardDue = false;
	if (!answer.ok) {
		failure.value = answer;
		listing.value = null;
		if (answer.code === "NOT_FOUND" && aside.value !== undefined) {
			filesPanel.resolveAside(props.channelId, true);
		}
		if (held) void nextTick(() => keepKeyboard(false));
		return;
	}
	failure.value = null;
	const changed = listing.value?.path !== answer.value.path;
	// The entry the keyboard is on, to find again where a reload puts it in the order shown.
	const kept = changed ? undefined : sorted.value[current.value]?.name;
	listing.value = answer.value;
	// Placed while the host was answering: the answer may not have it.
	if (changed) outdated = (arrivedIn(answer.value.path)?.placed ?? 0) > placedBefore;
	listedFor.value = channelId;
	selection.listed(`${channelId} ${answer.value.path}`);
	const here =
		focusNext !== null &&
		(focusNext.path === undefined ? focusNext.asked === folder : focusNext.path === answer.value.path);
	const asked = here ? (focusNext?.name ?? null) : null;
	const want = asked ?? kept ?? null;
	const named = want === null ? -1 : sorted.value.findIndex((entry) => entry.name === want);
	focusNext = null;
	if (named !== -1) current.value = named;
	else if (changed || current.value >= answer.value.entries.length) current.value = 0;
	if (named !== -1 && asked !== null) void nextTick(() => focusRow(named));
	else if (held) void nextTick(() => keepKeyboard(changed));
}

/**
 * What had the keyboard can be gone with the listing replaced. The keyboard goes to the first row
 * of another folder; in the same one, to its row, the list unscrolled. Where there is no row, it
 * goes to the empty folder's note or to the first answer to a failure.
 */
function keepKeyboard(changed: boolean): void {
	const at = document.activeElement;
	const list = listEl.value;
	const inList = list?.contains(at) === true;
	if (changed && list !== null && (inList || listWrap.value?.contains(at) !== true)) {
		focusRow(current.value);
	} else if (listWrap.value?.contains(at) !== true) {
		const place = list?.querySelector<HTMLElement>(`[data-index="${current.value}"]`);
		(place ?? listWrap.value?.querySelector<HTMLElement>(".files-note--empty, .files-failure button"))
			?.focus({ preventScroll: true });
	}
}

watch(
	() => [props.channelId, wanted.value, props.showHidden] as const,
	() => void load(),
	{ immediate: true },
);

function reload(): void {
	void load();
}

// ─── Moving around ───────────────────────────────────────────────────────────

/** Any move in the panel pauses following: the folder is remembered for the terminal. */
function browseTo(path: string): void {
	if (path === listing.value?.path && !followShown.value) return;
	if (followShown.value) emit("announce", t("stoppedFollowing"));
	// A program that cannot report a directory keeps the preference while disabled. A manual
	// move during a session on another host pauses it, as any other manual move does.
	filesPanel.browse(
		props.channelId,
		path,
		block.value !== null && block.value !== "nested" && files.value.following,
	);
}

function goUp(): void {
	const from = shownPath.value;
	const to = parent.value;
	if (from === null || to === null) return;
	const crumb = crumbs.value.at(-1);
	browseTo(to);
	focusNext =
		crumb === undefined
			? null
			: { name: crumb.label.replace(/\\$/, ""), asked: wanted.value };
}

function openRow(index: number): void {
	const entry = sorted.value[index];
	if (entry === undefined || listing.value === null || !isFolderEntry(entry)) return;
	browseTo(joinPath(listing.value.path, entry.name, style.value));
}

function goThere(): void {
	filesPanel.follow(props.channelId);
	emit("announce", t("startedFollowing"));
}

function toggleFollowing(): void {
	if (files.value.following) {
		const at = listing.value?.path;
		if (at === undefined) filesPanel.browse(props.channelId, wanted.value ?? "");
		else filesPanel.browse(props.channelId, at);
		emit("announce", t("stoppedFollowing"));
	} else {
		goThere();
	}
}

// A path longer than the bar shows whole folders only, the one listed always: those it leaves out,
// from the top, are in the menu "…" opens (#1483). They stay drawn unseen, to be measured.
const crumbsList = ref<HTMLElement | null>(null);
const folded = ref(0);
/** The room of "…" and its separator, as `.files-crumbs__more` has it. */
const MORE_WIDTH = 32;

function fitPath(): void {
	const list = crumbsList.value;
	if (list === null) return;
	// The last folder can be drawn narrower than its name; what is cut is known to a pixel.
	const widths = [...list.querySelectorAll<HTMLElement>("[data-crumb]")].map((el) => {
		const button = el.querySelector("button");
		const cut = button === null ? 0 : button.scrollWidth - button.clientWidth;
		return el.getBoundingClientRect().width + (cut > 0 ? cut + 1 : 0);
	});
	const room = list.getBoundingClientRect().width;
	let total = widths.reduce((sum, width) => sum + width, 0);
	let hidden = 0;
	while (hidden < widths.length - 1 && total + (hidden > 0 ? MORE_WIDTH : 0) > room) {
		total -= widths[hidden++] ?? 0;
	}
	if (hidden !== folded.value) moreAt.value = null;
	// "…" goes with the last folder it hid: the keyboard it had goes to the current folder.
	const more = moreButtonEl();
	if (hidden === 0 && more !== null && more === document.activeElement) {
		void nextTick(() => list.querySelector<HTMLElement>('[aria-current="location"]')?.focus());
	}
	folded.value = hidden;
}

watch(
	[crumbs, crumbsList],
	() => {
		moreAt.value = null;
		fitPath();
	},
	{ flush: "post" },
);
watch(
	crumbsList,
	(list, _was, onCleanup) => {
		if (list === null || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(fitPath);
		observer.observe(list);
		onCleanup(() => observer.disconnect());
	},
	{ flush: "post" },
);

const moreAt = ref<{ x: number; y: number } | null>(null);
const moreButton = ref<{ $el: HTMLButtonElement } | null>(null);
const moreButtonEl = (): HTMLElement | null => moreButton.value?.$el ?? null;

function toggleMore(): void {
	const box = moreButtonEl()?.getBoundingClientRect();
	moreAt.value =
		moreAt.value !== null || box === undefined ? null : { x: box.left, y: box.bottom + 4 };
}

// ─── The path as text ────────────────────────────────────────────────────────

const editingPath = ref(false);
const pathText = ref("");
const pathInput = ref<HTMLInputElement | null>(null);

function startEditing(): void {
	pathText.value = shownPath.value ?? "";
	editingPath.value = true;
	void nextTick(() => {
		pathInput.value?.focus();
		pathInput.value?.select();
	});
}

function stopEditing(): void {
	editingPath.value = false;
}

/** A key that answers a field, unless it is the input method's own, for a text still being composed. */
function answer(event: KeyboardEvent, act: () => void): void {
	if (event.isComposing) return;
	event.preventDefault();
	act();
}

function submitPath(): void {
	const path = pathText.value.trim();
	editingPath.value = false;
	keyboardDue = true;
	if (path !== "") browseTo(path);
	// Another folder's answer gives it back; the list of the path typed has it at once.
	void nextTick(() => {
		if (!loading.value || path === listing.value?.path) keepKeyboard(true);
	});
}

// ─── The list ────────────────────────────────────────────────────────────────

const listEl = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewHeight = ref(0);

const visibleRows = computed(() => {
	const entries = sorted.value;
	const inView =
		viewHeight.value > 0 ? Math.ceil(viewHeight.value / ROW_HEIGHT) : UNMEASURED_ROWS;
	const first = Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN);
	const last = Math.min(entries.length, first + inView + 2 * OVERSCAN);
	const rows = [];
	for (let index = first; index < last; index++) {
		const entry = entries[index];
		if (entry !== undefined) rows.push({ index, entry });
	}
	// The row with the keyboard stays drawn, wherever the list is scrolled.
	const kept = entries[current.value];
	if (kept !== undefined && (current.value < first || current.value >= last)) {
		rows.push({ index: current.value, entry: kept });
	}
	// In index order, so that a grid reader meets the rows as they run.
	return rows.sort((a, b) => a.index - b.index);
});

// ─── The columns: chosen, sized, sorted, and dropped by the width the rows get ─

const HEADED: readonly SortKey[] = ["name", ...FILES_COLUMNS];
const WIDTH_KEYS = {
	size: "filesSizeWidth",
	modified: "filesModifiedWidth",
	mode: "filesModeWidth",
	owner: "filesOwnerWidth",
} as const satisfies Record<FilesColumn, keyof LayoutConfig>;

/** The columns chosen, `[layout] files_columns`; narrow lists still drop some. */
const chosen = computed<readonly FilesColumn[]>(
	() =>
		parseFilesColumns(localChoice.value ?? configStore.uiConfig.layout?.filesColumns) ??
		FILES_COLUMNS,
);

/** The columns chosen where nothing saves them (no token): they last as long as this list does. */
const localChoice = ref<string | null>(null);

/** Widths being dragged, or set where nothing saves them (no token, for as long as this list lasts): they win over the saved ones. */
const dragged = ref<Partial<Record<FilesColumn, number>>>({});

const widths = computed<Record<FilesColumn, number>>(() => {
	const out = { ...DEFAULT_FILES_COLUMN_WIDTHS };
	for (const column of FILES_COLUMNS) {
		const saved = configStore.uiConfig.layout?.[WIDTH_KEYS[column]];
		out[column] = dragged.value[column] ?? (isFilesColumnWidth(saved) ? saved : out[column]);
	}
	return out;
});

/**
 * The list's client width as last measured: what its rows get, a vertical scrollbar left out.
 * Null before any measurement, and while no list shows (an empty folder, an error).
 */
const listWidth = ref<number | null>(null);
/** The width the list's vertical scrollbar takes, which the header leaves free too. */
const scrollbarWidth = ref(0);
let widthObserver: ResizeObserver | null = null;

// The list comes and goes with the listing: the observer follows it.
watch(
	listEl,
	(el) => {
		widthObserver?.disconnect();
		widthObserver = null;
		listWidth.value = null;
		scrollbarWidth.value = 0;
		if (el === null || typeof ResizeObserver === "undefined") return;
		widthObserver = new ResizeObserver(() => {
			listWidth.value = el.clientWidth;
			scrollbarWidth.value = el.offsetWidth - el.clientWidth;
			onScroll();
		});
		widthObserver.observe(el);
	},
	{ flush: "post" },
);

onUnmounted(() => widthObserver?.disconnect());

/** The columns shown while an edge is dragged: they stay as the drag found them until it ends. */
const frozen = ref<readonly FilesColumn[] | null>(null);

/** The columns shown: the chosen ones the width keeps, at the widths they have. */
const shown = computed(
	() => frozen.value ?? shownColumns(chosen.value, widths.value, listWidth.value),
);

function isShown(column: SortKey): boolean {
	return column === "name" || shown.value.includes(column);
}

/** One template for the header and every row, so the cells line up. */
const gridStyle = computed(() => ({
	"--files-cols": `${ROW_ICON}px minmax(0, 1fr) ${shown.value
		.map((column) => `${widths.value[column]}px`)
		.join(" ")}`.trim(),
	"--files-pad": `${ROW_PADDING}px`,
	"--files-gap": `${ROW_GAP}px`,
}));

/** A row's tooltip: what the width or the choice hides of it, the group always; none when there is nothing. */
function rowTitle(entry: FileEntryView): string | undefined {
	const lines: string[] = [];
	if (!isShown("size") && !isFolderEntry(entry) && entry.size !== null) {
		lines.push(t("size", { value: formatSize(entry.size, language.formatLocale) }));
	}
	if (!isShown("modified")) {
		const modified = formatModified(entry.mtime, now.value, language.formatLocale);
		if (modified !== "") lines.push(t("modified", { value: modified }));
	}
	if (!isShown("mode")) {
		if (entry.mode !== null) lines.push(t("permissions", { value: formatMode(entry.mode) }));
		else if (entry.attributes !== null) lines.push(t("attributes", { value: formatAttributes(entry.attributes) }));
	}
	if (!isShown("owner") && entry.owner !== null) lines.push(t("owner", { value: entry.owner }));
	if (entry.group !== null) lines.push(t("group", { value: entry.group }));
	return lines.length > 0 ? lines.join("\n") : undefined;
}

// ─── Sorting, by a click on a header ─────────────────────────────────────────

function sortState(column: SortKey): "ascending" | "descending" | "none" {
	if (sort.value.key !== column) return "none";
	return sort.value.descending ? "descending" : "ascending";
}

/** Sort by the column, or reverse it; the row with the keyboard stays the same entry. */
function sortBy(column: SortKey): void {
	const kept = sorted.value[current.value]?.name;
	filesPanel.sortFilesBy(column);
	const at = kept === undefined ? -1 : sorted.value.findIndex((entry) => entry.name === kept);
	if (at !== -1) current.value = at;
	// The kept row stays in view, wherever the new order puts it.
	if (at !== -1) focusRow(at, false);
	else onScroll();
}

// ─── Resizing, by an edge or the keyboard ────────────────────────────────────

const resizing = ref<FilesColumn | null>(null);

function clampWidth(width: number): number {
	return Math.min(FILES_COLUMN_WIDTH_MAX, Math.max(FILES_COLUMN_WIDTH_MIN, Math.round(width)));
}

/** Keep widths and the columns chosen as `[layout]`, as the panels' widths are kept. */
function commitLayout(values: Partial<LayoutConfig>): void {
	if (authStore.token === null) return;
	void configStore.saveUiSettings("layout", values);
}

/** The values for these widths, kept for this window alone where nothing saves (no token). */
function widthValues(toKeep: Partial<Record<FilesColumn, number>>): Partial<LayoutConfig> {
	const values: Partial<LayoutConfig> = {};
	for (const column of FILES_COLUMNS) {
		const width = toKeep[column];
		if (width === undefined) continue;
		values[WIDTH_KEYS[column]] = width;
		if (authStore.token !== null) delete dragged.value[column];
		else dragged.value[column] = width;
	}
	return values;
}

/** Keep these widths; where nothing saves (no token), they last for this window only. */
function commitWidths(toKeep: Partial<Record<FilesColumn, number>>): void {
	commitLayout(widthValues(toKeep));
}

/** The most `column` can be now: the room that keeps it shown, with Name at its least. */
function roomFor(column: FilesColumn): number {
	return columnRoom(
		listWidth.value,
		shown.value.filter((other) => other !== column).map((other) => widths.value[other]),
		FILES_COLUMN_WIDTH_MIN,
		FILES_COLUMN_WIDTH_MAX,
	);
}

/** The values for these columns, kept for this window alone where nothing saves (no token). */
function choiceValues(csv: string): Partial<LayoutConfig> {
	localChoice.value = authStore.token === null ? csv : null;
	return { filesColumns: csv };
}

/** The edge of a header on its left: dragging it left widens the column, right narrows it. */
function startResize(column: FilesColumn, event: PointerEvent): void {
	if (event.button !== 0 || resizing.value !== null) return;
	event.preventDefault();
	const handle = event.currentTarget as HTMLElement;
	try {
		handle.setPointerCapture(event.pointerId);
	} catch {
		// A pointer that is no longer active: the drag goes on by the events it already sends.
	}
	const from = event.clientX;
	const start = widths.value[column];
	resizing.value = column;
	const room = roomFor(column);
	frozen.value = [...shown.value];
	const before = dragged.value[column];
	const move = (e: PointerEvent): void => {
		if (e.pointerId !== event.pointerId) return;
		dragged.value[column] = Math.min(room, clampWidth(start + from - e.clientX));
	};
	const finish = (keep: boolean): void => {
		handle.removeEventListener("pointermove", move);
		handle.removeEventListener("pointerup", end);
		handle.removeEventListener("pointercancel", cancel);
		handle.removeEventListener("lostpointercapture", cancel);
		resizing.value = null;
		frozen.value = null;
		const width = widths.value[column];
		// Unchanged or interrupted: nothing to keep, and no write.
		if (!keep || width === start) {
			if (before === undefined) delete dragged.value[column];
			else dragged.value[column] = before;
			return;
		}
		commitWidths({ [column]: width });
	};
	const end = (e: PointerEvent): void => {
		if (e.pointerId === event.pointerId) finish(true);
	};
	const cancel = (): void => finish(false);
	handle.addEventListener("pointermove", move);
	handle.addEventListener("pointerup", end);
	handle.addEventListener("pointercancel", cancel);
	handle.addEventListener("lostpointercapture", cancel);
}

/** A double click on an edge: the column's default width, as far as the room keeps it shown. */
function resetWidth(column: FilesColumn): void {
	const to = Math.min(roomFor(column), DEFAULT_FILES_COLUMN_WIDTHS[column]);
	if (to !== widths.value[column]) commitWidths({ [column]: to });
}

/** The edge from the keyboard: Left widens, Right narrows, Shift for larger steps; Home, End: least, most. */
function onResizeKey(column: FilesColumn, event: KeyboardEvent): void {
	if (event.ctrlKey || event.altKey || event.metaKey) return;
	const step = event.shiftKey ? 32 : 8;
	const now = widths.value[column];
	let to: number | null = null;
	if (event.key === "ArrowLeft") to = now + step;
	else if (event.key === "ArrowRight") to = now - step;
	else if (event.key === "Home") to = FILES_COLUMN_WIDTH_MIN;
	else if (event.key === "End") to = FILES_COLUMN_WIDTH_MAX;
	if (to === null) return;
	event.preventDefault();
	event.stopPropagation();
	const next = Math.min(roomFor(column), clampWidth(to));
	if (next !== now) commitWidths({ [column]: next });
}

// ─── The columns chosen, from the headers' menu ──────────────────────────────

const columnsAt = ref<{ x: number; y: number; header: HTMLElement | null } | null>(null);
/** The row of headers it was opened on: Name takes the keyboard when the header that asked is hidden. */
let headRow: HTMLElement | null = null;
let askedFrom: HTMLElement | null = null;

function openColumnsMenu(event: MouseEvent): void {
	event.preventDefault();
	headRow = event.currentTarget as HTMLElement;
	askedFrom =
		(event.target as HTMLElement).closest<HTMLElement>("button, [role=separator]") ?? nameHeader();
	columnsAt.value = { x: event.clientX, y: event.clientY, header: askedFrom };
}

function nameHeader(): HTMLElement | null {
	return headRow?.querySelector<HTMLElement>('[data-sort="name"]') ?? null;
}

function closeColumnsMenu(byKeyboard: boolean): void {
	columnsAt.value = null;
	if (byKeyboard) void nextTick(focusHeader);
}

/** The header the menu came from, unless a choice just hid it: then Name. */
function focusHeader(): void {
	const hidden = askedFrom?.closest<HTMLElement>("[role=columnheader]")?.style.display === "none";
	(hidden ? nameHeader() : askedFrom)?.focus();
}

function toggleColumn(column: FilesColumn): void {
	const kept = FILES_COLUMNS.filter((c) =>
		c === column ? !chosen.value.includes(c) : chosen.value.includes(c),
	);
	commitLayout(choiceValues(kept.join(",")));
}

function resetColumns(): void {
	commitLayout({
		...choiceValues(DEFAULT_FILES_COLUMNS),
		...widthValues({ ...DEFAULT_FILES_COLUMN_WIDTHS }),
	});
	void nextTick(focusHeader);
}

function onScroll(): void {
	scrollTop.value = listEl.value?.scrollTop ?? 0;
	viewHeight.value = listEl.value?.clientHeight ?? 0;
}

function focusRow(index: number, focus = true): void {
	const list = listEl.value;
	if (list === null) return;
	current.value = index;
	const top = index * ROW_HEIGHT;
	if (top < list.scrollTop) list.scrollTop = top;
	else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) {
		list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
	}
	onScroll();
	if (focus) void nextTick(() => list.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus());
}

function onRowClick(index: number, event: MouseEvent): void {
	if (event.ctrlKey || event.metaKey) selection.toggle(index);
	else if (event.shiftKey) selection.extend(index, index);
	else selection.only(index);
	current.value = index;
}

/** Two clicks that build a selection are not a double click. */
function onRowDoubleClick(index: number, event: MouseEvent): void {
	if (!event.ctrlKey && !event.metaKey && !event.shiftKey) openRow(index);
}

let typed = "";
let typedTimer: ReturnType<typeof setTimeout> | null = null;

function onListKeydown(event: KeyboardEvent): void {
	const entries = sorted.value;
	if (event.altKey) return;
	const control = event.ctrlKey || event.metaKey;
	if (entries.length === 0 && event.key !== "Backspace") return;
	if (control && !event.shiftKey && event.key.toLowerCase() === "a") {
		event.preventDefault();
		selection.all(current.value);
		return;
	}
	if (event.key === " ") {
		event.preventDefault();
		if (control) selection.toggle(current.value);
		else if (event.shiftKey) selection.extend(current.value, current.value);
		else selection.only(current.value);
		return;
	}
	const page = Math.max(1, Math.floor((listEl.value?.clientHeight ?? 0) / ROW_HEIGHT) - 1) || 10;
	let to: number | null = null;
	if (event.key === "PageDown") to = Math.min(entries.length - 1, current.value + page);
	else if (event.key === "PageUp") to = Math.max(0, current.value - page);
	else to = listMove(entries.length, current.value, event.key, "vertical");
	if (to !== null) {
		event.preventDefault();
		// Ctrl moves the keyboard alone, to a row that Ctrl+Space then adds.
		if (event.shiftKey) selection.extend(to, current.value);
		else if (!control) selection.only(to);
		focusRow(to);
		return;
	}
	if (control) return;
	if (event.key === "Enter") {
		event.preventDefault();
		openRow(current.value);
		return;
	}
	if (event.key === "Backspace") {
		event.preventDefault();
		goUp();
		return;
	}
	if (event.key.length === 1) {
		typed += event.key;
		if (typedTimer !== null) clearTimeout(typedTimer);
		typedTimer = setTimeout(() => {
			typed = "";
		}, 700);
		const found = typeAheadIndex(
			entries.map((entry) => entry.name),
			current.value,
			typed,
		);
		if (found !== null) {
			event.preventDefault();
			selection.only(found);
			focusRow(found);
		}
	}
}

/** F2 or Ctrl+L anywhere in the browser edits the path as text. */
function onBrowserKeydown(event: KeyboardEvent): void {
	const editKey =
		(event.key === "F2" && !event.ctrlKey && !event.altKey && !event.shiftKey) ||
		(event.key.toLowerCase() === "l" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey);
	if (editKey && !editingPath.value) {
		event.preventDefault();
		startEditing();
	}
}

onUnmounted(() => {
	if (typedTimer !== null) clearTimeout(typedTimer);
});

// ─── A new folder, the writer's ──────────────────────────────────────────────

/** This window may write in the folder shown. */
const canWrite = computed(() => props.writer && listing.value !== null);

const naming = ref(false);
const newName = ref("");
const creating = ref(false);
/** Which opening of the field this is: a creation answers the one that asked, not a later one. */
let namings = 0;
const createFailure = ref<{ message: string } | null>(null);
const nameInput = ref<HTMLInputElement | null>(null);
const newFolderButton = ref<{ $el: HTMLButtonElement } | null>(null);
const readerNoteId = useId();

function startNaming(): void {
	namings++;
	createFailure.value = null;
	newName.value = "";
	naming.value = true;
	void nextTick(() => nameInput.value?.focus());
}

function stopNaming(): void {
	naming.value = false;
	createFailure.value = null;
	void nextTick(() => {
		const button = newFolderButton.value?.$el;
		if (button?.disabled === false) button.focus();
	});
}

async function createFolder(): Promise<void> {
	const name = newName.value.trim();
	const at = listing.value?.path;
	if (name === "" || at === undefined || creating.value || !canWrite.value) return;
	// The lock as it stands now: the property follows it one drawing later.
	if (!writeLockStore.isWriter(props.channelId)) return;
	const mine = namings;
	creating.value = true;
	const made = await createHostFolder(props.channelId, joinPath(at, name, style.value));
	creating.value = false;
	const left = mine !== namings || !naming.value;
	if (!made.ok) {
		if (!left) createFailure.value = made;
		return;
	}
	if (!left) {
		naming.value = false;
		focusNext = { name, path: at };
	}
	await load();
}

function requestWrite(): void {
	writeLockStore.claim(props.channelId);
}

// ─── What uploads place in the folder shown (#1481) ──────────────────────────

/** While an upload goes on, the time from one listing to the next. */
const LIST_AGAIN_MS = 3_000;

function arrivedIn(folder: string) {
	const { hostId, hostOs } = props;
	if (hostId === null) return null;
	return placedIn(transfers.uploads, hostId, folder, pathStyleOf(hostOs, folder));
}

const arrived = computed(() => {
	const at = listing.value?.path;
	const placed = at === undefined ? null : arrivedIn(at);
	return at === undefined || placed === null ? null : { at, ...placed };
});

// Listed at once when nothing moves any more, now and then before. It waits for the answer to the
// listing under way; one that is asked for, by Refresh or a move, waits for none.
watch([arrived, loading], ([now, busy], [before]) => {
	if (now === null) return;
	if (now.at === before?.at && now.placed > before.placed) outdated = true;
	if (!outdated || busy) return;
	if (!now.moving) void load(true);
	else listAgain ??= setTimeout(() => void load(true), LIST_AGAIN_MS);
});

onUnmounted(() => {
	sequence++;
	if (listAgain !== null) clearTimeout(listAgain);
});

// ─── Uploads: a drop on the list or a folder row, and the pickers (#837) ─────

/** The folder row under the drag, or none: the folder shown. */
const dropFolder = ref<string | null>(null);

const listDrop = useUploadDrop(() => ({
	kind: dropFolder.value === null ? "panel" : "folder",
	// Nothing listed, nothing to drop into.
	channelId: listing.value === null ? null : props.channelId,
	paneId: null,
	dir:
		listing.value === null
			? null
			: dropFolder.value === null
				? listing.value.path
				: joinPath(listing.value.path, dropFolder.value, style.value),
	folder: dropFolder.value,
}));

function folderUnder(event: DragEvent): string | null {
	const target = event.target instanceof Element ? event.target : null;
	return target?.closest("[data-drop-folder]")?.getAttribute("data-drop-folder") ?? null;
}

function onListDragEnter(event: DragEvent): void {
	dropFolder.value = folderUnder(event);
	listDrop.onDragEnter(event);
}

function onListDragOver(event: DragEvent): void {
	dropFolder.value = folderUnder(event);
	listDrop.onDragOver(event);
}

function onListDrop(event: DragEvent): void {
	dropFolder.value = folderUnder(event);
	listDrop.onDrop(event);
	dropFolder.value = null;
}

/** What the list shows of a drag over it: the list, a row, or a refusal. */
const dropHere = computed<"list" | "row" | "refused" | null>(() => {
	const hover = transfers.dropHover;
	if (hover === null || hover.place !== "panel" || hover.channelId !== props.channelId) return null;
	if (hover.decision.kind === "refuse") return "refused";
	return hover.folder === null ? "list" : "row";
});

const dropText = computed(() => {
	const hover = transfers.dropHover;
	if (dropHere.value === null || hover === null) return null;
	if (hover.decision.kind === "refuse") return refusalText(hover.decision.reason, props.hostLabel, language.locale);
	return overlayText({
		count: hover.count,
		hostLabel: props.hostLabel,
		dir: hover.dir,
		origin: hover.folder === null ? "panel" : "folder",
	}, language);
});

const uploadButton = ref<{ $el: HTMLButtonElement } | null>(null);
/** Where the "Upload" menu is open, in the window's pixels; null while closed. */
const uploadAt = ref<{ x: number; y: number } | null>(null);
/** The menu's two entries and its frame, in pixels, and what it leaves around it. */
const UPLOAD_MENU_HEIGHT = 72;
const MENU_GAP = 4;

function uploadButtonEl(): HTMLElement | null {
	return uploadButton.value?.$el ?? null;
}

/** Under the button, or above it where the window ends first. */
function openUploadMenu(): void {
	const box = uploadButtonEl()?.getBoundingClientRect();
	if (box === undefined || !canWrite.value || uploadAt.value !== null) return;
	const below = box.bottom + MENU_GAP;
	const fits = below + UPLOAD_MENU_HEIGHT + MENU_GAP <= window.innerHeight;
	uploadAt.value = { x: box.left, y: fits ? below : box.top - MENU_GAP - UPLOAD_MENU_HEIGHT };
}

function toggleUploadMenu(): void {
	if (uploadAt.value === null) openUploadMenu();
	else uploadAt.value = null;
}

// The lock can go, and a refresh can fail, while a menu is open.
watch(canWrite, (can) => {
	if (!can) uploadAt.value = null;
});
// The headers go with the last row.
watch(
	() => sorted.value.length > 0,
	(headed) => {
		if (!headed) columnsAt.value = null;
	},
);

/** "Files…", "Folder…": to the folder shown, by the writer, asked again since the menu opened. */
function pick(kind: "files" | "folder"): void {
	const at = listing.value?.path;
	// The lock as it stands now: the property follows it one drawing later.
	if (at === undefined || !writeLockStore.isWriter(props.channelId)) return;
	void transfers.pickAndUpload(kind, { channelId: props.channelId, paneId: null, dir: at, place: "panel" });
}

const downloadNoteId = useId();
const downloading = ref(false);
const downloadFailure = ref<Extract<DownloadStart, { kind: "failed" }> | null>(null);

const downloadCard = useDownloadCardStore();

function c(key: keyof typeof downloadCardMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, downloadCardMessages[key], parameters);
}

const selectedEntries = computed(() =>
	sorted.value.filter((entry) => selection.selected.value.has(entry.name)),
);
/** What a download takes of the selection: links and what is neither file nor folder stay out. */
const downloadable = computed(() =>
	selectedEntries.value.filter((entry) => entry.kind === "file" || entry.kind === "directory"),
);
/** One file selected alone goes through the save dialog; anything else through the card. */
const singleFile = computed(() =>
	selectedEntries.value.length === 1 && selectedEntries.value[0]?.kind === "file"
		? selectedEntries.value[0]
		: null,
);

const downloadLabel = computed(() =>
	downloadable.value.length > 1
		? c("downloadItems", { count: numberFormat.value.format(downloadable.value.length) })
		: t("download"),
);

/** Why "Download…" cannot act on the selection, or null when it can (#840). */
const downloadBlocked = computed<string | null>(() => {
	const chosen = selectedEntries.value;
	if (listing.value === null || listedFor.value !== props.channelId || chosen.length === 0) {
		return t("selectDownload");
	}
	if (style.value === "windows" && listing.value.path === "/") return c("drive");
	if (downloadable.value.length === 0) {
		return chosen.every((entry) => entry.kind === "symlink") ? t("downloadLink") : c("notFiles");
	}
	return null;
});

/** "3 selected, 1 link will be left out", once several rows are. */
const selectionNote = computed<string | null>(() => {
	const chosen = selectedEntries.value;
	if (chosen.length < 2) return null;
	const counted = (count: number, one: "linksOne" | "othersOne", many: "linksMany" | "othersMany") =>
		count === 0
			? []
			: [c(isSingular(language.locale, count) ? one : many, { count: numberFormat.value.format(count) })];
	return [
		c("selected", { count: numberFormat.value.format(chosen.length) }),
		...counted(chosen.filter((entry) => entry.kind === "symlink").length, "linksOne", "linksMany"),
		...counted(chosen.filter((entry) => entry.kind === "other").length, "othersOne", "othersMany"),
	].join(", ");
});

/** The button goes with the selection: the keyboard goes back to the list. */
function clearSelection(): void {
	selection.clear();
	void nextTick(() => focusRow(current.value));
}

/** Whether this browser or desktop runs on Windows, for the names its files may hold. */
function onWindows(): boolean {
	const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
	return /win/i.test(data?.platform ?? navigator.platform ?? "");
}

/** "Download…": the file alone, through the desktop's dialog or the browser's downloads; or the card. */
async function download(): Promise<void> {
	const shown = listing.value;
	if (shown === null || downloadBlocked.value !== null) return;
	downloadFailure.value = null;
	const entry = singleFile.value;
	if (entry === null) {
		if (props.hostId === null) return;
		downloadCard.open({
			channelId: props.channelId,
			hostId: props.hostId,
			hostLabel: props.hostLabel,
			dir: shown.path,
			style: style.value,
			entries: selectedEntries.value,
			cutShort: selection.tookAll.value && shown.truncated > 0,
			windows: onWindows(),
			archive: !isTauriRuntime(),
		});
		return;
	}
	downloading.value = true;
	try {
		const started = await downloadHostFile({
			channelId: props.channelId,
			hostId: props.hostId,
			hostLabel: props.hostLabel,
			path: joinPath(shown.path, entry.name, style.value),
			name: entry.name,
			size: entry.size,
			windows: onWindows(),
		});
		if (started.kind === "failed") downloadFailure.value = started;
	} finally {
		downloading.value = false;
	}
}

/** The card went: the keyboard goes back to the list. */
function onCardDone(): void {
	void nextTick(() => focusRow(current.value));
}

async function connect(): Promise<void> {
	if (props.hostId === null) return;
	const before = sequence;
	const answer = await hostsStore.connectHost(props.hostId);
	if (!answer.ok) {
		// Asked again meanwhile: what the panel shows is newer than this refusal.
		if (before !== sequence) return;
		failure.value = { code: "HOST_NOT_CONNECTED", message: hostConnectionFailure(answer) };
		return;
	}
	reload();
}

defineExpose({ reload });
</script>

<style scoped>
.files-browser {
	display: flex;
	flex-direction: column;
	min-height: 0;
	flex: 1;
	container-type: inline-size;
	--files-cols: 14px minmax(0, 1fr);
	--files-pad: 10px;
	--files-gap: 8px;
}

.files-pathbar {
	display: flex;
	align-items: center;
	gap: 2px;
	padding: 4px 6px 4px 8px;
}

.files-crumbs {
	flex: 1;
	min-width: 0;
	height: 24px;
}

.files-crumbs ol {
	display: flex;
	align-items: center;
	height: 100%;
	margin: 0;
	padding: 0;
	list-style: none;
	position: relative;
	overflow: hidden;
	white-space: nowrap;
}

.files-crumbs li {
	display: inline-flex;
	flex-shrink: 0;
	align-items: center;
}

/* The folder listed is the last to give way, and ends with an ellipsis. */
.files-crumbs li:last-child {
	flex-shrink: 1;
	min-width: 0;
}

.files-crumbs .files-crumbs__more {
	width: 32px;
}

.files-crumbs .files-crumbs__folded {
	position: absolute;
	left: 0;
	visibility: hidden;
}

.files-crumbs__sep {
	color: var(--s-soft);
}

.files-crumbs .files-crumb {
	display: block;
	flex-shrink: 1;
	min-width: 0;
	padding: 0 5px;
	overflow: hidden;
	font-size: 12px;
	line-height: 22px;
	text-overflow: ellipsis;
}

.files-crumbs .files-crumb[aria-current="location"] {
	color: var(--s-text);
	font-weight: 600;
}

/* Inside the path's box, which would cut a ring drawn around them. */
.files-crumbs .files-crumb:focus-visible {
	outline-offset: -2px;
}

.files-browser .files-path-input {
	flex: 1 1 100px;
	height: 24px;
	padding: 0 8px;
	border-radius: 6px;
}

.files-status {
	padding: 0 12px 4px;
}

.files-status__line {
	margin: 0;
	font-size: 11px;
	line-height: 1.5;
	color: var(--s-soft);
	overflow-wrap: anywhere;
}

.files-status__line--warn {
	color: var(--s-warning);
}

.files-status__path {
	margin-right: 4px;
	font-family: ui-monospace, monospace;
}

.files-list-wrap {
	position: relative;
	flex: 1;
	min-height: 0;
	display: flex;
	flex-direction: column;
}

/* The host's tint, over the list and under nothing that takes a click. */
.files-tint {
	position: absolute;
	inset: 0;
	pointer-events: none;
	z-index: 1;
}

/* A drag over the list (#837): its edge says where the files go, or that they cannot. */
.files-list-wrap--drop {
	box-shadow: inset 0 0 0 2px var(--s-mark);
}

.files-list-wrap--refused {
	box-shadow: inset 0 0 0 2px var(--s-edge);
}

.files-row--drop {
	box-shadow: inset 0 0 0 2px var(--s-mark);
}

.files-drop-note {
	position: absolute;
	left: 8px;
	right: 8px;
	bottom: 8px;
	z-index: 3;
	margin: 0;
	padding: 8px 12px;
	border-radius: 10px;
	font-size: 12px;
	overflow-wrap: anywhere;
	pointer-events: none;
}

.files-grid {
	position: relative;
	flex: 1;
	min-height: 0;
	display: flex;
	flex-direction: column;
}

/* The header and every row share one template, from the columns shown and their widths. */
.files-head,
.files-row {
	display: grid;
	grid-template-columns: var(--files-cols);
	align-items: center;
	column-gap: var(--files-gap, 8px);
	padding: 0 var(--files-pad, 10px);
	font-size: 12px;
}

.files-head {
	flex-shrink: 0;
	height: 24px;
	font-size: 11px;
	user-select: none;
}

.files-colhead {
	position: relative;
	min-width: 0;
	height: 100%;
}

.files-head .files-sort {
	justify-content: flex-start;
	gap: 3px;
	width: 100%;
	padding: 0;
}

/* The cell lets nothing of its neighbours be covered. */
.files-head .files-sort:focus-visible {
	outline-offset: -2px;
}

.files-colhead[aria-sort="ascending"] .files-sort,
.files-colhead[aria-sort="descending"] .files-sort {
	color: var(--s-text);
	font-weight: 600;
}

.files-sort__label {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	line-height: 1.35;
}

.files-sort .files-sort__arrow {
	width: 11px;
	height: 11px;
}

/* Size and Modified read from the right, as their values do. */
.files-colhead--size .files-sort,
.files-colhead--modified .files-sort {
	flex-direction: row-reverse;
}

/* The edge a column is dragged by: on its left, over the gap, a wider target than its line. */
.files-resize {
	position: absolute;
	top: 0;
	bottom: 0;
	left: -7px;
	width: 7px;
	z-index: 1;
	cursor: col-resize;
	touch-action: none;
	outline: none;
}

.files-resize::after {
	content: "";
	position: absolute;
	top: 4px;
	bottom: 4px;
	right: 2px;
	width: 3px;
	border-radius: 1px;
}

.files-resize:hover::after,
.files-resize--active::after,
.files-resize:focus-visible::after {
	background: var(--s-mark);
}

.files-list {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	outline: none;
}

.files-list__space {
	position: relative;
}

/* Drawn a little in from the list's edges, its cells still in line with the headers. */
.files-row {
	position: absolute;
	top: 0;
	left: 4px;
	right: 4px;
	padding: 0 calc(var(--files-pad, 10px) - 4px);
	border-radius: 8px;
	cursor: default;
	user-select: none;
}

.files-row--selected::before {
	content: "";
	position: absolute;
	top: 6px;
	bottom: 6px;
	left: 0;
	width: 3px;
	border-radius: 2px;
	background: var(--s-mark);
}

/* Forced colours drop shadows and fills: the row selected, where the files go, the edge with the keyboard. */
@media (forced-colors: active) {
	.files-row--selected::before {
		forced-color-adjust: none;
		background: Highlight;
	}

	.files-list-wrap--drop,
	.files-row.files-row--drop {
		outline: 2px solid Highlight;
		outline-offset: -2px;
	}

	.files-list-wrap--refused {
		outline: 2px dashed GrayText;
		outline-offset: -2px;
	}

	.files-resize:focus-visible {
		outline: 2px solid Highlight;
	}

	.files-pathbar .files-follow.app-button[aria-pressed="true"] {
		forced-color-adjust: none;
		background: Highlight;
		border-color: Highlight;
		color: HighlightText;
		outline-color: CanvasText;
	}
}

.files-row__name {
	color: var(--s-text);
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.files-row__size,
.files-row__modified,
.files-row__mode,
.files-row__owner {
	min-width: 0;
	overflow: hidden;
	color: var(--s-soft);
	font-size: 11px;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.files-row__size,
.files-row__modified {
	text-align: right;
}

/* As `ls -l` spells them, ten characters, or PowerShell's Mode, six. */
.files-row__mode {
	font-family: ui-monospace, monospace;
	white-space: pre;
}

.files-note {
	margin: 0;
	padding: 12px;
	font-size: 12px;
	color: var(--s-soft);
}

.files-note--foot {
	padding: 4px 12px;
	font-size: 11px;
}

.files-failure {
	display: grid;
	gap: 10px;
	justify-items: center;
	margin: auto;
	padding: 16px;
	max-height: 100%;
	overflow-y: auto;
	text-align: center;
}

.files-failure__text {
	margin: 0;
	font-size: 12px;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.files-failure__actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: center;
	gap: 6px;
}

.files-actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	padding: 8px 10px;
}

.files-actions__new-folder {
	margin-left: auto;
}

.files-actions__note {
	flex-basis: 100%;
	margin: 0;
	font-size: 11px;
	color: var(--s-soft);
}

.files-actions__note--warn {
	color: var(--s-danger);
}
</style>
