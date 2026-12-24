import type { InjectionKey } from "vue";

/** A context menu while it is open. */
export interface OpenMenu {
	/** Whether a place is its own: inside it, or the button that opens and closes it. */
	owns: (place: Node | null) => boolean;
	/** What had the keyboard before it opened. */
	origin: HTMLElement | null;
	/** Close it, the keyboard staying where it is. */
	dismiss: () => void;
}

/** What an entry asks of its menu. */
export const MENU_KEY: InjectionKey<{ choose: () => void }> = Symbol("menu");

let current: OpenMenu | null = null;
let hadKeyboardBeforePress: HTMLElement | null = null;

function keyboardOwner(): HTMLElement | null {
	const active = document.activeElement;
	return active instanceof HTMLElement && active !== document.body ? active : null;
}

/** What has the keyboard, seen through the open menu: what had it before that menu. */
function ownerBehindMenu(): HTMLElement | null {
	const owner = keyboardOwner();
	return owner !== null && current?.owns(owner) === true ? current.origin : owner;
}

// A press moves the keyboard before the menu it asks for opens: to nothing when what is pressed
// takes no focus, a group's header for one. So what had it is noted at the press; which also
// closes the menu it falls outside of. The pointer's, as a separator that is dragged lets no
// `mousedown` through.
document.addEventListener(
	"pointerdown",
	(event) => {
		hadKeyboardBeforePress = ownerBehindMenu();
		if (event.target instanceof Node && current?.owns(event.target) === false) current.dismiss();
	},
	true,
);

/** Where the keyboard is before a menu opens, for the menu to give it back there. */
export function keyboardBeforeMenu(): HTMLElement | null {
	return keyboardOwner() === null ? hadKeyboardBeforePress : ownerBehindMenu();
}

/** Make `menu` the open one: only one `AppMenu` is at a time. */
export function menuOpened(menu: OpenMenu): void {
	if (current !== menu) current?.dismiss();
	current = menu;
}

export function menuClosed(menu: OpenMenu): void {
	if (current === menu) current = null;
}

/** Whether an entry can be used: neither disabled nor hidden with `v-show`. */
export function isUsable(entry: Element): boolean {
	return (
		!entry.matches(':disabled, [aria-disabled="true"]') &&
		(entry as HTMLElement).style.display !== "none"
	);
}

/** The entries of a menu, or of a submenu, that can be used, in order; not those of its submenus. */
export function usableEntries(menu: Element): HTMLElement[] {
	return [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].filter(
		(entry) => entry.closest('[role="menu"]') === menu && isUsable(entry),
	);
}
