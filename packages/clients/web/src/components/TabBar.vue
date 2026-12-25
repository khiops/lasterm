<template>
	<div
		ref="tabBarEl"
		class="tab-bar surface-ground"
		role="tablist"
		:aria-label="t('openTerminals')"
		data-focus-zone="tabs"
		@focusout="onTabsFocusOut"
		@wheel.prevent="onWheel"
		@dragover.prevent="onTabBarDragOver"
		@dragleave="onTabBarDragLeave"
		@drop="onTabBarDrop"
	>
		<!-- Zero-width, sticky anchors: the fades and counters overlay the bar's edges and cost no height or width. -->
		<div v-if="hiddenLeft > 0" class="tab-bar__edge tab-bar__edge--left">
			<AppButton
				kind="quiet"
				class="tab-bar__more tab-bar__more--left"
				:aria-label="moreLabel(hiddenLeft, 'left')"
				:title="moreLabel(hiddenLeft, 'left')"
				@click="revealHidden('left')"
			>
				<svg class="tab-bar__more-arrow" viewBox="0 0 8 12" aria-hidden="true"><path d="M6 1 1.5 6 6 11" /></svg>
				<span>{{ formatCount(language.formatLocale, hiddenLeft) }}</span>
			</AppButton>
		</div>
		<!-- One tab: the button that selects it, and beside it the one that closes it. Whatever
		     measures a tab measures the two together. -->
		<div
			v-for="{ tab, index: idx } in visibleTabs"
			:key="tab.id"
			role="presentation"
			:class="['tab', 'surface-row', { 'surface-row--selected': idx === activeTabIndex, 'tab--active': idx === activeTabIndex, 'tab--drop-before': dropInsertIndex === idx, 'tab--drop-after': dropInsertIndex === idx + 1 && idx === lastVisibleIndex, 'tab--dragging': dragTabId === tab.id, 'tab--host-edge': hostMarkerStyle === 'edge' && hostMarkers.has(tab.id) }]"
			:style="hostMarkers.get(tab.id) ? { '--tab-host-color': hostMarkers.get(tab.id)?.color } : undefined"
			@mousedown.middle.prevent="emit('close-tab', idx)"
			@contextmenu.prevent="onTabContextMenu(tab.id, $event)"
		>
			<button
				type="button"
				role="tab"
				class="tab__select"
				:aria-selected="idx === activeTabIndex"
				:draggable="editingTabId !== tab.id"
				:title="tabTooltip(tab.id)"
				:tabindex="tab.id === rovingTabId ? 0 : -1"
				:data-tab-id="tab.id"
				:data-keeps-keyboard="tab.id === keptTabId && idx === activeTabIndex ? '' : undefined"
				data-zone-item
				@click="emit('select-tab', idx)"
				@focus="keyboardTabId = tab.id"
				@keydown="onTabKeydown($event, tab.id, idx)"
				@dragstart="onTabDragStart(tab.id, $event)"
				@dragend="onTabDragEnd"
			>
				<span v-if="isWelcomeTab(tab.id)" class="tab__welcome-star" :title="t('welcomeTab')">&#x2605;</span>
				<span
					v-if="hostMarkerStyle === 'dot' && hostMarkers.has(tab.id)"
					class="tab__host-dot"
					:aria-label="hostMarkerLabel(tab.id)"
				></span>
				<span
					v-else-if="hostMarkerStyle === 'initials' && hostMarkers.has(tab.id)"
					class="tab__host-initials"
					:style="hostMarkers.get(tab.id)?.[idx === activeTabIndex ? 'raised' : 'rest']"
					:aria-label="hostMarkerLabel(tab.id)"
				>{{ hostMarkers.get(tab.id)?.initials }}</span>
				<input
					v-if="editingTabId === tab.id"
					:ref="setEditInput"
					v-model="editValue"
					class="tab-rename-input"
					@keydown.enter="commitRename"
					@keydown.escape="cancelRename"
					@blur="commitRename"
					@click.stop
				/>
				<span v-else class="tab__label" @dblclick="startRename(tab.id)">{{ tabLabel(tab.id) }}</span>
				<span
					v-if="tabRecords(tab.id)"
					class="tab__rec-dot"
					role="img"
					:aria-label="t('recording')"
					:title="t('recordingTerminal')"
				></span>
				<span
					v-if="notificationStore.activityDots.get(getActiveChannelId(tab.id) ?? '') && idx !== activeTabIndex"
					class="tab__activity-dot"
					:aria-label="t('newActivity')"
				></span>
				<span
					v-if="(notificationStore.bellCounts.get(getActiveChannelId(tab.id) ?? '') ?? 0) > 0"
					class="tab__bell-badge"
				>{{ formatCount(language.formatLocale, notificationStore.bellCounts.get(getActiveChannelId(tab.id) ?? '') ?? 0) }}</span>
			</button>
			<AppButton
				v-show="showCloseButton"
				kind="quiet"
				size="small"
				icon
				class="tab__close"
				:label="t('closeByName', { label: getTabLabel(tab.id) })"
				:title="t('closeTab')"
				tabindex="-1"
				@click="emit('close-tab', idx)"
			>
				<AppIcon name="close" />
			</AppButton>
		</div>

		<!-- Split "+" button: left part spawns, right chevron opens profile dropdown -->
		<div class="tab-bar__add-group">
			<AppButton
				kind="quiet"
				size="small"
				icon
				class="tab-bar__add tab-bar__add--main"
				:label="t('openNewTerminal')"
				:title="shortcutLabel('tab.new') ? t('newTerminalShortcut', { shortcut: shortcutLabel('tab.new') }) : t('openNewTerminal')"
				@click="emit('add-tab')"
			>
				<AppIcon name="plus" />
			</AppButton>
			<AppButton
				ref="chevronBtn"
				kind="quiet"
				size="small"
				icon
				class="tab-bar__add tab-bar__add--chevron"
				:label="t('launchProfile')"
				aria-haspopup="menu"
				:aria-expanded="profileDropdownVisible"
				@click.stop="toggleProfileDropdown"
			>
				<AppIcon name="down" />
			</AppButton>
		</div>

		<div v-if="hiddenRight > 0" class="tab-bar__edge tab-bar__edge--right">
			<AppButton
				kind="quiet"
				class="tab-bar__more tab-bar__more--right"
				:aria-label="moreLabel(hiddenRight, 'right')"
				:title="moreLabel(hiddenRight, 'right')"
				@click="revealHidden('right')"
			>
				<span>{{ formatCount(language.formatLocale, hiddenRight) }}</span>
				<svg class="tab-bar__more-arrow" viewBox="0 0 8 12" aria-hidden="true"><path d="M2 1 6.5 6 2 11" /></svg>
			</AppButton>
		</div>

		<ProfileDropdown
			:visible="profileDropdownVisible"
			:anchor-el="chevronBtn?.$el ?? null"
			:host-id="activeHostId"
			@close="profileDropdownVisible = false"
		/>

		<TabContextMenu
			:visible="ctxMenu.visible"
			:x="ctxMenu.x"
			:y="ctxMenu.y"
			:label="ctxTab ? tabLabel(ctxTab.id) : ''"
			:tab="ctxTab"
			:active-channel-id="ctxTab ? getActiveChannelId(ctxTab.id) : null"
			:tab-index="ctxTabIndex"
			:closes="ctxCloses"
			:is-welcome="ctxTab ? isWelcomeTab(ctxTab.id) : false"
			:is-custom-title="isCtxTabCustomTitle"
			@close="ctxMenu.visible = false"
			@rename="onCtxRename"
			@reset-title="onCtxResetTitle"
			@close-tab="closeTabFromKeyboard"
			@close-others="(idx) => emit('close-others', idx)"
			@close-to-right="(idx) => emit('close-to-right', idx)"
			@close-all="emit('close-all')"
			@split-right="(id) => emit('split', id, 'vertical', ctxMenu.tabId ?? undefined)"
			@split-down="(id) => emit('split', id, 'horizontal', ctxMenu.tabId ?? undefined)"
			@set-welcome="(id) => emit('set-welcome', id)"
			@configure-command="(id) => emit('configure-command', id)"
		/>
	</div>
