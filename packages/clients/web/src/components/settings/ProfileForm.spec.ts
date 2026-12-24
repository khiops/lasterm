/**
 * Saving a launch profile (#665). The form sends the hub's snake_case body. A field the user
 * emptied goes as null, which the hub stores as none; a field left as it was goes as it was, or not
 * at all when it was empty, so a save clears nothing the user did not. A colour picker cannot be
 * emptied, so the colour has a "No color" box.
 */
import type { LaunchProfile } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import ProfileForm from "./ProfileForm.vue";

const STAMP = "2026-09-29T00:00:00.000Z";

/** A profile with nothing but what every profile holds. */
const BARE: LaunchProfile = {
	id: "01PROFILE0000000000000000A",
	name: "Plain",
	shell: "/bin/bash",
	mode: "shell",
	elevated: false,
	supportedOs: "any",
	iconType: "auto",
	sortOrder: 0,
	createdAt: STAMP,
	updatedAt: STAMP,
};

/** A profile with every field that may be empty set. */
const FULL: LaunchProfile = {
	...BARE,
	id: "01PROFILE0000000000000000B",
	name: "Dev shell",
	shell: "/bin/zsh",
	args: ["-l"],
	cwd: "/srv/app",
	env: { EDITOR: "vim" },
	supportedOs: "linux",
	iconType: "emoji",
	iconValue: "🐚",
	color: "#123456",
};

/** The fields of a profile that may be empty, as the hub names them. */
const CLEARABLE = ["args", "cwd", "env", "icon_value", "color", "profile_overrides"];

let app: App | null = null;
let root: HTMLElement | null = null;
let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("lasterm_token", "test-token");
	// The hub, stood in for at fetch, which is what hubFetch calls outside the desktop: a save
	// is answered with the profile, and anything else with an empty list.
	fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		const saving = init?.method === "PUT" || init?.method === "POST";
		const answer = saving
			? {
					id: BARE.id,
					name: "Saved",
					shell: "/bin/bash",
					mode: "shell",
					elevated: false,
					supported_os: "any",
					icon_type: "auto",
					sort_order: 0,
					created_at: STAMP,
					updated_at: STAMP,
				}
			: [];
		return new Response(JSON.stringify(answer), {
			status: init?.method === "POST" ? 201 : 200,
			headers: { "Content-Type": "application/json" },
		});
	});
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	root = null;
	vi.restoreAllMocks();
	localStorage.clear();
	document.documentElement.removeAttribute("lang");
});

/** The form as ProfilesSettings mounts it: on a profile to edit, or on none for a new one. */
function mountForm(profile?: LaunchProfile) {
	const pinia = createPinia();
	setActivePinia(pinia);
	const onSaved = vi.fn();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () => h(ProfileForm, profile ? { profile, onSaved } : { onSaved }),
	});
	app.use(pinia);
	app.mount(root);
	return { onSaved };
}

function el<T extends Element = HTMLElement>(selector: string): T | null {
	return root?.querySelector<T>(selector) ?? null;
}

function type(selector: string, value: string): void {
	const input = el<HTMLInputElement>(selector);
	if (!input) throw new Error(`no ${selector}`);
	input.value = value;
	input.dispatchEvent(new Event("input"));
}

function setNoColor(checked: boolean): void {
	const box = el<HTMLInputElement>("#pf-no-color");
	if (!box) throw new Error("no No color box");
	box.checked = checked;
	box.dispatchEvent(new Event("change"));
}

/** Clicks Save, and returns the request it sent to the hub: its method and its body. */
async function save(): Promise<{ method: string; url: string; body: Record<string, unknown> }> {
	el<HTMLButtonElement>(".form-header-actions .app-button--main")?.click();
	for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
	const saves = fetchSpy.mock.calls.filter(
		([, init]) => init?.method === "PUT" || init?.method === "POST",
	);
	expect(saves).toHaveLength(1);
	const [url, init] = saves[0] ?? [];
	return {
		method: String(init?.method),
		url: String(url),
		body: JSON.parse(String(init?.body)) as Record<string, unknown>,
	};
}

