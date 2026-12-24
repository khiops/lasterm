/**
 * Settings › Profiles › Per-Host Overrides speaks the hub's snake_case (#800): it sent
 * `overrideType`, which the hub refused with 400, so "Set as Default" never set anything, and it
 * read `overrideType` from an answer that says `override_type`, so it showed no override.
 */
import type { Host } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, nextTick } from "vue";
import { useAuthStore } from "../../stores/auth.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useHostsStore } from "../../stores/hosts.js";
import HostOverridesTable from "./HostOverridesTable.vue";

const mocks = vi.hoisted(() => ({ hubFetch: vi.fn() }));
vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));

const HOST = { id: "H1", type: "ssh", label: "pi", sshHost: "pi.test" } as Host;
const PROFILE_ID = "P1";

let app: App | null = null;
let root: HTMLElement;

/** The hub's answer to GET /api/hosts/H1/profiles: this profile, with the override given. */
function hostProfiles(overrideType?: string, setByUser = true): Response {
	return new Response(
		JSON.stringify([
			{
				id: PROFILE_ID,
				name: "fish",
				shell: "/usr/bin/fish",
				...(overrideType !== undefined && { override_type: overrideType, set_by_user: setByUser }),
			},
		]),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

async function settle(): Promise<void> {
	for (let i = 0; i < 6; i++) await nextTick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	await nextTick();
}

async function mount(): Promise<void> {
	const pinia = createPinia();
	setActivePinia(pinia);
	useAuthStore().token = "token";
	useHostsStore().hosts = [HOST];
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(HostOverridesTable, { profileId: PROFILE_ID });
	app.use(pinia);
	app.mount(root);
	await settle();
}

const badge = () => root.querySelector("td.col-status")?.textContent?.replace(/\s+/g, " ").trim();
const select = () => root.querySelector<HTMLSelectElement>("select.override-select");

beforeEach(() => {
	mocks.hubFetch.mockReset();
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	document.documentElement.removeAttribute("lang");
	localStorage.removeItem("lasterm:display-language");
});

describe("Per-Host Overrides", () => {
	it("shows the override the hub reports for a host", async () => {
		mocks.hubFetch.mockResolvedValueOnce(hostProfiles("default"));

		await mount();

		expect(badge()).toBe("Default");
		expect(select()?.value).toBe("default");
	});

	it('sends "Set as Default" as the hub reads it', async () => {
		mocks.hubFetch.mockResolvedValueOnce(hostProfiles());
		await mount();
		expect(badge()).toBe("—");
		mocks.hubFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

		const control = select();
		if (!control) throw new Error("no override select");
		control.value = "default";
		control.dispatchEvent(new Event("change"));
		await settle();

		const [url, init] = mocks.hubFetch.mock.calls[1] as [string, RequestInit];
		expect(url).toBe(`/api/hosts/H1/profiles/${PROFILE_ID}`);
		expect(init.method).toBe("PUT");
		expect(JSON.parse(init.body as string)).toEqual({ override_type: "default" });
		expect(badge()).toBe("Default");
	});

	it("gives the keyboard back to the list, disabled while the hub answered (#1441)", async () => {
		mocks.hubFetch.mockResolvedValueOnce(hostProfiles());
		await mount();
		let answer = (_: Response) => {};
		mocks.hubFetch.mockReturnValueOnce(
			new Promise<Response>((done) => {
				answer = done;
			}),
		);
		const control = select() as HTMLSelectElement;
		control.focus();
		control.value = "pin";
		control.dispatchEvent(new Event("change"));
		await settle();
		expect(control.disabled).toBe(true);
		// A browser takes the keyboard off a disabled list; happy-dom leaves it there.
		const elsewhere = document.createElement("button");
		document.body.append(elsewhere);
		elsewhere.focus();
		elsewhere.remove();
		expect(document.activeElement).toBe(document.body);
		answer(new Response(null, { status: 204 }));
		await settle();
		expect(document.activeElement).toBe(control);
	});

	it.each([
		["last", [0, 1], "pin", 204],
		["first", [1, 0], "pin", 204],
		["first, refusing it", [1, 0], "pin", 500],
		["first, the override removed", [1, 0], "", 204],
	])(
		"gives it to the list changed last, the hub answering for it %s",
		async (_, order, value, status) => {
			mocks.hubFetch.mockImplementation(async () => hostProfiles("hide"));
			await mount();
			useHostsStore().hosts = [HOST, { ...HOST, id: "H2", label: "nas" } as Host];
			await settle();
			const answers: ((r: Response) => void)[] = [];
			mocks.hubFetch.mockImplementation((_url: string, init?: RequestInit) =>
				init?.method === "PUT" || init?.method === "DELETE"
					? new Promise<Response>((done) => answers.push(done))
					: Promise.resolve(hostProfiles("pin")),
			);
			const [first, second] = root.querySelectorAll<HTMLSelectElement>("select.override-select");
			for (const list of [first, second]) {
				list?.focus();
				if (list) list.value = list === second ? value : "pin";
				list?.dispatchEvent(new Event("change"));
				await settle();
			}
			const elsewhere = document.createElement("button");
			document.body.append(elsewhere);
			elsewhere.focus();
			elsewhere.remove();
			for (const index of order) {
				answers[index]?.(new Response(null, { status: index === 1 ? status : 204 }));
				await settle();
				const answered = index === 1 || order[0] === 1;
				expect(document.activeElement).toBe(answered ? second : document.body);
			}
		},
	);

	it("names the override in the active language and sends the unchanged default value", async () => {
		mocks.hubFetch.mockResolvedValueOnce(hostProfiles());
		await mount();
		const control = select();
		if (!control) throw new Error("no override select");

		await useDisplayLanguageStore().choose("ja");
		await settle();

		expect(control.getAttribute("aria-label")).toBe("pi の上書き設定");
		const choice = [...control.options].find((option) => option.textContent === "既定に設定");
		expect(choice?.value).toBe("default");
		expect(mocks.hubFetch).toHaveBeenCalledTimes(1);
		mocks.hubFetch
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockResolvedValueOnce(hostProfiles("default"));
		control.value = choice!.value;
		control.dispatchEvent(new Event("change"));
		await settle();

		expect(mocks.hubFetch).toHaveBeenNthCalledWith(
			2,
			"/api/hosts/H1/profiles/P1",
			expect.objectContaining({ method: "PUT", body: '{"override_type":"default"}' }),
		);
		expect(badge()).toBe("既定");
	});

	// The hub marks the profile of a host's agent's default shell, and pins the
	// shells it reported: those are not the user's (#802).
	it("says which marks the hub made from what the host's agent reported", async () => {
		mocks.hubFetch.mockResolvedValueOnce(hostProfiles("default", false));

		await mount();

		expect(badge()).toBe("Default automatic");
		expect(select()?.value).toBe("default");
	});

	// "No Override" on the user's default is Edit Host's Automatic: the hub
	// marks its agent's again, which may be this very profile (#802).
	it("shows the default the hub gives back once the user's is removed", async () => {
		mocks.hubFetch.mockResolvedValueOnce(hostProfiles("default"));
		await mount();
		expect(badge()).toBe("Default");
		mocks.hubFetch
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockResolvedValueOnce(hostProfiles("default", false));

		const control = select();
		if (!control) throw new Error("no override select");
		control.value = "";
		control.dispatchEvent(new Event("change"));
		await settle();

		const [url, init] = mocks.hubFetch.mock.calls[1] as [string, RequestInit];
		expect(url).toBe(`/api/hosts/H1/profiles/${PROFILE_ID}`);
		expect(init.method).toBe("DELETE");
		expect(badge()).toBe("Default automatic");
	});
});