</template>

<script setup lang="ts">
import { type ComponentPublicInstance, computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { Host } from "@lasterm/shared";
import { truncateTitle } from "@lasterm/shared";
import type { Tab } from "../composables/useLayout.js";
import { getHostColor, getInitials } from "../composables/useHostIcon.js";
import { useRename } from "../composables/useRename.js";
import { formatCount, isSingular, message } from "../i18n/messages.js";
import { terminalNavigationMessages } from "../i18n/terminal-navigation-messages.js";
import { useChannelsStore } from "../stores/channels.js";
import { useConfigStore } from "../stores/config.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostsStore } from "../stores/hosts.js";
import { useNotificationStore } from "../stores/notifications.js";
import { useRecordingsStore } from "../stores/recordings.js";
import { useThemeStore } from "../stores/theme.js";
import { shortcutLabel, TAB_NUMBERS } from "../utils/app-shortcuts.js";
import { shortcutRowMessages } from "../i18n/shortcut-messages.js";
import { listMove } from "../utils/focus-zones.js";
import { tabToSwitchTo } from "../utils/tab-switch.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import ProfileDropdown from "./ProfileDropdown.vue";
import TabContextMenu from "./TabContextMenu.vue";

const channelsStore = useChannelsStore();
const configStore = useConfigStore();
const hostsStore = useHostsStore();
const notificationStore = useNotificationStore();
const recordings = useRecordingsStore();
const themeStore = useThemeStore();
const language = useDisplayLanguageStore();

function t(key: keyof typeof terminalNavigationMessages, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, terminalNavigationMessages[key], parameters);
}

// Profile dropdown state
const profileDropdownVisible = ref(false);
const chevronBtn = ref<ComponentPublicInstance | null>(null);
const activeHostId = computed(() => channelsStore.activeHostId);

