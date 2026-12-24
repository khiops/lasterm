<template>
	<Teleport to="body">
		<div
			v-if="open"
			ref="menuEl"
			role="menu"
			v-bind="$attrs"
			class="app-menu app-float surface-float"
			:aria-label="label"
			tabindex="-1"
			data-app-menu
			:style="placement.style.value"
			@keydown="onKeydown"
			@mousedown="onMousedown"
			@click.stop
			@contextmenu.stop.prevent
			@focusin="onFocusin"
			@focusout="onFocusout"
		>
			<slot />
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, provide, ref, watch } from "vue";
import {
	isUsable,
	keyboardBeforeMenu,
	MENU_KEY,
	menuClosed,
	menuOpened,
	type OpenMenu,
	usableEntries,
} from "../composables/openMenu.js";
import { useMenuPlacement } from "../composables/useMenuPlacement.js";
import { giveKeyboardBack, giveLostKeyboardBack } from "../composables/useModalFocus.js";

/**
 * Every context menu of the window (#1378): `AppMenuItem`s, `AppSubmenu`s and `<hr>`s, kept inside
 * the window at the point it was asked for.
 *
 * It takes the keyboard when it opens, on its first entry that can be used, and holds it itself
 * while there is none. The arrows, Home and End move, Enter and Space choose. Escape, Tab and a
 * choice close it and give the keyboard back to what had it, or where `giveKeyboardBack` says; a
 * press elsewhere, the keyboard going elsewhere or another menu opening close it and leave the
 * keyboard there. App.vue keeps the window's shortcuts from what is pressed in it.
 *
 * - `x`, `y`: where it opens, in the window's pixels; with `alignEnd`, `x` is its right edge. Other
 *   ones while it is open are another opening.
 * - `returnTo`: what gets the keyboard back, when not what had it.
 * - `opener`: a button that opens and closes it: a press on it is left to the button.
 * - `close`: it is closed; the owner sets `open` to false. A choice closes it first, then the
 *   entry says `choose`, so that a dialog it opens finds the keyboard where it was before the menu.
 * - `role`: `group` when it holds more than entries, a text field for one; the entries are then in
 *   an element of their own, with the role of a menu and a name.
 */
defineOptions({ inheritAttrs: false });
const props = defineProps<{
	open: boolean;
	x: number;
	y: number;
	label: string;
	alignEnd?: boolean;
	returnTo?: () => HTMLElement | null;
	opener?: () => HTMLElement | null;
}>();
const emit = defineEmits<{ close: [] }>();

const menuEl = ref<HTMLElement | null>(null);
const placement = useMenuPlacement({
	open: () => props.open,
	menu: menuEl,
	x: () => props.x,
	y: () => props.y,
	alignEnd: () => props.alignEnd,
});

/** Open and not closed since, whatever the owner has made of `close` yet. */
let live = false;
/** The menu or submenu the keyboard was in last. */
let level: Element | null = null;

const self: OpenMenu = {
	owns: (place) =>
		menuEl.value?.contains(place) === true || props.opener?.()?.contains(place) === true,
	origin: null,
	dismiss: () => close(false),
};

function close(giveBack: boolean): void {
	if (!live) return;
	const { origin } = self;
	end(giveBack);
	emit("close");
	// The entry chosen can take away what had the keyboard before, a tab's "Close" for one.
	if (giveBack) void nextTick(() => giveLostKeyboardBack(origin));
}

function end(giveBack: boolean): void {
	live = false;
	const { origin } = self;
	self.origin = null;
	menuClosed(self);
	if (giveBack) giveKeyboardBack(origin);
}

/** Closed by its owner, what it was for being gone: only a keyboard still in it is given back. */
function endByOwner(): void {
	if (!live) return;
	const { origin } = self;
	const had = menuEl.value?.contains(document.activeElement) === true;
	end(had);
	// What had the keyboard before can go in the same update as the menu.
	if (had) void nextTick(() => giveLostKeyboardBack(origin));
}

watch(
	[() => props.open, () => props.x, () => props.y],
	([open]) => {
		if (!open) {
			endByOwner();
			return;
		}
		const origin = props.returnTo?.() ?? keyboardBeforeMenu();
		live = true;
		menuOpened(self);
		self.origin = origin;
		level = null;
		void nextTick(focusFirst);
	},
	{ immediate: true },
);
onBeforeUnmount(endByOwner);

provide(MENU_KEY, { choose: () => close(true) });

/** The element with the role of a menu: `menu` itself, or the one in it when it is a group. */
function topLevel(menu: HTMLElement): Element {
	return menu.matches('[role="menu"]') ? menu : (menu.querySelector('[role="menu"]') ?? menu);
}

