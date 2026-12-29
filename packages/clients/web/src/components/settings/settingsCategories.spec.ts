import { describe, expect, it } from "vitest";
import { getVisibleSettingsCategories, groupedSettingsCategories } from "./settingsCategories.js";
import { settingsSchema } from "./settingsSchema.js";

describe("settings reachable where they apply", () => {
	// A setting offered at a scope is only settable there if its category is
	// shown at that scope: Scrollbar Markers, cascaded, lives under Search (#614).
	for (const def of settingsSchema) {
		for (const scope of def.scopes) {
			it(`${def.section}.${def.key} is under a category shown at ${scope} scope`, () => {
				const shown = getVisibleSettingsCategories(scope, true).map((cat) => cat.id);
				expect(shown).toContain(def.category);
			});
		}
	}
});

describe("settings category visibility", () => {
	const groups = (scope: "global" | "host" | "channel", desktop: boolean) =>
		groupedSettingsCategories(getVisibleSettingsCategories(scope, desktop)).map((group) => [
			group.id,
			group.categories.map((cat) => cat.id),
		]);

	it("puts the eighteen pages under four groups, in this order (#1378, #96)", () => {
		expect(groups("global", true)).toEqual([
			["display", ["appearance", "wallpaper", "tabs", "panes"]],
			["terminal", ["terminal", "profiles", "environment", "channels", "search", "keybindings"]],
			["hosts", ["transfer", "agents", "elevation"]],
			["application", ["startup", "desktop", "devices", "confirmations", "logs"]],
		]);
	});

	it.each(["host", "channel"] as const)("has no group without a page at %s scope", (scope) => {
		expect(groups(scope, true)).toEqual([
			["display", ["appearance", "wallpaper"]],
			["terminal", ["terminal", "environment", "search"]],
			["hosts", ["transfer"]],
		]);
	});

	it("shows the devices in a browser too, under Application, at the global scope alone (#96)", () => {
		expect(groups("global", false).at(-1)).toEqual([
			"application",
			["startup", "devices", "confirmations", "logs"],
		]);
		for (const scope of ["host", "channel"] as const)
			for (const desktop of [true, false])
				expect(groups(scope, desktop).flatMap(([, pages]) => pages)).not.toContain("devices");
	});

	it("hides the desktop category outside Tauri", () => {
		const categories = getVisibleSettingsCategories("global", false);

		expect(categories.map((cat) => cat.id)).not.toContain("desktop");
	});

	it("shows the desktop category in Tauri", () => {
		const categories = getVisibleSettingsCategories("global", true);

		expect(categories.map((cat) => cat.id)).toContain("desktop");
	});

	it("hides global-only desktop settings for host and channel scopes", () => {
		expect(getVisibleSettingsCategories("host", true).map((cat) => cat.id)).not.toContain(
			"desktop",
		);
		expect(getVisibleSettingsCategories("channel", true).map((cat) => cat.id)).not.toContain(
			"desktop",
		);
	});
});