function toggleProfileDropdown(): void {
	profileDropdownVisible.value = !profileDropdownVisible.value;
}

const showCloseButton = computed(() => configStore.uiConfig.tabs?.closeButton !== false);

const props = defineProps<{
	tabs: Tab[];
	activeTabIndex: number;
	/** Resolve the display label for a tab by its tab.id. */
	getTabLabel: (tabId: string) => string;
	/** Get the channelId of the active pane for a tab by its tab.id. */
	getActiveChannelId: (tabId: string) => string | null;
	/** Every terminal a tab shows, each of its panes, by its tab.id. */
	getTabChannelIds: (tabId: string) => string[];
	/**
	 * The tabs to show, by id, or null to show them all. Resolved by the layout
	 * so that closing "the others" and this bar agree on what is on screen.
	 */
	visibleTabIds?: ReadonlySet<string> | null;
}>();

/**
 * Whether any pane of the tab records: the dot says so even when the
 * recorded pane is not the one in focus, the tab in the background.
 */
function tabRecords(tabId: string): boolean {
	return props.getTabChannelIds(tabId).some((id) => recordings.open.has(id));
}

const emit = defineEmits<{
	(e: "select-tab", index: number): void;
	(e: "close-tab", index: number): void;
	(e: "close-others", index: number): void;
	(e: "close-to-right", index: number): void;
	(e: "close-all"): void;
	(e: "add-tab"): void;
	(e: "rename-tab", channelId: string, title: string): void;
	/** `tabId`: the tab the menu is for, since two can show the same terminal. */
	(e: "split", channelId: string, direction: "horizontal" | "vertical", tabId?: string): void;
	(e: "set-welcome", channelId: string): void;
	(e: "move-to-new-tab", sourceChannelId: string, insertAtIndex: number): void;
	(e: "reorder-tab", fromIndex: number, toIndex: number): void;
	(e: "configure-command", channelId: string): void;
}>();

// ─── Which host a tab is on ─────────────────────────────────────────────────
//
// Tabs are global and terminals belong to hosts, so the bar can hold terminals
// from several machines at once — and after a restart, often does. The marker
// only appears when it says something: while every tab is on the host being
// looked at, it is noise, and the bar stays as it was.

const hostMarkerStyle = computed(() => configStore.uiConfig.tabs?.hostMarker ?? "dot");

function hostOfTab(tabId: string): Host | null {
	const channelId = props.getActiveChannelId(tabId);
	if (channelId === null) return null;
	const hostId = channelsStore.channelHostMap.get(channelId);
	if (hostId === undefined) return null;
	return hostsStore.hosts.find((h) => h.id === hostId) ?? null;
}

// ─── Which tabs the bar shows ───────────────────────────────────────────────
//
// Global by default: one window, one row of terminals, wherever they run. Per
// host, the bar shows only the terminals on the host in view; the others stay
// open and come back with their host. A tab whose host is not known yet stays
// in view either way — hiding what cannot be classified is how tabs disappear
// for no reason anyone can see.

const visibleTabs = computed(() => {
	const all = props.tabs.map((tab, index) => ({ tab, index }));
	const inView = props.visibleTabIds;
	if (inView === null || inView === undefined) return all;
	return all.filter(({ tab }) => inView.has(tab.id));
});

/** The global index of the last tab on screen, for the drop marker. */
const lastVisibleIndex = computed(() => {
	const visible = visibleTabs.value;
	return visible.length === 0 ? -1 : (visible[visible.length - 1]?.index ?? -1);
});

/**
 * Whether the bar marks hosts at all.
 *
 * Only when a tab on screen is on some other host than the one in view. With
 * the bar showing one host, that never happens, and the marker would say the
 * same thing on every tab.
 */
const marksHosts = computed(() => {
	if (hostMarkerStyle.value === "none") return false;
	const active = channelsStore.activeHostId;
	return visibleTabs.value.some(({ tab }) => {
		const hostId = hostOfTab(tab.id)?.id;
		return hostId !== undefined && hostId !== active;
	});
});

/** A tab's host: its own colour, and the tints its initials take on a tab at rest and on the active one. */
interface HostMarker {
	color: string;
	rest: { backgroundColor: string; color: string };
	raised: { backgroundColor: string; color: string };
	initials: string;
	label: string;
}

/** The marker each tab carries, by tab id — resolved once per render. */
const hostMarkers = computed(() => {
	const markers = new Map<string, HostMarker>();
	if (!marksHosts.value) return markers;
	for (const { tab } of visibleTabs.value) {
		const host = hostOfTab(tab.id);
		if (host === null) continue;
		const color = getHostColor(host);
		const tint = themeStore.hostTint(color);
		markers.set(tab.id, {
			color,
			rest: { backgroundColor: tint.rest, color: tint.text },
			raised: { backgroundColor: tint.raised, color: tint.text },
			initials: getInitials(host.label),
			label: host.label,
		});
	}
	return markers;
});