function focusFirst(): void {
	const menu = menuEl.value;
	if (!live || menu === null) return;
	const first =
		(level !== null && menu.contains(level) ? usableEntries(level)[0] : undefined) ??
		usableEntries(topLevel(menu))[0];
	(first ?? menu).focus();
}

// The entry with the keyboard can go, or stop being usable, and the first ones can come late.
const observer = new MutationObserver(() => {
	const menu = menuEl.value;
	const active = document.activeElement;
	if (!live || menu === null) return;
	const lost =
		active === null ||
		active === document.body ||
		active === menu ||
		(menu.contains(active) && !isUsable(active));
	if (lost) focusFirst();
});
watch(
	menuEl,
	(menu) => {
		observer.disconnect();
		if (menu === null) return;
		observer.observe(menu, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["disabled", "aria-disabled", "style"],
		});
	},
	{ flush: "post" },
);
onBeforeUnmount(() => observer.disconnect());

function onFocusin(event: FocusEvent): void {
	if (event.target instanceof Element) level = event.target.closest('[role="menu"]');
}

function onFocusout(event: FocusEvent): void {
	const { target: from, relatedTarget: to } = event;
	queueMicrotask(() => {
		// Where it goes, known before it has landed there.
		const active = to instanceof Element ? to : document.activeElement;
		if (menuEl.value?.contains(active) === true) return;
		// On nothing: taken off its entry, or its entry has gone, which the observer sees to.
		if (active === null || active === document.body) {
			if (from instanceof Element && from.isConnected && isUsable(from)) close(false);
			return;
		}
		// The button of the menu, pressed, closes it itself.
		const opener = props.opener?.();
		if (opener?.contains(active) === true && opener.matches(":active")) return;
		close(false);
	});
}

function isField(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("input, textarea, select") !== null;
}

/** A press in the menu leaves the keyboard on its entry; a text field in it takes its own. */
function onMousedown(event: MouseEvent): void {
	if (!isField(event.target)) event.preventDefault();
}

function onKeydown(event: KeyboardEvent): void {
	event.stopPropagation();
	if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
	if (event.key === "Escape" || event.key === "Tab") {
		event.preventDefault();
		// Held down: it has already come out of a submenu.
		if (!event.repeat) close(true);
		return;
	}
	const menu = menuEl.value;
	if (menu === null || isField(event.target)) return;
	const active = document.activeElement;
	if (event.key === "Enter" || event.key === " ") {
		event.preventDefault();
		if (!event.repeat && active instanceof HTMLElement && active !== menu) active.click();
		return;
	}
	const entries = usableEntries(active?.closest('[role="menu"]') ?? topLevel(menu));
	const at = entries.indexOf(active as HTMLElement);
	const last = entries.length - 1;
	const to = {
		ArrowDown: at >= last ? 0 : at + 1,
		ArrowUp: at <= 0 ? last : at - 1,
		Home: 0,
		End: last,
	}[event.key];
	if (to === undefined) return;
	event.preventDefault();
	entries[to]?.focus();
}
</script>

<style>
/* Of the menu, its submenus and their entries alike. */
.app-menu {
	position: fixed;
	z-index: 9999;
	width: max-content;
	min-width: 180px;
	max-width: min(320px, calc(100vw - 8px));
	padding: 5px;
	font-size: 12px;
	line-height: 1.35;
}

.app-menu:focus {
	outline: none;
}

.app-menu hr {
	margin: 5px 10px;
	border: 0;
	border-top: 1px solid var(--s-line);
}

.app-menu .app-menu-item {
	display: flex;
	align-items: center;
	gap: 9px;
	box-sizing: border-box;
	width: 100%;
	min-height: 30px;
	padding: 5px 10px;
	border: 0;
	border-radius: 8px;
	background: transparent;
	color: var(--s-text);
	font: inherit;
	text-align: left;
	cursor: pointer;
}

.app-menu .app-menu-item:hover,
.app-menu .app-menu-item[aria-expanded="true"] {
	background: var(--s-hover);
}

.app-menu .app-menu-item:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
	background: var(--s-selected);
}

.app-menu .app-menu-item:active,
.app-menu .app-menu-item:focus-visible:hover {
	background: var(--s-pressed);
}

.app-menu .app-menu-item--danger {
	color: var(--s-danger);
}

.app-menu .app-menu-item:disabled {
	background: transparent;
	color: var(--s-disabled);
	cursor: default;
}

.app-menu .app-menu-item__text {
	flex: 1;
	min-width: 0;
	overflow-wrap: anywhere;
}

.app-menu .app-menu-item__keys {
	flex-shrink: 0;
	color: var(--s-soft);
}

.app-menu .app-menu-item__tick {
	flex-shrink: 0;
	width: 14px;
	height: 14px;
	color: var(--s-mark);
}

.app-menu .app-menu--inline {
	position: static;
	width: auto;
	max-width: none;
	margin: 2px 0;
	box-shadow: none;
}
</style>
