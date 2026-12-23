import type { settingsCategoryMessages } from "../../i18n/settings-navigation-messages.js";
import type { Scope } from "../../stores/settings.js";

export interface CategoryDef {
	id: keyof typeof settingsCategoryMessages;
	scopes: Scope[];
	desktopOnly?: boolean;
}

export const ALL_CATEGORIES: CategoryDef[] = [
	{ id: "appearance", scopes: ["global", "host", "channel"] },
	{ id: "wallpaper", scopes: ["global", "host", "channel"] },
	{ id: "terminal", scopes: ["global", "host", "channel"] },
	{ id: "environment", scopes: ["global", "host", "channel"] },
	// Only its experimental switch until that is on (#835).
	{ id: "transfer", scopes: ["global", "host", "channel"] },
	{ id: "tabs", scopes: ["global"] },
	{ id: "confirmations", scopes: ["global"] },
	{ id: "channels", scopes: ["global"] },
	{ id: "panes", scopes: ["global"] },
	// Per host and per terminal it holds Scrollbar Markers alone (#614).
	{ id: "search", scopes: ["global", "host", "channel"] },
	{ id: "startup", scopes: ["global"] },
	{ id: "elevation", scopes: ["global"] },
	{ id: "desktop", scopes: ["global"], desktopOnly: true },
	{ id: "agents", scopes: ["global"] },
	{ id: "logs", scopes: ["global"] },
	{ id: "profiles", scopes: ["global"] },
	{ id: "keybindings", scopes: ["global"] },
];

export function getVisibleSettingsCategories(scope: Scope, showDesktop: boolean): CategoryDef[] {
	return ALL_CATEGORIES.filter(
		(cat) => cat.scopes.includes(scope) && (!cat.desktopOnly || showDesktop),
	);
}