// -------------------------------------------------------------------------
// Tooltips: the shortcuts, from the table the window runs them from (#637)
// -------------------------------------------------------------------------
//
// The tab's close button keeps no chord: `pane.close`'s closes the focused pane, not the tab, and the
// palette's Close Tab has none.

const switchTooltip = computed(() => {
	const ids = ["tab.next", "tab.previous"] as const;
	const next = shortcutLabel("tab.next");
	const previous = shortcutLabel("tab.previous");
	return next && previous ? t("switchTabsShortcut", { next, previous }) : ids.flatMap((id) => {
		const key = shortcutLabel(id);
		return key ? [`${message(language.locale, shortcutRowMessages[id])} — ${key}`] : [];
	}).join("\n");
});

function hostMarkerLabel(tabId: string): string | undefined {
	const marker = hostMarkers.value.get(tabId);
	return marker && t("onHost", { host: marker.label });
}

/**
 * The `tab.goToN` chord that reaches each tab, by tab id: the lowest N that lands on it, as the
 * window works it out. Tabs 1 to 8 of the bar have theirs, and the last one the ninth's when it
 * is further along; the others have none.
 */
const tabChords = computed(() => {
	const chords = new Map<string, string>();
	const ids = props.tabs.map((tab) => tab.id);
	for (const n of TAB_NUMBERS) {
		const index = tabToSwitchTo({ goTo: n }, ids, props.activeTabIndex, props.visibleTabIds ?? null);
		const id = index === null ? undefined : ids[index];
		const label = shortcutLabel(`tab.goTo${n}`);
		if (id !== undefined && label && !chords.has(id)) chords.set(id, label);
	}
	return chords;
});

/** A tab's tooltip: its name, its host when the bar marks hosts, its chord, and the tab keys. */
function tabTooltip(tabId: string): string {
	const host = hostMarkers.value.get(tabId);
	const label = props.getTabLabel(tabId);
	const name = host ? t("tabOnHost", { label, host: host.label }) : label;
	const chord = tabChords.value.get(tabId);
	return [chord === undefined ? name : `${name} — ${chord}`, switchTooltip.value].filter(Boolean).join("\n");
}

/**
 * A tab's label as the bar shows it, cut at the configured Max Title Length
 * (#1110). The ellipsis is the one `truncateTitle` uses everywhere else, so the
 * bar and a pane name a long title the same way. Unset, the label is whole — the
 * setting is the only thing that shortens it.
 */
function tabLabel(tabId: string): string {
	const label = props.getTabLabel(tabId);
	const maxLength = configStore.uiConfig.title?.maxLength;
	if (maxLength === undefined) return label;
	return truncateTitle(label, maxLength, configStore.uiConfig.title?.truncation ?? "end");
}

// -------------------------------------------------------------------------
// Keyboard (#637)
// -------------------------------------------------------------------------
//
// One tab takes Tab: ← and → move along the bar, Home and End to its ends, Enter or Space
// activates the tab as a click does, and Delete closes it as its × does.

/** The tab the keyboard is on while it is in the bar, by id; null once it leaves. */
const keyboardTabId = ref<string | null>(null);

/** The one tab that takes Tab: the keyboard's, else the active one, else the first shown. */
const rovingTabId = computed(() => {
	const ids = visibleTabs.value.map(({ tab }) => tab.id);
	for (const id of [keyboardTabId.value, props.tabs[props.activeTabIndex]?.id ?? null]) {
		if (id !== null && ids.includes(id)) return id;
	}
	return ids[0] ?? null;
});

function focusTab(tabId: string | null): void {
	if (tabId === null) return;
	const tabs = tabBarEl.value?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [];
	[...tabs].find((el) => el.dataset.tabId === tabId)?.focus();
}

/**
 * The tab in front once the one before it closed from the bar: it keeps the keyboard, which its
 * terminal, coming on screen, would take (TerminalPane.vue). Until the keyboard leaves it, or
 * another tab comes to the front.
 */
const keptTabId = ref<string | null>(null);

/** Close a tab, the keyboard staying in the bar, on the tab that takes its place. */
function closeTabFromKeyboard(idx: number): void {
	const ids = visibleTabs.value.map(({ tab }) => tab.id);
	const at = ids.indexOf(props.tabs[idx]?.id ?? "");
	const neighbour = ids[at + 1] ?? ids[at - 1] ?? null;
	keyboardTabId.value = neighbour;
	if (idx === props.activeTabIndex) keptTabId.value = neighbour;
	emit("close-tab", idx);
	void nextTick(() => focusTab(neighbour));
}

