/**
 * A key's algorithm badge, in the theme's colour for that algorithm. The card is
 * drawn with its own rules, over theme variables the test sets to colours of its
 * own, so the colour read back says which variable the badge took.
 */
import type { SshKeyEntry } from "@lasterm/shared";
import { createPinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import SshKeyCard from "./SshKeyCard.vue";

const VARIABLES: Record<string, string> = {
	"--nt-badge-info": "rgb(1, 2, 3)",
	"--nt-badge-success": "rgb(4, 5, 6)",
	"--nt-badge-warning": "rgb(7, 8, 9)",
	"--nt-badge-danger": "rgb(10, 11, 12)",
	"--nt-fg-muted": "rgb(13, 14, 15)",
};

let app: App | null = null;

afterEach(() => {
	app?.unmount();
	app = null;
	document.body.replaceChildren();
	document.documentElement.removeAttribute("style");
});

function badgeColour(algorithm: string): string {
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
	const badge = [...root.querySelectorAll(".key-card-badge")].find(
		(el) => el.textContent === algorithm,
	);
	if (badge === undefined) throw new Error(`no badge for ${algorithm}`);
	return getComputedStyle(badge).color;
}

describe("SshKeyCard's algorithm badge", () => {
	// The names the hub gives (mapAlgorithm, api/ssh-keys.ts), and one it passes through.
	it.each([
		["ED25519", "rgb(1, 2, 3)"],
		["ECDSA", "rgb(4, 5, 6)"],
		["RSA", "rgb(7, 8, 9)"],
		["DSA", "rgb(10, 11, 12)"],
		["SK-SSH-ED448", "rgb(13, 14, 15)"],
	])("draws %s in its theme colour", (algorithm, colour) => {
		expect(badgeColour(algorithm)).toBe(colour);
	});
});

it("localizes encryption, key size, dates and delete confirmation with the key data intact", async () => {
	const pinia = createPinia();
	const root = document.createElement("div");
	document.body.appendChild(root);
	const deleted = vi.fn();
	const entry: SshKeyEntry = {
		name: "id_work",
		type: "key",
		algorithm: "RSA",
		bits: 4096,
		encrypted: true,
		mtime: new Date(2025, 2, 4, 12).toISOString(),
		fingerprint: "SHA256:ABCDEFGHIJKLMNOPQRST",
	};
	app = createApp({ render: () => h(SshKeyCard, { entry, selected: true, onDelete: deleted }) });
	app.use(pinia);
	app.mount(root);
	root.querySelector<HTMLButtonElement>(".key-card-delete")?.click();
	await nextTick();

	const language = useDisplayLanguageStore(pinia);
	try {
		await language.choose("fr");
		await nextTick();
		expect(root.querySelector(".key-card-name")?.textContent).toBe("id_work");
		expect(root.querySelector(".key-card-badge--algo")?.textContent).toBe("RSA");
		expect(root.querySelector(".key-card-badge--danger")?.textContent).toBe("chiffrée");
		expect(root.querySelector(".key-card-meta")?.textContent).toContain("4\u202f096 bits");
		expect(root.querySelector(".key-card-meta")?.textContent).toContain("4 mars 2025");
		expect(root.querySelector(".key-card-fingerprint")?.getAttribute("title")).toBe(
			"SHA256:ABCDEFGHIJKLMNOPQRST",
		);
		expect(root.querySelector(".key-card-confirm-label")?.textContent).toBe("Supprimer ?");
		root
			.querySelector<HTMLButtonElement>(".key-card-confirm-btn:not(.key-card-confirm-btn--danger)")
			?.click();
		expect(deleted).not.toHaveBeenCalled();
	} finally {
		await language.choose("system");
	}
});
