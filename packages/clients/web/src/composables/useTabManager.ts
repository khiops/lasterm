import { generateId, type TabsConfig } from "@lasterm/shared";
import { type Ref, triggerRef } from "vue";
import { useChannelsStore } from "../stores/channels.js";
import { useConfigStore } from "../stores/config.js";
import { paneLeaves } from "../utils/pane-geometry.js";
import {
	collectTerminalChannelIds,
	findChannelByPaneId,
	type PaneNode,
	tabIsOnHost,
} from "./usePaneTree.js";

// ---------------------------------------------------------------------------
// Tab type
// ---------------------------------------------------------------------------

export interface Tab {
	id: string;
}

/**
 * What a new tab opens (#625), as `[tabs] scope` has the bar.
 *
 * With "perHost" the bar shows one host's tabs, so a new tab is a terminal on
 * that host. With "global" the tabs of every host share the bar, and a new
 * tab asks which host, with the empty pane's picker.
 */
export function newTabOpens(tabs: TabsConfig | undefined): "terminal" | "picker" {
	return tabs?.scope === "perHost" ? "terminal" : "picker";
}

/**
 * The host to bring into view once an empty pane took a terminal on `hostId`,
 * or null (#625).
 *
 * With "perHost" the bar shows the tabs of the host in view, and a tab is on
 * it while one of its terminals is. The tab in front taking a terminal on
 * another host, with none left on the host in view, would leave the bar under
 * the user's eyes: that host comes into view with it. A tab behind is left
 * where it is, and so is a split that still has a terminal here.
 */
export function hostToBringIntoView(pane: {
	tabs: TabsConfig | undefined;
	/** The tab filled is the one in front. */
	inFront: boolean;
	/** The host of the terminal it took, when known. */
	hostId: string | undefined;
	hostInView: string | null;
	/** The hosts of the tab's other terminals, where known. */
	otherTerminalHosts: ReadonlyArray<string | undefined>;
	/** Whether another terminal is still starting on the host in view. */
	otherTerminalStartingHere?: boolean;
}): string | null {
	if (pane.tabs?.scope !== "perHost" || !pane.inFront) return null;
	if (pane.hostId === undefined || pane.hostId === pane.hostInView) return null;
	// Before SPAWN_OK the confirmed channel-host map cannot classify a pending terminal.
	if (pane.otherTerminalStartingHere === true) return null;
	if (pane.otherTerminalHosts.some((host) => host === pane.hostInView)) return null;
	return pane.hostId;
}

// ---------------------------------------------------------------------------
// Composable
// ---------------------------------------------------------------------------

/**
 * Manages the tab bar state and operations.
 *
 * Receives all four shared refs — `tabs`, `activeTabIndex`, `layouts`,
 * `activePaneIds` — so it can coordinate tab and layout state together
 * (e.g. openTab initializes a layout entry; closeTab removes it).
 *
 * Also receives `findTabForChannel` and `vacatePaneInTab` from `usePaneTree`
 * to avoid duplicating pane-tree traversal logic.
 */