function onTabKeydown(event: KeyboardEvent, tabId: string, idx: number): void {
	// A tab being renamed keeps its keys, and a chord is the window's.
	if (event.target !== event.currentTarget || event.defaultPrevented) return;
	if (event.ctrlKey || event.altKey || event.metaKey) return;
	const ids = visibleTabs.value.map(({ tab }) => tab.id);
	const at = ids.indexOf(tabId);
	if (event.key === "Enter" || event.key === " ") {
		// In place of the button's own click, which would come on top.
		event.preventDefault();
		emit("select-tab", idx);
		return;
	}
	if (event.key === "Delete") {
		event.preventDefault();
		// Held down, it closes one tab: the keyboard is on the next one by then.
		if (!event.repeat) closeTabFromKeyboard(idx);
		return;
	}
	const next = listMove(ids.length, at, event.key, "horizontal");
	if (next === null) return;
	event.preventDefault();
	const target = ids[next] ?? null;
	keyboardTabId.value = target;
	focusTab(target);
}

/** Leaving the bar, Tab comes back to the active tab. */
function onTabsFocusOut(event: FocusEvent): void {
	if ((event.target as HTMLElement).dataset.tabId === keptTabId.value) keptTabId.value = null;
	const into = event.relatedTarget as Node | null;
	if (into !== null && tabBarEl.value?.contains(into)) return;
	keyboardTabId.value = null;
}

// -------------------------------------------------------------------------
// Horizontal scroll
// -------------------------------------------------------------------------

const tabBarEl = ref<HTMLElement | null>(null);

function onWheel(e: WheelEvent): void {
	if (tabBarEl.value) {
		tabBarEl.value.scrollLeft += e.deltaY !== 0 ? e.deltaY : e.deltaX;
	}
}

/** The tabs in bar order, each whole: its name's button and its close button. */
function tabBoxes(): HTMLElement[] {
	return [...(tabBarEl.value?.querySelectorAll<HTMLElement>(".tab") ?? [])];
}

/** The button of a tab that selects it, which carries its id and takes its focus. */
function selectButton(tab: HTMLElement): HTMLElement | null {
	return tab.querySelector<HTMLElement>("[data-tab-id]");
}

/** Scroll the active tab into view whenever it changes. */
watch(
	() => props.activeTabIndex,
	async () => {
		await nextTick();
		const id = props.tabs[props.activeTabIndex]?.id;
		const tab = tabBoxes().find((el) => selectButton(el)?.dataset.tabId === id);
		tab?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
	},
);

// -------------------------------------------------------------------------
// Tabs hidden beyond an edge (#1200)
// -------------------------------------------------------------------------
//
// No scrollbar says how much is out of view, so each edge that hides tabs fades and counts them.
// A tab not wholly inside the bar counts as hidden on its side.

const hiddenLeft = ref(0);
const hiddenRight = ref(0);

/** Room an edge's fade and counter take over the bar's end, in px. */
const EDGE_RESERVE = 56;

/**
 * The tabs hidden beyond each edge: those not wholly in the bar, and, on a side that hides any,
 * those under its counter and fade — a tab there is on screen and out of reach.
 */
function hiddenTabs(): { left: HTMLElement[]; right: HTMLElement[] } {
	const el = tabBarEl.value;
	const none = { left: [], right: [] };
	if (!el) return none;
	const box = el.getBoundingClientRect();
	const tabs = tabBoxes().map((tab) => ({ tab, rect: tab.getBoundingClientRect() }));
	const anyLeft = tabs.some(({ rect }) => rect.left < box.left - 1);
	const anyRight = tabs.some(({ rect }) => rect.right > box.right + 1);
	const left = tabs.filter(({ rect }) => rect.left < box.left - 1 || (anyLeft && rect.left < box.left + EDGE_RESERVE));
	const right = tabs.filter(
		({ rect, tab }) =>
			!left.some((l) => l.tab === tab) &&
			(rect.right > box.right + 1 || (anyRight && rect.right > box.right - EDGE_RESERVE)),
	);
	return { left: left.map(({ tab }) => tab), right: right.map(({ tab }) => tab) };
}

function updateHidden(): void {
	const { left, right } = hiddenTabs();
	hiddenLeft.value = left.length;
	hiddenRight.value = right.length;
}

function moreLabel(count: number, side: "left" | "right"): string {
	const one = isSingular(language.locale, count);
	const key = side === "left"
		? (one ? "moreLeftOne" : "moreLeftOther")
		: (one ? "moreRightOne" : "moreRightOther");
	return t(key, { count: formatCount(language.formatLocale, count) });
}

/** Scroll the nearest hidden tab on a side into view, and keep the keyboard where the counter was. */
function revealHidden(side: "left" | "right"): void {
	const { left, right } = hiddenTabs();
	const hidden = side === "left" ? left[left.length - 1] : right[0];
	if (hidden === undefined) return;
	const last = (side === "left" ? left : right).length === 1;
	// scroll-padding keeps the tab clear of the counter that may remain.
	hidden.scrollIntoView({ block: "nearest", inline: side === "left" ? "start" : "end", behavior: "smooth" });
	// The counter goes with the last hidden tab; its focus goes to that tab rather than to nothing.
	if (last) {
		const button = selectButton(hidden);
		keyboardTabId.value = button?.dataset.tabId ?? null;
		button?.focus({ preventScroll: true });
	}
}

