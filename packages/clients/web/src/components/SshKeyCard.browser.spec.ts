/**
 * A key's algorithm badge and its border: the algorithm's colour mixed into
 * transparency, which happy-dom does not compute. The card is drawn with its own
 * rules, over surface variables set to colours of the test's own.
 */
import { createPinia } from "pinia";
import { afterEach, describe, expect, it } from "vitest";
import { type App, createApp, h } from "vue";
import SshKeyCard from "./SshKeyCard.vue";

const VARIABLES: Record<string, string> = {
	"--s-text": "rgb(255, 255, 255)",
	"--s-success": "rgb(0, 255, 0)",
	"--s-warning": "rgb(255, 255, 0)",
	"--s-danger": "rgb(255, 0, 0)",
	"--s-soft": "rgb(0, 0, 255)",
};

let app: App | null = null;

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
});

function badge(algorithm: string): CSSStyleDeclaration {
	for (const [name, value] of Object.entries(VARIABLES)) {
		document.documentElement.style.setProperty(name, value);
	}
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () =>
			h(SshKeyCard, { entry: { name: "id_test", type: "key", algorithm }, selected: false }),
	});
	app.use(createPinia());
	app.mount(root);
	const found = [...root.querySelectorAll(".key-card-badge")].find(
		(el) => el.textContent === algorithm,
	);
	if (found === undefined) throw new Error(`no badge for ${algorithm}`);
	return getComputedStyle(found);
}

describe("SshKeyCard's algorithm badge", () => {
	// Its colour for the text and at 45 % for the border, on the card's own ground.
	it.each([
		["ED25519", "255 255 255", "1 1 1"],
		["ECDSA", "0 255 0", "0 1 0"],
		["RSA", "255 255 0", "1 1 0"],
		["DSA", "255 0 0", "1 0 0"],
		["SK-SSH-ED448", "0 0 255", "0 0 1"],
	])("writes and borders %s in its colour", (algorithm, text, border) => {
		const style = badge(algorithm);
		expect(style.color).toBe(`rgb(${text.replaceAll(" ", ", ")})`);
		expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
		expect([style.borderTopWidth, style.borderTopStyle]).toEqual(["1px", "solid"]);
		expect(style.borderTopColor).toBe(`color(srgb ${border} / 0.45)`);
	});
});