describe("ProfileForm colour: No color (#665)", () => {
	it("is checked when the profile has no colour, with no picker", () => {
		mountForm(BARE);
		const box = el<HTMLInputElement>("#pf-no-color");
		expect(box?.checked).toBe(true);
		expect(box?.closest("label")?.textContent?.trim()).toBe("No color");
		expect(el("#pf-color")).toBeNull();
		const group = el(".color-row");
		expect(group?.getAttribute("role")).toBe("group");
		expect(el(`#${group?.getAttribute("aria-labelledby")}`)?.textContent).toBe("Color");
	});

	it("is unchecked when the profile has a colour, which the picker shows", () => {
		mountForm(FULL);
		expect(el<HTMLInputElement>("#pf-no-color")?.checked).toBe(false);
		const picker = el<HTMLInputElement>("#pf-color");
		expect(picker?.type).toBe("color");
		expect(picker?.value).toBe("#123456");
		expect(picker?.getAttribute("aria-label")).toBe("Profile color");
	});

	it("unchecked, shows the picker on a colour, which the save sends", async () => {
		mountForm(BARE);
		setNoColor(false);
		await nextTick();
		expect(el<HTMLInputElement>("#pf-no-color")?.checked).toBe(false);
		expect(el<HTMLInputElement>("#pf-color")?.value).toBe("#3b82f6");
		type("#pf-color", "#00ff88");
		expect((await save()).body.color).toBe("#00ff88");
	});

	it("checked again, hides the picker, and the save clears the colour", async () => {
		mountForm(FULL);
		setNoColor(true);
		await nextTick();
		expect(el<HTMLInputElement>("#pf-no-color")?.checked).toBe(true);
		expect(el("#pf-color")).toBeNull();
		const { body } = await save();
		expect(body).toHaveProperty("color", null);
	});
});

it("translates visible validation and accessible action names while keeping the open draft", async () => {
	mountForm({ ...FULL, args: ["--option={argument}"], env: { TEST_TOKEN: "example" } });
	type("#pf-name", "");
	el<HTMLButtonElement>(".form-header-actions .app-button--main")?.click();
	await nextTick();
	expect(el('[role="alert"]')?.textContent?.trim()).toBe("Name is required.");
	expect(el("#pf-name")?.getAttribute("aria-invalid")).toBe("true");
	expect(el("#pf-shell")?.hasAttribute("aria-invalid")).toBe(false);

	await useDisplayLanguageStore().choose("fr");
	await nextTick();

	expect(el('[role="alert"]')?.textContent?.trim()).toBe("Le nom est obligatoire.");
	expect(el(".arg-remove")?.getAttribute("aria-label")).toBe(
		"Retirer l’argument --option={argument}",
	);
	expect(el<HTMLSelectElement>("#pf-mode")?.value).toBe("shell");
	expect(el<HTMLInputElement>("#pf-name")?.value).toBe("");
	expect(el<HTMLInputElement>(".env-key")?.value).toBe("TEST_TOKEN");
	expect(el<HTMLInputElement>(".env-value")?.type).toBe("password");
	expect(el(".env-reveal")?.getAttribute("aria-label")).toBe("Afficher");
	type("#pf-shell", "/bin/zsh");
	await nextTick();
	expect(el("#pf-name")?.getAttribute("aria-invalid"), "another field").toBe("true");
	type("#pf-name", "Named");
	await nextTick();
	expect(el("#pf-name")?.hasAttribute("aria-invalid"), "typed in").toBe(false);
	expect(
		fetchSpy.mock.calls.some(([, init]) => init?.method === "PUT" || init?.method === "POST"),
	).toBe(false);
});

it("outlines a name already taken, and not the one typed while the hub was refusing it", async () => {
	mountForm(BARE);
	let refuse: (() => void) | null = null;
	fetchSpy.mockImplementation(async (_input, init) => {
		if (init?.method !== "PUT") return new Response("[]");
		await new Promise<void>((done) => {
			refuse = done;
		});
		return new Response("{}", { status: 409 });
	});
	const save = async (whileWaiting: () => void) => {
		type("#pf-name", "Taken");
		await nextTick();
		el<HTMLButtonElement>(".form-header-actions .app-button--main")?.click();
		await nextTick();
		await vi.waitFor(() => expect(refuse).not.toBeNull());
		try {
			whileWaiting();
		} finally {
			refuse?.();
			refuse = null;
		}
		await vi.waitFor(() => expect(el('[role="alert"]')).not.toBeNull());
		return el("#pf-name")?.getAttribute("aria-invalid");
	};
	expect(await save(() => {})).toBe("true");
	expect(await save(() => type("#pf-name", "Free"))).toBeNull();
});