let resizeObserver: ResizeObserver | null = null;

/** Observe the bar and each tab: a width changes with the window, a title and the tabs' count. */
function observeBar(): void {
	if (!resizeObserver || !tabBarEl.value) return;
	resizeObserver.disconnect();
	resizeObserver.observe(tabBarEl.value);
	for (const tab of tabBoxes()) resizeObserver.observe(tab);
}

onMounted(() => {
	if (typeof ResizeObserver !== "undefined") {
		resizeObserver = new ResizeObserver(updateHidden);
		observeBar();
	}
	tabBarEl.value?.addEventListener("scroll", updateHidden, { passive: true });
	updateHidden();
});

onBeforeUnmount(() => {
	resizeObserver?.disconnect();
	tabBarEl.value?.removeEventListener("scroll", updateHidden);
});

watch(
	() => visibleTabs.value.map(({ tab }) => tab.id),
	async () => {
		await nextTick();
		observeBar();
		updateHidden();
	},
);

// -------------------------------------------------------------------------
// Inline rename
// -------------------------------------------------------------------------

// By id: closing another tab moves the tabs after it, and a field kept by position would move to
// the neighbour with the text typed (#990).
const editingTabId = ref<string | null>(null);
// The channel whose name the field shows, taken when it opens: the tab's active pane can change
// before the commit (its terminal ends, a chord moves the focus), and the name is for this one.
let editingChannelId: string | null = null;

const { editValue, editInput, isEditing, startRename: startRenameRaw, commitRename, cancelRename } = useRename({
	onCommit: (newValue) => {
		if (editingChannelId === null || !props.tabs.some((t) => t.id === editingTabId.value)) return;
		emit("rename-tab", editingChannelId, newValue);
	},
});

// A string ref inside the tabs' v-for would hold an array; only the tab being renamed has the field.
function setEditInput(el: Element | ComponentPublicInstance | null): void {
	editInput.value = el instanceof HTMLInputElement ? el : null;
}

watch(isEditing, (editing) => {
	if (!editing) editingTabId.value = null;
});

function startRename(tabId: string): void {
	editingTabId.value = tabId;
	editingChannelId = props.getActiveChannelId(tabId);
	startRenameRaw(props.getTabLabel(tabId));
}

// -------------------------------------------------------------------------
// Welcome tab check (checks active pane's channel)
// -------------------------------------------------------------------------

function isWelcomeTab(tabId: string): boolean {
	const channelId = props.getActiveChannelId(tabId);
	return channelId !== null && channelsStore.isWelcome(channelId);
}

// -------------------------------------------------------------------------
// Context menu
// -------------------------------------------------------------------------

// By id, as the rename: a tab closing before it would move the menu's actions to its neighbour.
const ctxMenu = reactive({ visible: false, x: 0, y: 0, tabId: null as string | null });

/** The menu's tab, where it is now. */
const ctxTabIndex = computed(() => props.tabs.findIndex((t) => t.id === ctxMenu.tabId));
const ctxTab = computed(() => props.tabs[ctxTabIndex.value] ?? null);

/** Which entries closing several tabs have one to close: those on the bar alone close. */
const ctxCloses = computed(() => ({
	others: visibleTabs.value.some(({ index }) => index !== ctxTabIndex.value),
	toRight: visibleTabs.value.some(({ index }) => index > ctxTabIndex.value),
	// A welcome terminal keeps its tab, whichever of its panes shows it.
	all: visibleTabs.value.some(({ tab }) => !props.getTabChannelIds(tab.id).some(channelsStore.isWelcome)),
}));

// A menu whose tab has closed would still offer Close Others and Close All, for no tab.
watch(ctxTab, (tab) => {
	if (tab === null) ctxMenu.visible = false;
});

function onTabContextMenu(tabId: string, event: MouseEvent): void {
	ctxMenu.x = event.clientX;
	ctxMenu.y = event.clientY;
	ctxMenu.tabId = tabId;
	ctxMenu.visible = true;
}

function onCtxRename(): void {
	if (ctxTab.value !== null) startRename(ctxTab.value.id);
}

/** Whether the context-menu'd tab has a user-set custom title. */
const isCtxTabCustomTitle = computed(() => {
	const tab = ctxTab.value;
	if (!tab) return false;
	const channelId = props.getActiveChannelId(tab.id);
	return channelId !== null && channelsStore.hasOwnTitle(channelId);
});

function onCtxResetTitle(channelId: string): void {
	channelsStore.clearTitle(channelId);
}

// -------------------------------------------------------------------------
// Tab bar drop (move pane to new tab between existing tabs)
// -------------------------------------------------------------------------

const dropInsertIndex = ref<number | null>(null);

/**
 * Determine the insertion index for a tab-bar drop based on mouse position.
 * Returns the index at which a new tab would be inserted.
 */