export function useTabManager(
	tabs: Ref<Tab[]>,
	activeTabIndex: Ref<number>,
	layouts: Ref<Record<string, PaneNode | null>>,
	activePaneIds: Ref<Record<string, string>>,
	findTabForChannel: (channelId: string) => string | null,
	vacatePaneInTab: (tabId: string, channelId: string) => void,
) {
	// ------------------------------------------------------------------
	// Tab management
	// ------------------------------------------------------------------

	/**
	 * Open a tab for `channelId`. If a tab for this channel already exists,
	 * switch to it and make its pane the active one. Otherwise add a new tab and
	 * activate it. Returns its stable id.
	 * With `activate: false`, open or reuse it without changing the active id.
	 */
	function openTab(channelId: string, options: { activate?: boolean } = {}): string {
		const activate = options.activate !== false;
		// Check if channel is already in any existing tab
		const existingTabId = findTabForChannel(channelId);
		if (existingTabId !== null) {
			const existingIdx = tabs.value.findIndex((t) => t.id === existingTabId);
			if (existingIdx !== -1) {
				if (activate) {
					activeTabIndex.value = existingIdx;
					activatePaneOf(existingTabId, channelId);
				}
				return existingTabId;
			}
		}

		const newPaneId = generateId();
		return addTab({ type: "terminal", channelId, paneId: newPaneId }, newPaneId, activate);
	}

	/** Make the pane showing `channelId` its tab's active one, unless the active one shows it. */
	function activatePaneOf(tabId: string, channelId: string): void {
		const root = layouts.value[tabId];
		if (root === null || root === undefined) return;
		const active = activePaneIds.value[tabId];
		if (active !== undefined && findChannelByPaneId(root, active) === channelId) return;
		const leaf = paneLeaves(root).find(
			({ node }) => node.type === "terminal" && node.channelId === channelId,
		);
		if (leaf !== undefined) activePaneIds.value = { ...activePaneIds.value, [tabId]: leaf.id };
	}

	/**
	 * Open a tab whose one pane is empty, and activate it: the pane's picker
	 * asks what goes in it (#625).
	 */
	function openVacantTab(): string {
		return addTab({ type: "vacant", id: generateId() }, null);
	}

	/** Add a tab holding `root` where new tabs go, activating it unless `activate` is false. */
	function addTab(root: PaneNode, activePaneId: string | null, activate = true): string {
		const configStore = useConfigStore();
		const newTabPosition = configStore.uiConfig.tabs?.newTabPosition;
		const newTabId = generateId();
		const newTab: Tab = { id: newTabId };
		let activeIdx: number;

		if (newTabPosition === "afterActive") {
			const newTabs = [...tabs.value];
			const insertIdx = Math.max(0, Math.min(activeTabIndex.value + 1, newTabs.length));
			newTabs.splice(insertIdx, 0, newTab);
			tabs.value = newTabs;
			activeIdx = insertIdx;
		} else {
			activeIdx = tabs.value.length;
			tabs.value = [...tabs.value, newTab];
		}

		// Initialize layout and active pane for the new tab (an empty pane has none)
		layouts.value = {
			...layouts.value,
			[newTabId]: root,
		};
		if (activePaneId !== null) {
			activePaneIds.value = {
				...activePaneIds.value,
				[newTabId]: activePaneId,
			};
		}
		if (activate) {
			activeTabIndex.value = activeIdx;

			// Force Vue to re-evaluate v-show on the newly created v-for element.
			// When adding the first tab, activeTabIndex is already 0 so the 0→0
			// assignment is a reactive no-op — triggerRef ensures the pane container
			// gets the correct display state.
			triggerRef(activeTabIndex);
		}
		return newTabId;
	}

	/**
	 * Close the tab at `index`. The one in front leaves its place to the next tab the bar shows,
	 * or else the previous one; where the bar shows no other, to the next of all the tabs, or
	 * else the previous one.
	 */
	function closeTab(index: number): void {
		const tab = tabs.value[index];
		if (tab === undefined) return;

		const inView = tabsInView();
		const isShown = (other: Tab) => inView === null || inView.has(other.id);
		const successor =
			tabs.value.slice(index + 1).find(isShown) ??
			tabs.value.slice(0, index).reverse().find(isShown);

		const next = tabs.value.filter((_, i) => i !== index);
		tabs.value = next;

		// Remove the persisted layout and active pane for the closed tab
		const { [tab.id]: _removedLayout, ...restLayouts } = layouts.value;
		layouts.value = restLayouts;
		const { [tab.id]: _removedPane, ...restPanes } = activePaneIds.value;
		activePaneIds.value = restPanes;

		if (activeTabIndex.value === index && successor !== undefined) {
			activeTabIndex.value = next.indexOf(successor);
		} else if (activeTabIndex.value >= next.length) {
			activeTabIndex.value = Math.max(0, next.length - 1);
		} else if (activeTabIndex.value > index) {
			activeTabIndex.value = activeTabIndex.value - 1;
		}
	}

	/**
	 * Switch to the tab at `index`.
	 */
	function setActiveTab(index: number): void {
		if (index >= 0 && index < tabs.value.length) {
			activeTabIndex.value = index;
		}
	}

	/**
	 * Reorder a tab from one position to another (drag-and-drop).
	 * Adjusts activeTabIndex so the currently active tab stays active.
	 */
	function reorderTab(fromIndex: number, toIndex: number): void {
		if (fromIndex === toIndex) return;
		if (fromIndex < 0 || fromIndex >= tabs.value.length) return;
		// Clamp toIndex to valid range
		const clampedTo = Math.max(0, Math.min(toIndex, tabs.value.length - 1));
		if (fromIndex === clampedTo) return;

		const newTabs = [...tabs.value];
		const [moved] = newTabs.splice(fromIndex, 1);
		if (moved === undefined) return;
		newTabs.splice(clampedTo, 0, moved);
		tabs.value = newTabs;

		// Adjust active tab index to follow the active tab
		const currentActive = activeTabIndex.value;
		if (currentActive === fromIndex) {
			// The active tab was dragged
			activeTabIndex.value = clampedTo;
		} else if (fromIndex < currentActive && clampedTo >= currentActive) {
			// Moved from before active to after → active shifts left
			activeTabIndex.value = currentActive - 1;
		} else if (fromIndex > currentActive && clampedTo <= currentActive) {
			// Moved from after active to before → active shifts right
			activeTabIndex.value = currentActive + 1;
		}
		// Otherwise active tab index is unaffected
	}

	// ------------------------------------------------------------------
	// Bulk close operations
	// ------------------------------------------------------------------

	/** Replace all terminal nodes in a tab's layout with vacant slots. */
	function vacateAllPanesInTab(tabId: string): void {
		const root = layouts.value[tabId];
		if (root === null || root === undefined) return;

		function vacateNode(node: PaneNode): PaneNode {
			if (node.type === "terminal") return { type: "vacant", id: generateId() };
			if (node.type === "vacant") return node;
			return {
				type: "split",
				direction: node.direction,
				ratio: node.ratio,
				first: vacateNode(node.first),
				second: vacateNode(node.second),
			};
		}

		const newRoot = vacateNode(root);
		layouts.value = { ...layouts.value, [tabId]: newRoot };
		// Clear active pane since all are now vacant
		const { [tabId]: _, ...restPanes } = activePaneIds.value;
		activePaneIds.value = restPanes;
	}

	/**
	 * The tabs on screen, or null when that is all of them.
	 *
	 * "Close the others" and "close every tab" mean the ones in front of the
	 * person. While the bar shows one host, tabs on other hosts are not in the
	 * room, and a gesture aimed at what is on screen must not reach them.
	 */
	function tabsInView(): ReadonlySet<string> | null {
		const configStore = useConfigStore();
		if (configStore.uiConfig.tabs?.scope !== "perHost") return null;
		const channelsStore = useChannelsStore();
		const hostId = channelsStore.activeHostId;
		if (hostId === null) return null;
		const inView = new Set<string>();
		for (const tab of tabs.value) {
			if (
				tabIsOnHost(
					tab.id,
					layouts.value,
					channelsStore.channelHostMap,
					hostId,
					channelsStore.pendingHostOf,
				)
			) {
				inView.add(tab.id);
			}
		}
		return inView;
	}

	/**
	 * The tabs "Close Others", on the tab at `keepIndex`, closes: what its question counts, and
	 * what `closeOthers` closes.
	 */
	function othersToClose(keepIndex: number): Tab[] {
		const kept = tabs.value[keepIndex];
		if (kept === undefined) return [];
		const inView = tabsInView();
		return tabs.value.filter((t) => t.id !== kept.id && (inView === null || inView.has(t.id)));
	}

	/** The tabs "Close All" closes: those on screen that hold no terminal to keep. */
	function allToClose(keeps: (channelId: string) => boolean = () => false): Tab[] {
		const inView = tabsInView();
		return tabs.value.filter((t) => (inView === null || inView.has(t.id)) && !holds(t, keeps));
	}

	/** Whether one of the panes of a tab, the active one or not, shows such a terminal. */
	function holds(tab: Tab, matches: (channelId: string) => boolean): boolean {
		const root = layouts.value[tab.id];
		return root !== null && root !== undefined && collectTerminalChannelIds(root).some(matches);
	}

	/** Take tabs out with their layouts. The one in front stays there, unless it is one of them. */
	function removeTabs(closing: readonly Tab[], frontOtherwise: Tab | undefined): void {
		const closingIds = new Set(closing.map((t) => t.id));
		const front = tabs.value[activeTabIndex.value];
		const nextLayouts = { ...layouts.value };
		const nextPanes = { ...activePaneIds.value };
		for (const id of closingIds) {
			delete nextLayouts[id];
			delete nextPanes[id];
		}
		const next = tabs.value.filter((t) => !closingIds.has(t.id));
		tabs.value = next;
		layouts.value = nextLayouts;
		activePaneIds.value = nextPanes;
		const nextFront = front !== undefined && !closingIds.has(front.id) ? front : frontOtherwise;
		activeTabIndex.value = Math.max(
			0,
			next.findIndex((t) => t.id === nextFront?.id),
		);
	}

	/** Close every tab on screen except the one at `keepIndex`, which comes to the front. */
	function closeOthers(keepIndex: number): void {
		const kept = tabs.value[keepIndex];
		if (!kept) return;
		removeTabs(othersToClose(keepIndex), kept);
		setActiveTab(tabs.value.findIndex((t) => t.id === kept.id));
	}

	/** Close all tabs on screen to the right of `fromIndex`. */
	function closeToRight(fromIndex: number): void {
		const inView = tabsInView();
		const closing = tabs.value
			.slice(fromIndex + 1)
			.filter((tab) => inView === null || inView.has(tab.id));
		removeTabs(closing, tabs.value[fromIndex]);
	}

	/**
	 * Close every tab on screen but those holding a terminal that `keeps` names, the first of
	 * which takes the front if it is free; tabs on other hosts are never on screen, so they stay.
	 */
	function closeAll(keeps: (channelId: string) => boolean = () => false): void {
		const inView = tabsInView();
		const kept = tabs.value.find((t) => (inView === null || inView.has(t.id)) && holds(t, keeps));
		removeTabs(allToClose(keeps), kept);
	}

	// ------------------------------------------------------------------
	// Cross-tab operations
	// ------------------------------------------------------------------

	/**
	 * Move a pane out of its current tab into a brand-new tab.
	 * The new tab is inserted at `insertAtIndex`.
	 */
	function moveToNewTab(sourceChannelId: string, insertAtIndex: number): void {
		const sourceTabKey = findTabForChannel(sourceChannelId);
		if (sourceTabKey === null) return;

		// Vacate the source pane first (delegates to paneTree's vacatePaneInTab)
		vacatePaneInTab(sourceTabKey, sourceChannelId);

		// Create the new tab with the channel
		const newTabId = generateId();
		const newPaneId = generateId();
		const newTab: Tab = { id: newTabId };
		const newLayout: PaneNode = {
			type: "terminal",
			channelId: sourceChannelId,
			paneId: newPaneId,
		};

		// Insert tab at position
		const idx = Math.max(0, Math.min(insertAtIndex, tabs.value.length));
		const newTabs = [...tabs.value];
		newTabs.splice(idx, 0, newTab);
		tabs.value = newTabs;

		layouts.value = { ...layouts.value, [newTabId]: newLayout };
		activePaneIds.value = { ...activePaneIds.value, [newTabId]: newPaneId };
		activeTabIndex.value = idx;
	}

	return {
		openTab,
		openVacantTab,
		closeTab,
		setActiveTab,
		reorderTab,
		vacateAllPanesInTab,
		tabsInView,
		othersToClose,
		allToClose,
		closeOthers,
		closeToRight,
		closeAll,
		moveToNewTab,
	};
}
