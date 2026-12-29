import type {
	settingsCategoryMessages,
	settingsGroupMessages,
} from "../../i18n/settings-navigation-messages.js";
import type { Scope } from "../../stores/settings.js";

export type SettingsGroup = keyof typeof settingsGroupMessages;

export interface CategoryDef {
	id: keyof typeof settingsCategoryMessages;
	group: SettingsGroup;
	scopes: Scope[];
	desktopOnly?: boolean;
}

/** Every page, in the order the list shows them: those of a group stand together. */
export const ALL_CATEGORIES: CategoryDef[] = [
	{ id: "appearance", group: "display", scopes: ["global", "host", "channel"] },
	{ id: "wallpaper", group: "display", scopes: ["global", "host", "channel"] },
	{ id: "tabs", group: "display", scopes: ["global"] },
	{ id: "panes", group: "display", scopes: ["global"] },
	{ id: "terminal", group: "terminal", scopes: ["global", "host", "channel"] },
	{ id: "profiles", group: "terminal", scopes: ["global"] },
	{ id: "environment", group: "terminal", scopes: ["global", "host", "channel"] },
	{ id: "channels", group: "terminal", scopes: ["global"] },
	// Per host and per terminal it holds Scrollbar Markers alone (#614).
	{ id: "search", group: "terminal", scopes: ["global", "host", "channel"] },
	{ id: "keybindings", group: "terminal", scopes: ["global"] },
	{ id: "transfer", group: "hosts", scopes: ["global", "host", "channel"] },
	{ id: "agents", group: "hosts", scopes: ["global"] },
	{ id: "elevation", group: "hosts", scopes: ["global"] },
	{ id: "startup", group: "application", scopes: ["global"] },
	{ id: "desktop", group: "application", scopes: ["global"], desktopOnly: true },
	{ id: "devices", group: "application", scopes: ["global"] },
	{ id: "confirmations", group: "application", scopes: ["global"] },
	{ id: "logs", group: "application", scopes: ["global"] },
];

export function getVisibleSettingsCategories(scope: Scope, showDesktop: boolean): CategoryDef[] {
	return ALL_CATEGORIES.filter(
		(cat) => cat.scopes.includes(scope) && (!cat.desktopOnly || showDesktop),
	);
}

/** `categories` under their groups, in their order; a group with none of them is left out. */
export function groupedSettingsCategories(
	categories: readonly CategoryDef[],
): { id: SettingsGroup; categories: CategoryDef[] }[] {
	return [...new Set(categories.map((cat) => cat.group))].map((id) => ({
		id,
		categories: categories.filter((cat) => cat.group === id),
	}));
}