function getDropInsertIndex(event: DragEvent): number {
	const pastTheEnd = lastVisibleIndex.value === -1 ? props.tabs.length : lastVisibleIndex.value + 1;

	// Iterate over the tabs to find the insertion point. A tab's position
	// on screen is not its position in the list when the bar shows one host's
	// tabs, so the answer is the index that tab has in the full list.
	for (const [i, tab] of tabBoxes().entries()) {
		const rect = tab.getBoundingClientRect();
		const midX = rect.left + rect.width / 2;
		if (event.clientX < midX) return visibleTabs.value[i]?.index ?? pastTheEnd;
	}
	return pastTheEnd;
}

function onTabBarDragOver(event: DragEvent): void {
	if (!event.dataTransfer) return;
	const types = event.dataTransfer.types;
	if (!types.includes("text/x-lasterm-pane") && !types.includes("text/x-lasterm-tab")) return;
	event.dataTransfer.dropEffect = "move";
	dropInsertIndex.value = getDropInsertIndex(event);
}

function onTabBarDragLeave(event: DragEvent): void {
	const el = event.currentTarget as HTMLElement;
	const related = event.relatedTarget as Node | null;
	if (related && el.contains(related)) return;
	dropInsertIndex.value = null;
}

function onTabBarDrop(event: DragEvent): void {
	dropInsertIndex.value = null;

	if (!event.dataTransfer) return;

	// Tab reorder drop takes priority
	const tabData = event.dataTransfer.getData("text/x-lasterm-tab");
	if (tabData !== "") {
		event.stopPropagation();
		// By id: a tab closing during the drag moves the tabs after it.
		const fromIndex = props.tabs.findIndex((t) => t.id === tabData);
		if (fromIndex === -1) return;
		const toIndex = getDropInsertIndex(event);
		// When dragging right, the removal shifts indices left by 1
		const adjustedTo = toIndex > fromIndex ? toIndex - 1 : toIndex;
		emit("reorder-tab", fromIndex, adjustedTo);
		return;
	}

	// Pane-to-new-tab drop (existing behavior)
	const raw = event.dataTransfer.getData("text/x-lasterm-pane");
	if (!raw) return;

	let data: { channelId: string; paneId: string; hostId: string | null };
	try {
		data = JSON.parse(raw) as typeof data;
	} catch {
		return;
	}

	// Prevent drops from propagating to PaneLayout drop zones
	event.stopPropagation();

	const insertIdx = getDropInsertIndex(event);
	emit("move-to-new-tab", data.channelId, insertIdx);
}

// -------------------------------------------------------------------------
// Tab DnD reorder
// -------------------------------------------------------------------------

const dragTabId = ref<string | null>(null);

function onTabDragStart(tabId: string, event: DragEvent): void {
	// Don't drag while renaming
	if (editingTabId.value === tabId) return;
	if (!event.dataTransfer) return;
	dragTabId.value = tabId;
	event.dataTransfer.effectAllowed = "move";
	event.dataTransfer.setData("text/x-lasterm-tab", tabId);
}

function onTabDragEnd(): void {
	dragTabId.value = null;
	dropInsertIndex.value = null;
}
</script>

<style scoped>
.tab-bar {
	display: flex;
	align-items: stretch;
	background: rgba(var(--nt-ground-rgb), var(--nt-tab-bar-alpha));
	overflow-x: auto;
	overflow-y: hidden;
	flex-shrink: 0;
	min-height: 32px;
	/* Room for the edge counters: a tab scrolled or focused into view stops short of them. */
	scroll-padding-inline: 56px;
	/* No scrollbar, ever (#1194): tabs shrink first, and what still does not fit
	   scrolls by wheel, keyboard focus and scrolling the active tab into view. */
	scrollbar-width: none;
}

.tab-bar::-webkit-scrollbar {
	display: none;
}

.tab {
	/* Set from script on a tab whose host is marked; unset otherwise, which
	   its users answer with the accent. Declared for the linter (#936). */
	--tab-host-color: initial;
	display: flex;
	align-items: center;
	min-width: 80px;
	max-width: 180px;
	padding-right: 6px;
	border-radius: 8px 8px 0 0;
	font-size: 12px;
	white-space: nowrap;
	transition: background 0.1s, color 0.1s;
	position: relative;
	/* Content width up to max-width, then shrinking with the others down to min-width. */
	flex: 0 1 auto;
}

/* The active tab's mark, along its bottom edge. */
.tab--active {
	box-shadow: inset 0 -2px 0 0 var(--s-mark);
}

.tab__select {
	display: flex;
	align-items: center;
	gap: 4px;
	flex: 1 1 auto;
	align-self: stretch;
	min-width: 0;
	padding: 0 4px 0 12px;
	border: none;
	border-radius: inherit;
	background: transparent;
	color: inherit;
	font: inherit;
	white-space: nowrap;
	overflow: hidden;
	cursor: pointer;
}

/* The end of the tab, past its close button, or alone there without one: it selects as the rest does. */
.tab__select::after {
	content: "";
	position: absolute;
	top: 0;
	right: 0;
	bottom: 0;
	width: 6px;
}