describe("ProfileForm save (#665)", () => {
	it("sends null for the working directory, icon and colour the user cleared", async () => {
		mountForm(FULL);
		type("#pf-cwd", "");
		type("#pf-icon-value", "");
		setNoColor(true);
		await nextTick();

		const { method, url, body } = await save();
		expect(method).toBe("PUT");
		expect(url).toBe(`/api/launch-profiles/${FULL.id}`);
		expect(body).toMatchObject({ cwd: null, icon_value: null, color: null });
		// What was not touched goes as it was, in the hub's names.
		expect(body).toMatchObject({
			name: "Dev shell",
			shell: "/bin/zsh",
			args: ["-l"],
			env: { EDITOR: "vim" },
			supported_os: "linux",
			icon_type: "emoji",
		});
		expect(Object.keys(body).filter((key) => /[A-Z]/.test(key))).toEqual([]);
	});

	it("sends null for the arguments and variables the user removed", async () => {
		mountForm(FULL);
		el<HTMLButtonElement>(".arg-remove")?.click();
		el<HTMLButtonElement>(".env-remove")?.click();
		await nextTick();

		const { body } = await save();
		expect(body).toMatchObject({ args: null, env: null, cwd: "/srv/app", color: "#123456" });
	});

	it("sends a profile left as it was as it was, clearing nothing", async () => {
		mountForm(FULL);
		const { body } = await save();
		expect(body).toMatchObject({
			args: ["-l"],
			cwd: "/srv/app",
			env: { EDITOR: "vim" },
			icon_value: "🐚",
			color: "#123456",
		});
		expect(Object.entries(body).filter(([, value]) => value === null)).toEqual([]);
	});

	it("leaves out the fields a profile never had, so the edit of another clears none", async () => {
		mountForm(BARE);
		type("#pf-name", "Renamed");
		const { method, body } = await save();
		expect(method).toBe("PUT");
		expect(body.name).toBe("Renamed");
		expect(CLEARABLE.filter((key) => key in body)).toEqual([]);
	});

	it("creates a profile with the fields filled in, and none of the empty ones", async () => {
		const { onSaved } = mountForm();
		type("#pf-name", "New");
		type("#pf-shell", "/bin/fish");
		const { method, url, body } = await save();
		expect(method).toBe("POST");
		expect(url).toBe("/api/launch-profiles");
		expect(body).toEqual({
			name: "New",
			shell: "/bin/fish",
			mode: "shell",
			supported_os: "any",
			elevated: false,
			report_directory: false,
			icon_type: "auto",
		});
		expect(onSaved).toHaveBeenCalled();
	});
});

describe("ProfileForm: Report its directory (#839)", () => {
	/** A PowerShell profile with the switch on. */
	const REPORTING: LaunchProfile = {
		...BARE,
		id: "01PROFILE0000000000000000C",
		name: "PowerShell 7",
		shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
		supportedOs: "windows",
		reportDirectory: true,
	};

	function setReportDirectory(checked: boolean): void {
		const box = el<HTMLInputElement>("#pf-report-directory");
		if (!box) throw new Error("no Report its directory box");
		box.checked = checked;
		box.dispatchEvent(new Event("change"));
	}

	it("is offered for a PowerShell only, by its file name", async () => {
		mountForm(BARE);
		expect(el("#pf-report-directory")).toBeNull();
		for (const shell of [
			"pwsh",
			"powershell.exe",
			"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.EXE",
		]) {
			type("#pf-shell", shell);
			await nextTick();
			expect(el("#pf-report-directory"), shell).not.toBeNull();
		}
		type("#pf-shell", "cmd.exe");
		await nextTick();
		expect(el("#pf-report-directory")).toBeNull();
	});

	it("says what it does, and links to the README's section, snippet included", () => {
		mountForm(REPORTING);
		const box = el<HTMLInputElement>("#pf-report-directory");
		expect(box?.checked).toBe(true);
		expect(box?.closest("label")?.textContent?.trim()).toBe("Report its directory");
		const hint = el(`#${box?.getAttribute("aria-describedby")}`);
		expect(hint?.textContent).toContain("Set-Location");
		const link = hint?.querySelector("a");
		expect(link?.getAttribute("href")).toBe(
			"https://github.com/khiops/lasterm#following-powershells-directory",
		);
		expect(link?.getAttribute("target")).toBe("_blank");
	});

	it("sends report_directory as the box is", async () => {
		mountForm({ ...REPORTING, reportDirectory: false });
		expect(el<HTMLInputElement>("#pf-report-directory")?.checked).toBe(false);
		setReportDirectory(true);
		await nextTick();
		expect((await save()).body.report_directory).toBe(true);
	});

	it("sends it off once unchecked", async () => {
		mountForm(REPORTING);
		setReportDirectory(false);
		await nextTick();
		expect((await save()).body.report_directory).toBe(false);
	});

	it("sends it off for a shell that is no PowerShell, which it has no effect on", async () => {
		mountForm(REPORTING);
		type("#pf-shell", "C:\\Windows\\System32\\cmd.exe");
		await nextTick();
		expect((await save()).body.report_directory).toBe(false);
	});
});