/* The keyboard's tab (#637): a ring in the theme's accent, inside the tab. */
.tab__select:focus {
	outline: none;
}

.tab__select:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
}

.tab--dragging {
	opacity: 0.5;
}

.tab--drop-before::before {
	content: "";
	position: absolute;
	left: -1px;
	top: 4px;
	bottom: 4px;
	width: 2px;
	background: var(--s-mark);
	z-index: 10;
}

.tab--drop-after::after {
	content: "";
	position: absolute;
	right: -1px;
	top: 4px;
	bottom: 4px;
	width: 2px;
	background: var(--s-mark);
	z-index: 10;
}

.tab__welcome-star {
	flex-shrink: 0;
	font-size: 10px;
	color: var(--s-mark);
	line-height: 1;
}

.tab__label {
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	text-align: left;
}

/* The host marker. It sits before the label so a glance along the bar reads the
   hosts, and it takes the host's own colour, or the tint of it the host rail
   draws the badge in, so the two agree. */
.tab__host-dot {
	flex-shrink: 0;
	width: 7px;
	height: 7px;
	border-radius: 50%;
	background: var(--tab-host-color, var(--s-mark));
}

.tab__host-initials {
	flex-shrink: 0;
	padding: 0 4px;
	border-radius: 3px;
	font-size: 9px;
	font-weight: 600;
	line-height: 14px;
	letter-spacing: 0.02em;
}

/* The host's colour costs no width at all: the tab keeps its size and takes
   the colour along its top edge. The top, because the bottom is where the
   active tab draws its own accent — two lines sharing one edge is two signals
   nobody can tell apart. */
.tab--host-edge {
	box-shadow: inset 0 2px 0 0 var(--tab-host-color, var(--s-mark));
}

.tab--host-edge.tab--active {
	box-shadow:
		inset 0 2px 0 0 var(--tab-host-color, var(--s-mark)),
		inset 0 -2px 0 0 var(--s-mark);
}

.tab__rec-dot {
	flex-shrink: 0;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--nt-red, #e06c75);
}

.tab__activity-dot {
	flex-shrink: 0;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--nt-blue, #3b82f6);
}

.tab__bell-badge {
	flex-shrink: 0;
	min-width: 16px;
	height: 16px;
	padding: 0 4px;
	border-radius: 8px;
	background: var(--nt-badge);
	color: var(--nt-badge-fg, #11111b);
	font-size: 10px;
	font-weight: 700;
	line-height: 16px;
	text-align: center;
}

/* The drawing is 14px; the target around it is not. A close that misses lands
   on the tab, which selects it instead — the gesture appears to do nothing,
   and is tried again. */
.tab__close {
	opacity: 0;
}

.tab:hover .tab__close,
.tab--active .tab__close {
	opacity: 1;
}

.tab-rename-input {
	flex: 1;
	background: transparent;
	border: 1px solid var(--s-mark);
	border-radius: 4px;
	color: inherit;
	font: inherit;
	outline: none;
	width: 100%;
	padding: 0 3px;
	min-width: 0;
}

.tab-bar__add-group {
	display: flex;
	align-items: center;
	flex-shrink: 0;
	padding: 0 4px;
}

/* Hidden tabs beyond an edge (#1200). Zero-width sticky anchors keep the cue out of the
   layout: the bar keeps its height and its tabs their width. The counter is a text-and-arrow
   button on a fade, not the profile menu's boxed ▾ beside the + button. */
.tab-bar__edge {
	position: sticky;
	flex: none;
	width: 0;
	align-self: stretch;
	z-index: 20;
	pointer-events: none;
}

.tab-bar__edge--left {
	left: 0;
}

.tab-bar__edge--right {
	right: 0;
}

.tab-bar__edge .tab-bar__more {
	position: absolute;
	top: 0;
	height: 100%;
	gap: 4px;
	padding: 0 8px;
	border-radius: 0;
	font-size: 11px;
	font-variant-numeric: tabular-nums;
	pointer-events: auto;
}

/* The fade lies under the counter, whose own ground tells its state. */
.tab-bar__edge .tab-bar__more::before {
	content: "";
	position: absolute;
	inset: 0;
	z-index: -1;
}

.tab-bar__edge .tab-bar__more--left {
	left: 0;
	padding-right: 18px;
}

.tab-bar__edge .tab-bar__more--left::before {
	background: linear-gradient(to right, var(--s-ground) 60%, transparent);
}

.tab-bar__edge .tab-bar__more--right {
	right: 0;
	padding-left: 18px;
}

.tab-bar__edge .tab-bar__more--right::before {
	background: linear-gradient(to left, var(--s-ground) 60%, transparent);
}

.tab-bar__edge .tab-bar__more:focus-visible {
	outline-offset: -2px;
}

.tab-bar__more-arrow {
	width: 6px;
	height: 10px;
	fill: none;
	stroke: currentColor;
	stroke-width: 1.5;
	stroke-linecap: round;
	stroke-linejoin: round;
}
</style>
